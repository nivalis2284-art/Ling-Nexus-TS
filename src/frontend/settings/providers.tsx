import {confirmAction} from '../confirm.js';
import { Collapse } from '../Collapse.js';
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ChevronDown,
  FlaskConical,
  ListRestart,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import type { Snapshot } from "../../core/types.js";
import { defaultOutputTokens } from "../../core/providers.js";
import { builtinProtocols, endpoint } from "../../model/requests.js";
import type { BuiltinProtocol, ModelProfile, Protocol } from "../../model/types.js";
import { Check, Field, SecretField, Section, useAction, type PanelProps } from "./shared.js";

type Provider = Snapshot["providers"][number];
type Kind = "model" | "embedding";
type Profile = Snapshot["models"][number] | Snapshot["embeddings"][number];

const presets: { name: string; protocol: Protocol; baseUrl: string }[] = [
  {
    name: "OpenAI",
    protocol: "openai_responses",
    baseUrl: "https://api.openai.com/v1",
  },
  {
    name: "Anthropic",
    protocol: "anthropic_messages",
    baseUrl: "https://api.anthropic.com",
  },
  {
    name: "DeepSeek",
    protocol: "openai_chat_completions",
    baseUrl: "https://api.deepseek.com/v1",
  },
  {
    name: "OpenRouter",
    protocol: "openai_chat_completions",
    baseUrl: "https://openrouter.ai/api/v1",
  },
  {
    name: "Gemini",
    protocol: "openai_chat_completions",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
  },
  {
    name: "火山方舟",
    protocol: "openai_chat_completions",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
  },
  {
    name: "Ollama",
    protocol: "openai_chat_completions",
    baseUrl: "http://localhost:11434/v1",
  },
  { name: "自定义", protocol: "openai_chat_completions", baseUrl: "" },
];

