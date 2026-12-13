import type { Message, ModelProfile, ToolDefinition } from '../model/index.js';
import { assertGenerationInput, assertToolPairs, currentInputs, estimate, semanticHistory, type Assembly } from './context.js';
import type { Extensions } from './extensions.js';
import { nonempty, object, string, type Input } from './input.js';
import type { PermissionAction } from './permission.js';
import { applyEffort } from './providers.js';
import { customPreview } from './tool-output.js';
import type { Scope } from './types.js';

type Step = {runId: string; scope: Scope};
type Route = Step & {profile: ModelProfile; text: string; force: boolean};
type ToolStep = Step & {tool: string; args: Input};
type Output = Step & {tool: string; content: string; preview: string; output: {id: string; length: number}};
type Decision = {action: PermissionAction; reason?: string};
type Evaluation = ToolStep & {action: PermissionAction; targets?: string[]; readOnly: boolean};
type Prepared = Assembly & {hydrated: Message[]};
type Composition = Step & {
  value: Prepared; model?: ModelProfile; tools: ToolDefinition[]; preview: boolean; rejectedEstimate?: number;
};

function patch(output: unknown, fields: string[]) {
  const result = object(output, '插件结果');
  if (!Object.keys(result).length || Object.keys(result).some(key => !fields.includes(key))) {
    throw new Error('仅允许返回 ' + fields.join('、'));
  }
  return result;
}

function blocks(value: unknown) {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) throw new Error('提示词段落必须为文本数组');
  return value as string[];
}

function compositionPayload({runId, scope, model, value, tools}: Composition) {
  return {runId, scope, modelId: model?.id, ...value.context, messages: semanticHistory(value.messages),
    tools: tools.map(tool => tool.name), available: model && model.contextWindow - model.maxOutputTokens};
}

// Guests select existing messages by index. Attachments, native continuations, sources and tool IDs never come from guest output.
function compose(task: Composition, output: unknown): Prepared {
  const {value, model, tools, preview, rejectedEstimate} = task;
  const result = patch(output, ['static', 'dynamic', 'order']);
  const context = {
    static: result.static === undefined ? value.context.static : blocks(result.static),
    dynamic: result.dynamic === undefined ? value.context.dynamic : blocks(result.dynamic),
  };
  let {messages, hydrated} = value;
  if (result.order !== undefined) {
    const order = result.order;
    if (!Array.isArray(order) || new Set(order).size !== order.length ||
        !order.every(i => Number.isSafeInteger(i) && i >= 0 && i < messages.length)) throw new Error('消息位置重复或越界');
    const required = currentInputs(messages);
    const latest = required.length ? messages.indexOf(required[0]) : -1;
    const tail = messages.length - latest;
    if (latest >= 0 && (order.length < tail || order.slice(-tail).some((index, offset) => index !== latest + offset))) {
      throw new Error('必须保留当前有效输入及其后的消息');
    }
    for (const [j, i] of order.entries()) {
      if (messages[i].role === 'tool' && order[j - 1] !== i - 1) throw new Error('工具结果不能脱离原调用');
    }
    messages = order.map(i => messages[i]);
    hydrated = order.map(i => hydrated[i]);
    if (messages[0]?.role === 'assistant') throw new Error('上下文不能以模型回复开头');
  }
  if (preview && (!value.messages.length || value.messages.at(-1)?.role === 'assistant')) assertToolPairs(messages);
  else assertGenerationInput(messages);
  const size = estimate(context, tools, hydrated, model?.capabilities?.images !== false);
  if (model && size > model.contextWindow - model.maxOutputTokens || rejectedEstimate !== undefined && size >= rejectedEstimate) {
    throw new Error('装配结果超出模型输入预算');
  }
  return {...value, context, messages, hydrated};
}

export async function evaluatePermission(extensions: Extensions, input: Evaluation, signal: AbortSignal): Promise<Decision> {
  signal.throwIfAborted();
  if (input.action === 'deny') return {action: 'deny'};
  return extensions.runSlot('permission.evaluator', input, signal, input.runId) as Promise<Decision>;
}

