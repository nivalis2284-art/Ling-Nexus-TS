import { validateProfile, type EmbeddingProfile, type ModelProfile } from '../model/index.js';
import { generationProtocols, validateTimeout } from '../model/requests.js';
import { choice, nonempty, string, type Input } from './input.js';
import type { ConfiguredProfile, Provider } from './types.js';

export { generationProtocols };

export function providerUrl(value: unknown): string {
  const baseUrl = nonempty(value, '接口地址');
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new Error('请填写有效的 HTTP 或 HTTPS 接口地址'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('模型接口地址必须使用 HTTP 或 HTTPS');
  return baseUrl;
}

export function providerConfig(id: string, input: Input, protocols: readonly Provider['protocol'][] = generationProtocols): Provider {
  return {id, name: nonempty(input.name, '提供商名称'), protocol: choice(input.protocol, protocols, '生成协议'), baseUrl: providerUrl(input.baseUrl)};
}

export function embeddingConfig(provider: Provider, id: string, input: Input): ConfiguredProfile<EmbeddingProfile> {
  if (provider.protocol === 'anthropic_messages') throw new Error('向量模型需要兼容 OpenAI Embeddings 的接口');
  const label = input.label === undefined ? undefined : string(input.label, '显示名称').trim() || undefined;
  const timeoutMs = input.timeoutMs === undefined ? 0 : input.timeoutMs as number;
  validateTimeout(timeoutMs);
  return {id, providerId: provider.id, baseUrl: provider.baseUrl, model: nonempty(input.model, '模型 ID'), label, timeoutMs};
}

export const defaultOutputTokens = (contextWindow: number): number =>
  contextWindow > 16_384 ? 16_384 : Math.max(1, Math.floor(contextWindow / 2));

export function generationConfig(provider: Provider, id: string, input: Input): ConfiguredProfile<ModelProfile> {
  const {
    contextWindow = 128_000, maxOutputTokens = defaultOutputTokens(contextWindow), capabilities = {tools: true}, temperature, topP,
    effort, promptCache, promptCacheKey, promptCacheTtl, anthropicThinking, timeoutMs = 0,
  } = input as Partial<ModelProfile>;
  const label = input.label === undefined ? undefined : string(input.label, '显示名称').trim() || undefined;
  const profile = {id, providerId: provider.id, protocol: provider.protocol, baseUrl: provider.baseUrl, model: nonempty(input.model, '模型 ID'), label,
    contextWindow, maxOutputTokens, capabilities, temperature, topP, effort, promptCache, promptCacheKey, promptCacheTtl, anthropicThinking, timeoutMs};
  validateProfile(profile);
  return profile;
}

export function applyEffort(profile: ModelProfile, effort?: string | null): ModelProfile {
  if (effort === undefined) return profile;
  if (effort !== null && effort !== profile.effort && !profile.capabilities?.effort?.includes(effort)) {
    throw new Error('该模型未配置所选思考强度');
  }
  return {...profile, effort: effort ?? undefined};
}