function switchEndpoint(value: string, protocol: Protocol): string {
  if (protocol.startsWith('plugin:')) return value;
  try {
    const url = new URL(value);
    if (/\/(?:chat\/completions|responses|messages|embeddings|models)\/*$/.test(url.pathname))
      return endpoint(value, builtinProtocols[protocol as BuiltinProtocol].suffix);
  } catch { /* An unfinished URL can still be edited. */ }
  return value;
}

function modelIds(value: unknown): string[] {
  const list = Array.isArray(value)
    ? value
    : value && typeof value === "object" && "models" in value
      ? value.models
      : [];
  if (!Array.isArray(list)) return [];
  return [...new Set(list
    .map((item) =>
      typeof item === "string"
        ? item
        : item && typeof item === "object" && typeof item.id === "string"
          ? item.id
          : "",
    )
    .filter(Boolean))];
}

function ModelChoices({
  models,
  onSelect,
  selected,
}: {
  models: string[];
  onSelect: (model: string) => void;
  selected?: string;
}) {
  return (
    <Collapse open={models.length > 0}>
      <div className="collapse-pad">
        <p className="muted">选择已获取的模型 ID</p>
        <ul className="settings-model-results">
          {models.map((id) => (
            <li key={id}>
              <button className="button" type="button" aria-pressed={selected === undefined ? undefined : selected === id} onClick={() => onSelect(id)}>
                {id}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </Collapse>
  );
}

function ConnectionActions({
  props,
  input,
  onModels,
}: {
  props: PanelProps;
  input: Record<string, unknown>;
  onModels: (models: string[]) => void;
}) {
  const [running, setRunning] = useState<"provider.test" | "provider.fetchModels">();
  const connectionKey = JSON.stringify(input);
  const current = useRef<{sequence: number; key: string; controller?: AbortController}>({sequence: 0, key: connectionKey});
  current.current.key = connectionKey;
  useEffect(() => {
    setRunning(undefined);
    return () => {
      current.current.sequence++;
      current.current.controller?.abort();
      current.current.controller = undefined;
    };
  }, [connectionKey]);
  const cancel = () => {
    current.current.sequence++;
    current.current.controller?.abort();
    current.current.controller = undefined;
    setRunning(undefined);
  };
  const run = async (action: "provider.test" | "provider.fetchModels") => {
    current.current.controller?.abort();
    const controller = new AbortController();
    const sequence = ++current.current.sequence;
    current.current.controller = controller;
    setRunning(action);
    try {
      const result = await props.host.channel.call<unknown>(action, input, controller.signal);
      if (sequence !== current.current.sequence || current.current.key !== connectionKey || controller.signal.aborted) return;
      if (action === "provider.test") {
        const note = result && typeof result === "object" && "note" in result && typeof result.note === "string"
          ? result.note : "连接测试成功。";
        props.notify(note, "success");
      } else {
        const models = modelIds(result);
        onModels(models);
        props.notify(
          models.length
            ? `已获取 ${models.length} 个模型。`
            : "未返回模型列表，可手动填写模型 ID。",
          models.length ? "success" : undefined,
        );
      }
    } catch (error) {
      if (sequence === current.current.sequence && current.current.key === connectionKey && !controller.signal.aborted) {
        props.notify(error instanceof Error ? error.message : String(error), "error");
      }
    } finally {
      if (sequence === current.current.sequence && current.current.key === connectionKey) {
        current.current.controller = undefined;
        setRunning(undefined);
      }
    }
  };
  return (
    <div className="settings-inline-actions">
      <button
        className="button"
        type="button"
        disabled={running === "provider.test"}
        onClick={() => void run("provider.test")}
      >
        <FlaskConical size={16} />
        {running === "provider.test" ? "测试中…" : "测试连接"}
      </button>
      <button
        className="button"
        type="button"
        disabled={running === "provider.fetchModels"}
        onClick={() => void run("provider.fetchModels")}
      >
        <ListRestart size={16} />
        {running === "provider.fetchModels" ? "拉取中…" : "拉取模型列表"}
      </button>
      {running && <button className="button" type="button" onClick={cancel}>取消请求</button>}
    </div>
  );
}

function ProviderEditor({
  props,
  provider,
  onClose,
  onSaved,
  availableModels = [],
}: {
  props: PanelProps;
  provider?: Provider;
  onClose: () => void;
  onSaved?: (models: string[], initialModel: string) => void;
  availableModels?: string[];
}) {
  const { busy, call } = useAction(props);
  const codec = props.state.slots?.find(slot => slot.name === 'model.protocol')?.pluginId;
  const custom = codec ? 'plugin:' + codec : undefined;
  const [preset, setPreset] = useState("自定义");
  const [name, setName] = useState(provider?.name ?? "");
  const [protocol, setProtocol] = useState<Protocol>(
    provider?.protocol ?? "openai_chat_completions",
  );
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [model, setModel] = useState("");
  const [label, setLabel] = useState("");
  const [kind, setKind] = useState<Kind>("model");
  const [models, setModels] = useState<string[]>(availableModels);
  const clearModels = () => {
    if (models.includes(model)) setModel("");
    setModels([]);
  };
  const draft = {
    protocol,
    baseUrl: baseUrl.trim(),
    ...(clearKey
      ? { apiKey: "" }
      : apiKey.trim()
        ? { apiKey: apiKey.trim() }
        : {}),
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || !baseUrl.trim() || (!provider && !model.trim())) {
      props.notify("请填写提供商名称、接口地址和首个模型 ID。", "error");
      return;
    }
    if (
      provider &&
      provider.protocol !== protocol &&
      !await confirmAction(
        "切换协议会重新应用对应的默认思考模式和缓存参数。继续保存？",
      )
    )
      return;
    const result = await call("provider.save", {
      ...draft,
      ...(provider ? { id: provider.id } : {}),
      name: name.trim(),
      ...(!provider
        ? {
            firstModel: {
              model: model.trim(),
              kind,
              ...(label.trim() ? { label: label.trim() } : {}),
            },
          }
        : {}),
    });
    if (result.ok) {
      props.notify("提供商已保存。", "success");
      onSaved?.(models, model);
      onClose();
    }
  };
  return (
    <form
      className="settings-form settings-inset"
      onSubmit={(event) => void save(event)}
    >
      {!provider && (
        <Field label="服务商预设">
          <select
            value={preset}
            onChange={(event) => {
              const selected = presets.find(
                (item) => item.name === event.target.value,
              )!;
              setPreset(selected.name);
              setName(selected.name === "自定义" ? "" : selected.name);
              setProtocol(selected.protocol);
              setBaseUrl(selected.baseUrl);
              clearModels();
            }}
          >
            {presets.map((item) => (
              <option key={item.name} value={item.name}>
                {item.name}
              </option>
            ))}
          </select>
        </Field>
      )}
      <div className="fields">
        <Field label="提供商名称">
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            required
          />
        </Field>
        <Field label="协议">
          <select
            value={protocol}
            onChange={(event) => {
              const next = event.target.value as Protocol;
              setProtocol(next);
              setBaseUrl(switchEndpoint(baseUrl, next));
              clearModels();
            }}
          >
            {custom && <option value={custom}>插件协议 · {codec}</option>}
            {protocol.startsWith('plugin:') && protocol !== custom && <option value={protocol} disabled>{protocol}（未绑定）</option>}
            {Object.entries(builtinProtocols).map(([value, {title}]) => (
              <option key={value} value={value}>
                {title}
              </option>
            ))}
          </select>
        </Field>
        <Field label="接口地址" full hint={protocol.startsWith('plugin:') ? "填写完整生成地址。插件处理请求和回复，故障时在原地址使用 Chat Completions。" : undefined}>
          <input
            value={baseUrl}
            onChange={(event) => {
              setBaseUrl(event.target.value);
              clearModels();
            }}
            placeholder="https://api.example.com/v1"
            required
          />
        </Field>
        <SecretField key={String(clearKey)} label="API Key" full value={apiKey} disabled={clearKey} notify={props.notify}
          onChange={value => { setApiKey(value); clearModels(); }}
          load={provider?.hasKey ? () => props.host.channel.call<string | null>("provider.secret", { id: provider.id }) : undefined} />
      </div>
      {provider?.hasKey && (
        <Check checked={clearKey} onChange={(checked) => {
          setClearKey(checked);
          if (checked) setApiKey("");
          clearModels();
        }}>
          清除已保存的 API Key
        </Check>
      )}
      <ConnectionActions
        props={props}
        input={{
          ...(provider ? { providerId: provider.id } : {}),
          provider: draft,
        }}
        onModels={setModels}
      />
      {!provider && (
        <div className="fields">
          <Field label="模型类型">
            <select
              value={kind}
              onChange={(event) => setKind(event.target.value as Kind)}
            >
              <option value="model">生成模型</option>
              <option value="embedding">向量模型</option>
            </select>
          </Field>
          <Field label="模型 ID" hint="可从列表选择，也可手动输入。">
            <input
              value={model}
              onChange={(event) => setModel(event.target.value)}
              required
            />
          </Field>
          <Field label="模型显示名称" full>
            <input
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              placeholder="可留空"
            />
          </Field>
        </div>
      )}
      <ModelChoices models={models} onSelect={setModel} selected={model} />
      {provider && model && <p className="muted">保存提供商后会为 {model} 打开模型设置。</p>}
      <div className="actions">
        <button className="button primary" type="submit" disabled={busy}>
          保存提供商
        </button>
        <button
          className="button"
          type="button"
          disabled={busy}
          onClick={onClose}
        >
          取消
        </button>
      </div>
    </form>
  );
}

function ModelEditor({
  props,
  provider,
  kind,
  profile,
  initialModel,
  availableModels,
  onClose,
  disabled,
}: {
  props: PanelProps;
  provider: Provider;
  kind: Kind;
  profile?: Profile;
  initialModel?: string;
  availableModels: string[];
  onClose: () => void;
  disabled: boolean;
}) {
  const { busy, call } = useAction(props);
  const generation =
    kind === "model"
      ? (profile as Snapshot["models"][number] | undefined)
      : undefined;
  const [model, setModel] = useState(profile?.model ?? initialModel ?? "");
  const [label, setLabel] = useState(profile?.label ?? "");
  const [advanced, setAdvanced] = useState(false);
  const [contextWindow, setContextWindow] = useState(
    String(generation?.contextWindow ?? 128000),
  );
  const [maxOutputTokens, setMaxOutputTokens] = useState(
    generation?.maxOutputTokens?.toString() ?? "",
  );
  const [timeoutMs, setTimeoutMs] = useState(profile?.timeoutMs?.toString() ?? "");
  const [tools, setTools] = useState(
    generation?.capabilities?.tools ?? true,
  );
  const [images, setImages] = useState(
    generation?.capabilities?.images ?? true,
  );
  const [cacheCap, setCacheCap] = useState(
    generation?.capabilities?.promptCache !== false,
  );
  const [temperatureCap, setTemperatureCap] = useState(
    generation?.capabilities?.temperature ?? true,
  );
  const [topPCap, setTopPCap] = useState(
    generation?.capabilities?.topP ?? true,
  );
  const [supportedEffort, setSupportedEffort] = useState(
    generation?.capabilities?.effort?.join(", ") ?? "",
  );
  const [temperature, setTemperature] = useState(
    generation?.temperature?.toString() ?? "",
  );
  const [topP, setTopP] = useState(generation?.topP?.toString() ?? "");
  const [effort, setEffort] = useState(generation?.effort ?? "");
  const [cache, setCache] = useState(generation?.promptCache ?? false);
  const [cacheKey, setCacheKey] = useState(generation?.promptCacheKey ?? "");
  const [cacheTtl, setCacheTtl] = useState(generation?.promptCacheTtl ?? "");
  const [thinking, setThinking] = useState(generation?.anthropicThinking ?? "");
  const anthropic = provider.protocol === "anthropic_messages";
  const defaultOutput = defaultOutputTokens(Number(contextWindow));
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (disabled) return;
    if (!model.trim()) {
      props.notify("请填写模型 ID。", "error");
      return;
    }
    const timeout = Number(timeoutMs);
    if (!Number.isSafeInteger(timeout) || timeout < 0) {
      props.notify("超时须为非负整数，0 表示不限。", "error");
      return;
    }
    let options: Partial<ModelProfile> = {};
    if (kind === "model") {
      const context = Number(contextWindow);
      const output = maxOutputTokens === "" ? defaultOutput : Number(maxOutputTokens);
      if (
        !Number.isSafeInteger(context) ||
        !Number.isSafeInteger(output) ||
        context <= 0 ||
        output <= 0 ||
        output >= context
      ) {
        setAdvanced(true);
        props.notify(
          "请填写有效的 token 数量，最大输出须小于上下文窗口。",
          "error",
        );
        return;
      }
      const capabilities = { ...generation?.capabilities };
      if (!generation) capabilities.tools = true;
      const updates = [
        ["tools", tools, generation?.capabilities?.tools ?? true],
        ["images", images, generation?.capabilities?.images ?? true],
        [
          "promptCache",
          cacheCap,
          generation?.capabilities?.promptCache !== false,
        ],
        [
          "temperature",
          temperatureCap,
          generation?.capabilities?.temperature ?? true,
        ],
        ["topP", topPCap, generation?.capabilities?.topP ?? true],
      ] as const;
      for (const [key, value, initial] of updates)
        if (value !== initial) capabilities[key] = value;
      if (
        supportedEffort !== (generation?.capabilities?.effort?.join(", ") ?? "")
      ) {
        const values = supportedEffort
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean);
        if (values.length) capabilities.effort = values;
        else delete capabilities.effort;
      }
      options = {
        contextWindow: context,
        maxOutputTokens: output,
        ...(generation || Object.keys(capabilities).length
          ? { capabilities }
          : {}),
        ...(temperature !== "" ? { temperature: Number(temperature) } : {}),
        ...(topP !== "" ? { topP: Number(topP) } : {}),
        ...(effort.trim() ? { effort: effort.trim() } : {}),
        ...(generation?.promptCache !== undefined || cache
          ? { promptCache: cache }
          : {}),
        ...(cache && cacheTtl
          ? { promptCacheTtl: cacheTtl as ModelProfile["promptCacheTtl"] }
          : {}),
        ...(cache && !anthropic && cacheKey.trim()
          ? { promptCacheKey: cacheKey.trim() }
          : {}),
        ...(anthropic && thinking
          ? { anthropicThinking: thinking as ModelProfile["anthropicThinking"] }
          : {}),
      };
    }
    const result = await call("provider.model.save", {
      providerId: provider.id,
      kind,
      profile: {
        ...(profile ? { id: profile.id } : {}),
        model: model.trim(),
        ...(label.trim() ? { label: label.trim() } : {}),
        timeoutMs: timeout,
        ...options,
      },
    });
    if (result.ok) {
      props.notify("模型已保存。", "success");
      onClose();
    }
  };
  return (
    <form
      className="settings-form settings-inset"
      onSubmit={(event) => void save(event)}
    >
      <div className="fields">
        <Field label="模型 ID" hint="可从列表选择，也可手动输入。">
          <input
            value={model}
            onChange={(event) => setModel(event.target.value)}
            required
          />
        </Field>
        <Field label="模型显示名称">
          <input
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            placeholder="可留空"
          />
        </Field>
        <Field label="请求超时（毫秒）" hint="留空或填 0 表示不限。">
          <input type="number" min="0" step="1" value={timeoutMs} onChange={event => setTimeoutMs(event.target.value)} />
        </Field>
      </div>
      <ModelChoices models={availableModels} onSelect={setModel} />
      {kind === "model" && (
        <div className="collapse-group">
          <button
            type="button"
            className="settings-disclosure"
            aria-expanded={advanced}
            onClick={() => setAdvanced(!advanced)}
          >
            <ChevronDown size={16} className="chev" />
            高级设置
          </button>
          <Collapse open={advanced}>
            <div className="settings-form collapse-pad">
              <div className="fields">
                <Field label="上下文窗口（token）">
                  <input
                    type="number"
                    min="1"
                    value={contextWindow}
                    onChange={(event) => setContextWindow(event.target.value)}
                  />
                </Field>
                <Field label="最大输出（token）">
                  <input
                    type="number"
                    min="1"
                    value={maxOutputTokens}
                    placeholder={defaultOutput > 0 ? String(defaultOutput) : undefined}
                    onChange={(event) => setMaxOutputTokens(event.target.value)}
                  />
                </Field>
              </div>
              <h4>模型能力</h4>
              <div className="settings-checks">
                <Check checked={tools} onChange={setTools}>
                  工具调用
                </Check>
                <Check checked={images} onChange={setImages}>
                  图片输入
                </Check>
                <Check checked={cacheCap} onChange={setCacheCap}>
                  提示词缓存
                </Check>
                <Check checked={temperatureCap} onChange={setTemperatureCap}>
                  温度
                </Check>
                <Check checked={topPCap} onChange={setTopPCap}>
                  Top P
                </Check>
              </div>
              <div className="fields">
                <Field label="支持的思考强度" full hint="多个选项用逗号分隔。">
                  <input
                    value={supportedEffort}
                    onChange={(event) => setSupportedEffort(event.target.value)}
                    placeholder="low, medium, high"
                  />
                </Field>
                <Field label="温度">
                  <input
                    type="number"
                    step="any"
                    value={temperature}
                    onChange={(event) => setTemperature(event.target.value)}
                  />
                </Field>
                <Field label="Top P">
                  <input
                    type="number"
                    step="any"
                    value={topP}
                    onChange={(event) => setTopP(event.target.value)}
                  />
                </Field>
                <Field label="思考强度">
                  <input
                    value={effort}
                    onChange={(event) => setEffort(event.target.value)}
                  />
                </Field>
              </div>
              <Check checked={cache} onChange={setCache}>
                启用提示词缓存
              </Check>
              <div className="fields">
                <Field label="缓存有效期">
                  <select
                    value={cacheTtl}
                    onChange={(event) =>
                      setCacheTtl(event.target.value as typeof cacheTtl)
                    }
                  >
                    <option value="">服务商默认</option>
                    {anthropic ? (
                      <>
                        <option value="5m">5 分钟</option>
                        <option value="1h">1 小时</option>
                      </>
                    ) : (
                      <>
                        <option value="in_memory">内存</option>
                        <option value="24h">24 小时</option>
                      </>
                    )}
                  </select>
                </Field>
                {anthropic ? (
                  <Field label="Anthropic 思考模式">
                    <select
                      value={thinking}
                      onChange={(event) =>
                        setThinking(event.target.value as typeof thinking)
                      }
                    >
                      <option value="">服务商默认</option>
                      <option value="adaptive">自适应</option>
                      <option value="disabled">关闭</option>
                    </select>
                  </Field>
                ) : (
                  <Field label="OpenAI 缓存键">
                    <input
                      value={cacheKey}
                      onChange={(event) => setCacheKey(event.target.value)}
                    />
                  </Field>
                )}
              </div>
            </div>
          </Collapse>
        </div>
      )}
      <div className="actions">
        <button className="button primary" type="submit" disabled={busy || disabled}>
          保存{kind === "model" ? "生成模型" : "向量模型"}
        </button>
        <button className="button" type="button" onClick={onClose}>
          取消
        </button>
      </div>
    </form>
  );
}

function ProviderCard({
  props,
  provider,
}: {
  props: PanelProps;
  provider: Provider;
}) {
  const { busy, call } = useAction(props);
  const [editing, setEditing] = useState(false);
  const [editor, setEditor] = useState<{ kind: Kind; profile?: Profile; initialModel?: string }>();
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const remove = async () => {
    if (!await confirmAction(`删除提供商“${provider.name}”及其全部模型和 API Key？`))
      return;
    await call("provider.remove", { id: provider.id });
  };
  return (
    <section className="card settings-section">
      <div className="settings-row settings-between">
        <div>
          <h3>{provider.name}</h3>
          <p className="muted settings-wrap">
            {builtinProtocols[provider.protocol as BuiltinProtocol]?.title ?? provider.protocol} · {provider.baseUrl}
          </p>
        </div>
        <span className="pill">
          {provider.hasKey ? "已保存 API Key" : "未设置 API Key"}
        </span>
      </div>
      <div className="settings-inline-actions">
        <button
          className="button"
          type="button"
          onClick={() => setEditing(true)}
        >
          <Pencil size={16} />
          编辑
        </button>
        <button
          className="button"
          type="button"
          disabled={busy}
          onClick={() => void remove()}
        >
          <Trash2 size={16} />
          删除
        </button>
      </div>
      <Collapse open={editing}>
        <div className="collapse-pad">
          <ProviderEditor
            props={props}
            provider={provider}
            onClose={() => setEditing(false)}
            availableModels={availableModels}
            onSaved={(models, initialModel) => {
              setAvailableModels(models);
              if (initialModel) setEditor({kind: "model", initialModel});
            }}
          />
        </div>
      </Collapse>
      {!editing && (
        <>
          <ConnectionActions
            props={props}
            input={{ providerId: provider.id }}
            onModels={setAvailableModels}
          />
          <ModelChoices models={availableModels} onSelect={(initialModel) => setEditor({kind: "model", initialModel})} />
        </>
      )}
      <div className="settings-stack" hidden={editing}>{(["model", "embedding"] as const).map((kind) => {
        const title = kind === "model" ? "生成模型" : "向量模型";
        const profiles: Profile[] = (
          kind === "model" ? props.state.models : props.state.embeddings
        ).filter((item) => item.providerId === provider.id);
        return (
          <div className="settings-form" key={kind}>
            <div className="settings-row settings-between">
              <h4>{title}</h4>
              <button
                className="button"
                type="button"
                onClick={() => setEditor({ kind })}
              >
                <Plus size={16} />
                添加{title}
              </button>
            </div>
            {profiles.length ? (
              profiles.map((profile) => (
                <div className="settings-item" key={profile.id}>
                  <div>
                    <strong>{profile.label || profile.model}</strong>
                    <p className="muted settings-wrap">
                      {profile.model}
                      {(kind === "model"
                        ? props.state.settings.mainModelId
                        : (props.state.embeddingId ??
                          props.state.settings.embeddingId)) === profile.id
                        ? " · 当前使用"
                        : ""}
                    </p>
                  </div>
                  <div className="settings-inline-actions">
                    <button
                      className="icon-button"
                      type="button"
                      aria-label={`编辑${title} ${profile.label || profile.model}`}
                      onClick={() => setEditor({ kind, profile })}
                    >
                      <Pencil size={16} />
                    </button>
                    <button
                      className="icon-button"
                      type="button"
                      disabled={busy}
                      aria-label={`删除${title} ${profile.label || profile.model}`}
                      onClick={async () => {
                        if (
                          await confirmAction(
                            `删除${title}“${profile.label || profile.model}”？`,
                          )
                        ) {
                          void (async () => {
                            const result = await call("provider.model.remove", {
                              id: profile.id,
                              kind,
                            });
                            if (result.ok) setEditor((current) =>
                              current?.kind === kind && current.profile?.id === profile.id ? undefined : current,
                            );
                          })();
                        }
                      }}
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                </div>
              ))
            ) : (
              <p className="muted">尚未添加{title}。</p>
            )}
            <Collapse open={editor?.kind === kind}>
              {editor?.kind === kind && (
                <div className="collapse-pad">
                  <ModelEditor
                    key={`${provider.protocol}:${kind}:${editor.profile?.id ?? "new"}:${editor.initialModel ?? ""}`}
                    props={props}
                    provider={provider}
                    kind={kind}
                    profile={editor.profile}
                    initialModel={editor.initialModel}
                    availableModels={availableModels}
                    onClose={() => setEditor(undefined)}
                    disabled={editing}
                  />
                </div>
              )}
            </Collapse>
          </div>
        );
      })}</div>
    </section>
  );
}

export function Providers(props: PanelProps) {
  const { busy, call } = useAction(props);
  const [creating, setCreating] = useState(props.state.providers.length === 0);
  const providerIds = new Set(
    props.state.providers.map((provider) => provider.id),
  );
  const ungrouped = [
    ...props.state.models
      .filter(
        (profile) =>
          !profile.providerId || !providerIds.has(profile.providerId),
      )
      .map((profile) => ({ profile, kind: "model" as const })),
    ...props.state.embeddings
      .filter(
        (profile) =>
          !profile.providerId || !providerIds.has(profile.providerId),
      )
      .map((profile) => ({ profile, kind: "embedding" as const })),
  ];
  return (
    <div className="settings-stack">
      <Section
        title="提供商与模型"
        description="同一提供商的模型共用接口地址和 API Key。"
      >
        <div className="collapse-group">
          {!creating && (
            <div>
              <button
                className="button primary"
                type="button"
                onClick={() => setCreating(true)}
              >
                <Plus size={16} />
                添加提供商
              </button>
            </div>
          )}
          <Collapse open={creating}>
            <div className="collapse-pad">
              <ProviderEditor props={props} onClose={() => setCreating(false)} />
            </div>
          </Collapse>
        </div>
      </Section>
      {props.state.providers.map((provider) => (
        <ProviderCard key={provider.id} props={props} provider={provider} />
      ))}
      {ungrouped.length > 0 && (
        <Section title="未关联提供商的模型">
          {ungrouped.map(({ profile, kind }) => (
            <div className="settings-item" key={`${kind}:${profile.id}`}>
              <div>
                <strong>{profile.label || profile.model}</strong>
                <p className="muted">
                  {kind === "model" ? "生成模型" : "向量模型"} · {profile.model}
                </p>
              </div>
              <button
                className="icon-button"
                type="button"
                disabled={busy}
                aria-label={`删除模型 ${profile.label || profile.model}`}
                onClick={async () => {
                  if (
                    await confirmAction(
                      `删除模型“${profile.label || profile.model}”？`,
                    )
                  )
                    void call("provider.model.remove", {
                      id: profile.id,
                      kind,
                    });
                }}
              >
                <Trash2 size={16} />
              </button>
            </div>
          ))}
        </Section>
      )}
    </div>
  );
}