export class LoopPolicies {
  constructor(private readonly extensions: Extensions, profiles: () => ModelProfile[]) {
    const registry = extensions.registry;
    registry.registerMiddleware('input.transform');
    registry.registerMiddleware('context.assemble');
    registry.registerMiddleware('tool.before');
    registry.registerMiddleware('tool.after', 'readOnly');
    registry.registerMiddleware('turn.after', 'readOnly');

    registry.registerSlot<Route>('model.router', {
      label: '模型路由', access: 'local',
      default: async input => input.profile,
      payload: ({profile, ...step}) => ({...step, modelId: profile.id, effort: profile.effort,
        models: profiles().map(({id, model, effort, capabilities, contextWindow, maxOutputTokens}) =>
          ({id, model, effort, efforts: capabilities?.effort, contextWindow, maxOutputTokens}))}),
      async resolve(output, input) {
        const {modelId, effort} = patch(output, ['modelId', 'effort']);
        const id = nonempty(modelId, '模型 ID');
        const target = profiles().find(profile => profile.id === id);
        if (!target) throw new Error('目标模型未配置');
        const base = target.id === input.profile.id ? input.profile : target;
        if (effort === undefined) return base;
        return applyEffort(target, effort === null ? null : nonempty(effort, '思考强度'));
      },
    });
    registry.registerSlot<Output>('tool.outputPolicy', {
      label: '工具结果预览',
      default: async input => input.preview,
      // Leave space for escaping, the built-in preview and metadata inside the 1 MiB JSON bridge.
      payload: input => input.content.length <= 128_000 ? input : {
        ...input, content: input.content.slice(0, 96_000) + input.content.slice(-32_000), truncated: true,
      },
      async resolve(output, input) {
        return customPreview(nonempty(patch(output, ['preview']).preview, '预览'), input.output);
      },
    });
    registry.registerSlot<Composition>('context.assembler', {
      label: '上下文装配', access: 'local',
      default: async input => input.value,
      payload: compositionPayload,
      resolve: async (output, input) => compose(input, output),
    });
    registry.registerSlot<Evaluation>('permission.evaluator', {
      label: '权限评估', access: 'local',
      default: async ({action}) => ({action}),
      async resolve(output, input): Promise<Decision> {
        const {action, reason} = patch(output, ['action', 'reason']);
        if (action !== 'allow' && action !== 'ask' && action !== 'deny') throw new Error('无效权限决策');
        if (input.action === 'deny' || input.action === 'ask' && action === 'allow') throw new Error('禁止放宽所有者权限');
        return {action, reason: reason === undefined ? undefined : nonempty(reason, '理由')};
      },
    });
  }

  route(input: Route, signal: AbortSignal, preview = false) {
    return this.extensions.runSlot('model.router', input, signal, input.runId, preview) as Promise<ModelProfile>;
  }

  async assemble(task: Composition, signal: AbortSignal) {
    const value = await this.extensions.runSlot('context.assembler', task, signal, task.runId, task.preview) as Prepared;
    return this.extensions.pipe('context.assemble', value, signal, task.runId,
      (current, result) => compose({...task, value: current}, result),
      current => compositionPayload({...task, value: current}), task.preview);
  }

  text(name: 'input.transform' | 'turn.after', input: Step & {text: string}, signal: AbortSignal, preview = false, model?: ModelProfile) {
    return this.extensions.pipe(name, input, signal, input.runId, (current, result) => {
      const text = string(patch(result, ['text']).text, '文本');
      if (!text.trim()) throw new Error('文本不能为空');
      if (model && estimate({static: [], dynamic: []}, [], [{role: 'user', text}]) > model.contextWindow - model.maxOutputTokens) {
        throw new Error('改写后的输入超出模型预算');
      }
      return {...current, text};
    }, undefined, preview);
  }

  before(input: ToolStep, signal: AbortSignal) {
    return this.extensions.pipe('tool.before', input, signal, input.runId, (current, result) =>
      ({...current, args: object(patch(result, ['args']).args, '工具参数')}));
  }

  after(input: ToolStep & {content: string; error: boolean; pagedResult: boolean}, signal: AbortSignal) {
    return this.extensions.pipe('tool.after', input, signal, input.runId, (current, result) =>
      ({...current, content: string(patch(result, ['content']).content, '工具结果')}));
  }

  output(input: Output, signal: AbortSignal) {
    return this.extensions.runSlot('tool.outputPolicy', input, signal, input.runId) as Promise<string>;
  }

  evaluate(input: Evaluation, signal: AbortSignal) {
    return evaluatePermission(this.extensions, input, signal);
  }
}
