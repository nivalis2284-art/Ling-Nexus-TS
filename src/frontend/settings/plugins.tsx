import { unpackPlugin, pluginZipLimit } from "../../plugins/archive.js";
import { PluginCard } from "../PluginCard.js";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ChevronDown,
  ChevronUp,
  Download,
  Plug,
  Search,
  Trash2,
} from "lucide-react";
import type { PluginView } from "../../core/types.js";
import type {
  PluginField,
  PluginHook,
  PluginPage,
  RecordField,
} from "../../plugins/types.js";
import { Check, Field, SecretField, Section, useAction, type PanelProps } from "./shared.js";

interface RecordRow {
  id: string;
  kind: string;
  at: number;
  excerpt: string;
  label?: string;
  title?: string;
  pinned?: boolean;
}
interface RecordPage {
  records: RecordRow[];
  nextOffset: number | null;
}
interface RecordDetail {
  text: string;
  nextCursor: number | null;
  form?: Record<string, unknown> | null;
}
const kinds: Record<string, string> = {
  turn: "交流",
  checkpoint: "压缩摘要",
  note: "笔记",
};
const hookNames: Record<PluginHook, string> = {
  before_turn: "回合开始前",
  after_turn: "回合结束后",
  before_model_call: "调用模型前",
  after_model_call: "调用模型后",
  before_compaction: "压缩上下文前",
  after_compaction: "压缩上下文后",
  on_scheduled_wake: "计划唤醒时",
  on_restore: "恢复时",
  on_install: "首次安装时",
  on_upgrade: "版本变更时",
};
const capabilityNames: Record<string, string> = {
  "store.get": "读取插件数据",
  "store.list": "列出插件数据",
  "store.set": "修改插件数据",
  "store.batch": "批量读写插件数据",
  "store.search": "检索插件文本",
  "vector.upsert": "写入向量",
  "vector.search": "向量检索",
  "vector.delete": "删除向量",
  "events.emit": "发布插件事件",
  "services.call": "调用插件服务",
  "net.fetch": "发起 HTTP 请求",
  "config.get": "读取插件设置",
  "secret.get": "读取插件密钥",
  "web.read": "联网读取",
  "model.generate": "调用已配置的生成模型",
  "model.embed": "调用向量模型",
  "wake.schedule": "安排主动唤醒",
  "wake.request": "请求主动唤醒",
};
const promptNames: Record<string, string> = {
  principles: "原则",
  identity: "身份",
  permissions: "权限说明",
  recall: "记忆召回",
  observation: "当前观察",
};

function extensionLabel(names: Record<string, string>, name: string) {
  return Object.hasOwn(names, name) ? names[name] : name;
}

function RecordInput({field, value, change, disabled}: {
  field: RecordField; value: unknown; change: (value: unknown) => void; disabled?: boolean;
}) {
  if (field.type === 'boolean') return <Check checked={value === true} onChange={change} disabled={disabled}>{field.label}</Check>;
  if (field.type === 'select') return <Field label={field.label}>
    <select value={String(value ?? '')} onChange={event => change(event.target.value || undefined)} disabled={disabled} required={field.required}>
      <option value="">请选择</option>
      {field.options?.map(option => <option key={option}>{option}</option>)}
    </select>
  </Field>;
  if (field.type === 'textarea') return <Field label={field.label} full>
    <textarea rows={4} value={String(value ?? '')} onChange={event => change(event.target.value)} disabled={disabled} required={field.required} />
  </Field>;
  if (field.type === 'datetime') {
    const date = typeof value === 'number' ? new Date(value) : null;
    const local = date && Number.isFinite(date.valueOf())
      ? new Date(date.valueOf() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19) : '';
    return <Field label={field.label}>
      <input type="datetime-local" step="1" value={local} disabled={disabled} required={field.required}
        onChange={event => change(event.target.value ? new Date(event.target.value).valueOf() : undefined)} />
    </Field>;
  }
  return <Field label={field.label}>
    <input type={field.type} step={field.type === 'number' ? 'any' : undefined} value={String(value ?? '')} disabled={disabled} required={field.required}
      onChange={event => change(field.type === 'number' ? (event.target.value ? event.target.valueAsNumber : undefined) : event.target.value)} />
  </Field>;
}

function Records({
  props,
  plugin,
  page,
}: {
  props: PanelProps;
  plugin: PluginView;
  page: PluginPage;
}) {
  const { busy, call } = useAction(props);
  const [query, setQuery] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [filters, setFilters] = useState<Record<string, unknown>>({});
  const [activeFilters, setActiveFilters] = useState<Record<string, unknown>>({});
  const [records, setRecords] = useState<RecordRow[]>();
  const [next, setNext] = useState<number | null>(null);
  const [selected, setSelected] = useState<string>();
  const [detail, setDetail] = useState<RecordDetail>();
  const [edit, setEdit] = useState<{id?: string; values: Record<string, unknown>}>();
  const form = useRef<HTMLFormElement>(null);
  const editing = Boolean(edit);
  useEffect(() => {
    if (editing) form.current?.scrollIntoView({block: 'nearest'});
  }, [editing]);
  const definition = page.records;
  const label = definition?.label ?? '记录';
  const enabled = plugin.enabled && plugin.available;
  const invoke = <T,>(action: string, args: unknown) =>
    call<T>(
      "plugin.records",
      { id: plugin.manifest.id, pageId: page.id, action, args },
      false,
    );
  const list = async (value: string, offset = 0, selectedFilters = activeFilters) => {
    const result = await invoke<RecordPage>("list", {...selectedFilters, query: value, offset});
    if (result.ok && result.value) {
      setActiveQuery(value);
      setActiveFilters(selectedFilters);
      setRecords((old) =>
        offset
          ? [...(old ?? []), ...result.value!.records]
          : result.value!.records,
      );
      setNext(result.value.nextOffset);
    }
  };
  const read = async (id: string, cursor = 0) => {
    const result = await invoke<RecordDetail>("read", { id, cursor });
    if (result.ok && result.value) {
      setSelected(id);
      setDetail((old) => ({
        text: (cursor ? (old?.text ?? "") : "") + result.value!.text,
        nextCursor: result.value!.nextCursor,
        form: result.value!.form,
      }));
    }
  };
  return (
    <div className="settings-form">
      <form
        className="settings-input-action"
        onSubmit={(event) => {
          event.preventDefault();
          void list(query.trim(), 0, filters);
        }}
      >
        <Field label="关键词">
          <input
            type="search"
            disabled={!enabled}
            placeholder={`搜索${label}内容`}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </Field>
        {definition?.filters?.map(field => <RecordInput key={field.key} field={field}
          value={filters[field.key]} disabled={!enabled || busy}
          change={value => {
            const nextFilters = {...filters, [field.key]: value};
            setFilters(nextFilters);
            void list(query.trim(), 0, nextFilters);
          }} />)}
        <button className="button" type="submit" disabled={!enabled || busy}>
          <Search size={16} />
          搜索{label}
        </button>
      </form>
      {enabled && definition?.createTool && !edit && (
        <div><button className="button primary" type="button" disabled={busy} onClick={() => setEdit({values: {}})}>新增{label}</button></div>
      )}
      {enabled && edit && (
        <form ref={form} className="settings-inset settings-form" onSubmit={async (event) => {
          event.preventDefault();
          const values = Object.fromEntries((definition?.fields ?? []).map(field => [field.key, edit.values[field.key]]));
          const result = await invoke(edit.id ? 'update' : 'create', {...values, ...(edit.id ? {id: edit.id} : {})});
          if (!result.ok) return;
          setEdit(undefined);
          setSelected(undefined);
          setDetail(undefined);
          await list(activeQuery);
        }}>
          <strong>{edit.id ? '编辑' : '新增'}{label}</strong>
          {definition?.fields?.map(field => <RecordInput key={field.key} field={field} value={edit.values[field.key]}
            disabled={busy} change={value => setEdit({...edit, values: {...edit.values, [field.key]: value}})} />)}
          <div className="settings-inline-actions">
            <button type="submit" className="button primary" disabled={busy}>保存{label}</button>
            <button type="button" className="button" disabled={busy} onClick={() => setEdit(undefined)}>取消编辑</button>
          </div>
        </form>
      )}
      {!enabled ? (
        <p className="muted">启用此插件后可查看{label}。</p>
      ) : records === undefined ? (
        <div>
          <button
            className="button"
            type="button"
            disabled={busy}
            onClick={() => void list("", 0, filters)}
          >
            读取最近{label}
          </button>
        </div>
      ) : (
        <>
          {!records.length && (
            <p className="muted">
              {activeQuery || Object.values(activeFilters).some(Boolean) ? `没有匹配的${label}。` : `暂无${label}。`}
            </p>
          )}
          {records.map((item) => (
            <article className="settings-inset settings-form" key={item.id}>
              <p className="muted">
                {item.pinned ? '置顶 · ' : ''}{item.label ?? kinds[item.kind] ?? item.kind} ·{" "}
                {new Date(item.at).toLocaleString("zh-CN")}
              </p>
              {item.title && <strong>{item.title}</strong>}
              <p className="settings-content">{item.excerpt}</p>
              <div className="settings-inline-actions">
                <button
                  className="button"
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (selected === item.id) {
                      setSelected(undefined);
                      setDetail(undefined);
                    } else void read(item.id);
                  }}
                >
                  {selected === item.id ? "收起原文" : "查看原文"}
                </button>
              </div>
              {selected === item.id && detail && (
                <>
                  <p className="settings-content">{detail.text}</p>
                  <div className="settings-inline-actions">
                    {definition?.updateTool && detail.form && (
                      <button className="button" type="button" disabled={busy}
                        onClick={() => setEdit({id: item.id, values: detail.form ?? {}})}>编辑{label}</button>
                    )}
                    {typeof detail.nextCursor === "number" && (
                      <button
                        className="button"
                        type="button"
                        disabled={busy}
                        onClick={() => void read(item.id, detail.nextCursor!)}
                      >
                        继续读取原文
                      </button>
                    )}
                    {page.records?.removeTool && (
                      <button
                        className="button"
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          if (window.confirm(`移出这条${label}？`))
                            void invoke("remove", { id: item.id }).then(
                              async (result) => {
                                if (result.ok) {
                                  setSelected(undefined);
                                  setDetail(undefined);
                                  await list(activeQuery);
                                }
                              },
                            );
                        }}
                      >
                        <Trash2 size={16} />
                        移出{label}
                      </button>
                    )}
                  </div>
                </>
              )}
            </article>
          ))}
          {typeof next === "number" && (
            <div>
              <button
                className="button"
                type="button"
                disabled={busy}
                onClick={() => void list(activeQuery, next)}
              >
                加载更多{label}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function InstallPlugins({
  props,
  onInstalled,
}: {
  props: PanelProps;
  onInstalled: (id?: string) => void;
}) {
  const { busy, call } = useAction(props);
  const [expanded, setExpanded] = useState(false);
  const [source, setSource] = useState("");
  const fileRead = useRef(0);
  const install = async (event: FormEvent) => {
    event.preventDefault();
    let data: unknown;
    try {
      data = JSON.parse(source);
    } catch {
      props.notify("插件 JSON 无法解析，请检查文件内容。", "error");
      return;
    }
    const manifest =
      data && typeof data === "object" && "manifest" in data
        ? data.manifest
        : undefined;
    const id =
      manifest &&
      typeof manifest === "object" &&
      "id" in manifest &&
      typeof manifest.id === "string"
        ? manifest.id
        : undefined;
    const installed = props.state.plugins.some(
      (plugin) => plugin.manifest.id === id,
    );
    const result = await call("plugin.install", { package: data });
    if (result.ok) {
      setSource("");
      onInstalled(id);
      props.notify(
        installed ? "插件已更新，原设置与数据已保留。" : "插件已安装。",
        "success",
      );
    }
  };
  return (
    <Section title="安装插件">
      <p className="muted">
        内置插件可在这里安装或更新，更新会保留现有设置和数据。
      </p>
      <div className="settings-inline-actions">
        {props.state.samples.map((sample) => {
          const installed = props.state.plugins.some(
            (plugin) => plugin.manifest.id === sample.id,
          );
          return (
            <button
              className="button"
              type="button"
              key={sample.id}
              disabled={busy}
              onClick={() =>
                void call("plugin.install", { sampleId: sample.id }).then(
                  (result) => {
                    if (result.ok) {
                      onInstalled(sample.id);
                      props.notify(
                        `${sample.name}已${installed ? "更新，原设置与数据已保留" : "安装"}。`,
                        "success",
                      );
                    }
                  },
                )
              }
            >
              <Download size={16} />
              {installed ? "更新" : "安装"}
              {sample.name}
            </button>
          );
        })}
      </div>
      <button
        className="settings-disclosure"
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}从 JSON 或 ZIP 文件安装，也可粘贴 JSON
      </button>
      {expanded && (
        <form
          className="settings-form"
          onSubmit={(event) => void install(event)}
        >
          <Field label="插件文件" hint="支持 JSON 或 ZIP，解包后可审阅下方 JSON。">
            <input
              type="file"
              accept=".json,.zip,application/json,application/zip"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (!file) return;
                const ticket = ++fileRead.current;
                setSource("");
                if (/\.zip$/i.test(file.name) && file.size > pluginZipLimit) {
                  props.notify("插件 ZIP 超过 4 MiB", "error");
                  return;
                }
                const loading = /\.zip$/i.test(file.name)
                  ? file.arrayBuffer().then(data => JSON.stringify(unpackPlugin(new Uint8Array(data))))
                  : file.text();
                void loading.then(value => {
                  if (ticket === fileRead.current) setSource(value);
                }).catch(error => {
                  if (ticket === fileRead.current) props.notify(String(error), "error");
                });
              }}
            />
          </Field>
          <Field label="插件 JSON">
            <textarea
              rows={5}
              value={source}
              onChange={(event) => { fileRead.current++; setSource(event.target.value); }}
            />
          </Field>
          <div className="actions">
            <button className="button primary" type="submit" disabled={busy || !source.trim()}>
              安装 JSON 插件
            </button>
          </div>
        </form>
      )}
    </Section>
  );
}

function initialValues(plugin: PluginView): Record<string, unknown> {
  const values = { ...plugin.config };
  for (const field of plugin.manifest.fields ?? []) {
    if (Object.hasOwn(values, field.key) || field.type === "password") continue;
    if (field.type === "boolean") values[field.key] = false;
    if (field.type === "select") {
      const saved = plugin.manifest.fields
        ?.filter(
          (candidate) =>
            candidate.type === "password" &&
            plugin.secretKeys.includes(candidate.key) &&
            candidate.visibleWhen?.key === field.key,
        )
        .map((candidate) => candidate.visibleWhen?.equals);
      values[field.key] =
        field.options?.find((option) => saved?.includes(option)) ??
        field.options?.[0];
    }
  }
  return values;
}

function PluginSettings({
  props,
  plugin,
  page,
}: {
  props: PanelProps;
  plugin: PluginView;
  page?: PluginPage;
}) {
  const { busy, call } = useAction(props);
  const [values, setValues] = useState(() => initialValues(plugin));
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [cleared, setCleared] = useState<Record<string, boolean>>({});
  const [wake, setWake] = useState(plugin.wakePolicy);
  const fields = plugin.manifest.fields ?? [];
  const shown = page?.fields
    ? fields.filter((field) => page.fields?.includes(field.key))
    : fields;
  const visible = shown.filter(
    (field) =>
      !field.visibleWhen ||
      values[field.visibleWhen.key] === field.visibleWhen.equals,
  );
  const canWake =
    [...plugin.manifest.capabilities ?? [], ...plugin.manifest.optionalCapabilities ?? []].some(
      (capability) =>
        capability === "wake.schedule" || capability === "wake.request",
    );
  const setValue = (field: PluginField, value: unknown) =>
    setValues((old) => ({ ...old, [field.key]: value }));
  const save = async (event: FormEvent) => {
    event.preventDefault();
    const config: Record<string, unknown> = {};
    const secretUpdates: Record<string, string> = {};
    for (const field of visible) {
      const value = values[field.key];
      if (field.type === "password") {
        if (cleared[field.key]) secretUpdates[field.key] = "";
        else if (secrets[field.key])
          secretUpdates[field.key] = secrets[field.key];
      } else if (field.type === "number" && value !== undefined) {
        if (String(value).trim() === "" || !Number.isFinite(Number(value))) {
          props.notify(`请为“${field.label}”填写数字。`, "error");
          return;
        }
        config[field.key] = Number(value);
      } else if (value !== undefined) config[field.key] = value;
    }
    const result = await call("plugin.configure", {
      id: plugin.manifest.id,
      config,
      ...(Object.keys(secretUpdates).length ? { secrets: secretUpdates } : {}),
      wakePolicy: canWake ? wake : plugin.wakePolicy,
    });
    if (result.ok) {
      const submittedSecrets = secrets;
      const submittedClears = cleared;
      const submittedKeys = new Set(visible.filter((field) => field.type === "password").map((field) => field.key));
      setSecrets((old) => Object.fromEntries(Object.entries(old).filter(([key, value]) =>
        !submittedKeys.has(key) || value !== submittedSecrets[key])));
      setCleared((old) => Object.fromEntries(Object.entries(old).filter(([key, value]) =>
        !submittedKeys.has(key) || value !== submittedClears[key])));
      props.notify("插件设置已保存。", "success");
    }
  };
  if (!shown.length && !canWake)
    return page?.records ? null : <p className="muted">此插件无需设置。</p>;
  return (
    <form className="settings-form" onSubmit={(event) => void save(event)}>
      <div className="fields">
        {visible.map((field) => {
          if (field.type === "boolean")
            return (
              <Check
                key={field.key}
                checked={Boolean(values[field.key])}
                onChange={(value) => setValue(field, value)}
              >
                {field.label}
              </Check>
            );
          if (field.type === "select")
            return (
              <Field key={field.key} label={field.label}>
                <select
                  value={String(values[field.key] ?? "")}
                  onChange={(event) => setValue(field, event.target.value)}
                >
                  {(field.options ?? []).map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              </Field>
            );
          if (field.type === "password")
            return (
              <div className="settings-form" key={field.key}>
                <SecretField key={String(Boolean(cleared[field.key]))} label={field.label} disabled={cleared[field.key]}
                  value={secrets[field.key] ?? ""} notify={props.notify}
                  onChange={value => setSecrets({ ...secrets, [field.key]: value })}
                  load={plugin.secretKeys.includes(field.key)
                    ? () => props.host.channel.call<string | null>("plugin.secret", { id: plugin.manifest.id, key: field.key })
                    : undefined} />
                {plugin.secretKeys.includes(field.key) && (
                  <Check
                    checked={Boolean(cleared[field.key])}
                    onChange={(value) =>
                      setCleared({ ...cleared, [field.key]: value })
                    }
                  >
                    保存时清除已保存的密钥
                  </Check>
                )}
              </div>
            );
          return (
            <Field key={field.key} label={field.label}>
              <input
                type={field.type === "number" ? "number" : "text"}
                step={field.type === "number" ? "any" : undefined}
                value={String(values[field.key] ?? "")}
                onChange={(event) => {
                  const value = event.target.value;
                  setValue(
                    field,
                    field.type === "number" &&
                      value.trim() !== "" &&
                      Number.isFinite(Number(value))
                      ? Number(value)
                      : value,
                  );
                }}
              />
            </Field>
          );
        })}
        {canWake && (
          <Field label="主动唤醒">
            <select
              value={wake}
              onChange={(event) => setWake(event.target.value as typeof wake)}
            >
              <option value="off">关闭主动唤醒</option>
              <option value="notify">仅通知</option>
              <option value="run">允许执行</option>
            </select>
          </Field>
        )}
      </div>
      <div className="actions">
        <button className="button primary" type="submit" disabled={busy}>
          保存插件设置
        </button>
      </div>
    </form>
  );
}

function PluginUsage({
  props,
  plugin,
}: {
  props: PanelProps;
  plugin: PluginView;
}) {
  const { busy, call } = useAction(props);
  const [open, setOpen] = useState(false);
  const [history, setHistory] =
    useState<
      {
        hook: PluginHook;
        at: number;
        status: "completed" | "failed" | "cancelled";
      }[]
    >();
  const tools = plugin.manifest.tools ?? [];
  const hooks = Object.keys(plugin.manifest.hooks ?? {}) as PluginHook[];
  const prompts = Object.keys(plugin.manifest.prompts ?? {});
  const slots = Object.keys(plugin.manifest.slots ?? {});
  const middleware = (plugin.manifest.middleware ?? []).map(item => item.name);
  const domains = plugin.manifest.networkDomains;
  const subscriptions = Object.keys(plugin.manifest.subscriptions ?? {});
  const services = Object.keys(plugin.manifest.services ?? {});
  const network = [...plugin.manifest.capabilities ?? [], ...plugin.manifest.optionalCapabilities ?? []]
    .some(name => name === "web.read" || name === "net.fetch");
  const capabilities = [
    ...plugin.manifest.capabilities?.map(name => extensionLabel(capabilityNames, name)) ?? [],
    ...plugin.manifest.optionalCapabilities?.filter(name => !plugin.manifest.capabilities?.includes(name)).map(name => `${extensionLabel(capabilityNames, name)}（可选）`) ?? [],
  ];
  if (!tools.length && !hooks.length && !prompts.length && !slots.length && !middleware.length && !capabilities.length
      && !subscriptions.length && !services.length && !domains)
    return null;
  return (
    <div className="settings-form">
      <button
        className="settings-disclosure"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
        查看工具与运行时机
      </button>
      {open && (
        <div className="settings-inset settings-form">
          {capabilities.length > 0 && (
            <>
              <h4>声明的能力</h4>
              <p className="muted">
                {capabilities.join("、")}
              </p>
            </>
          )}
          {(network || domains) && (
            <div>
              <h4>联网域名</h4>
              <p className="muted settings-wrap">{domains === undefined ? "未限制域名" : domains.join("、") || "禁止访问任何域名"}</p>
            </div>
          )}
          {subscriptions.length > 0 && <div><h4>订阅的事件</h4><p className="muted settings-wrap">{subscriptions.join("、")}</p></div>}
          {services.length > 0 && <div><h4>提供的服务</h4><p className="muted settings-wrap">{services.join("、")}</p></div>}
          {tools.length > 0 && (
            <>
              <h4>提供的工具</h4>
              {tools.map((tool) => (
                <p className="muted settings-wrap" key={tool.name}>
                  {tool.name} ·{" "}
                  {tool.readOnly && !tool.mutatesWorkspace
                    ? "只读"
                    : "有副作用"}{" "}
                  ·{" "}
                  {(tool.scopes ?? ["main", "work", "child"])
                    .map(
                      (scope) =>
                        ({ main: "主交流", work: "工作", child: "子代理" })[
                          scope
                        ],
                    )
                    .join("、")}{" "}
                  · {tool.description}
                </p>
              ))}
            </>
          )}
          {hooks.length > 0 && (
            <>
              <h4>运行钩子</h4>
              {hooks.map((hook) => {
                const enabled = !plugin.disabledHooks?.includes(hook);
                return (
                  <div className="settings-row settings-between" key={hook}>
                    <span>{extensionLabel(hookNames, hook)} · {enabled ? "已启用" : "已停用"}</span>
                    <button
                      className="button"
                      type="button"
                      aria-label={`${enabled ? "停用" : "启用"}钩子 ${extensionLabel(hookNames, hook)}`}
                      disabled={busy || !plugin.available}
                      onClick={() =>
                        void call("plugin.hook.enable", {
                          id: plugin.manifest.id,
                          hook,
                          enabled: !enabled,
                        })
                      }
                    >
                      {enabled ? "停用" : "启用"}
                    </button>
                  </div>
                );
              })}
              <div>
                <button
                  className="button"
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void call<typeof history>(
                      "plugin.hooks.list",
                      { id: plugin.manifest.id },
                      false,
                    ).then((result) => {
                      if (result.ok) setHistory(result.value ?? []);
                    })
                  }
                >
                  查看本次启动的钩子记录
                </button>
              </div>
              {history &&
                (history.length ? (
                  history.map((record, index) => (
                    <p className="muted" key={`${record.at}:${index}`}>
                      {new Date(record.at).toLocaleString("zh-CN")} ·{" "}
                      {extensionLabel(hookNames, record.hook)} ·{" "}
                      {
                        {
                          completed: "完成",
                          failed: "失败",
                          cancelled: "取消",
                        }[record.status]
                      }
                    </p>
                  ))
                ) : (
                  <p className="muted">本次启动后还没有钩子记录。</p>
                ))}
            </>
          )}
          {slots.length > 0 && (
            <div><h4>策略插槽</h4><p>{slots.join("、")}</p></div>
          )}
          {middleware.length > 0 && (
            <div><h4>中间件</h4><p>{middleware.join("、")}</p></div>
          )}
          {prompts.length > 0 && (
            <>
              <h4>参与上下文</h4>
              <p className="muted">
                {prompts.map((value) => extensionLabel(promptNames, value)).join("、")}
              </p>
            </>
          )}
          <p className="muted">
            {plugin.enabled && plugin.available
              ? "插件已启用，将在相应时机参与运行。"
              : "插件当前不会参与运行。"}
          </p>
        </div>
      )}
    </div>
  );
}

function PluginDetail({
  props,
  plugin,
  onUninstalled,
}: {
  props: PanelProps;
  plugin: PluginView;
  onUninstalled: () => void;
}) {
  const { busy, call } = useAction(props);
  const [panel, setPanel] = useState<{action: string; value: unknown}>();
  const [pageId, setPageId] = useState("");
  const [uninstall, setUninstall] = useState(false);
  const [removeData, setRemoveData] = useState(false);
  const pages = plugin.manifest.pages ?? [];
  const page = pages.find((item) => item.id === pageId);
  return (
    <section className="card settings-section">
      <div className="settings-row settings-between">
        <div>
          <h2>{plugin.manifest.name}</h2>
          <p className="muted">
            {plugin.manifest.id} · {plugin.manifest.version}
          </p>
        </div>
        <button
          className="button"
          type="button"
          disabled={busy || !plugin.available}
          onClick={() =>
            void call("plugin.enable", {
              id: plugin.manifest.id,
              enabled: !plugin.enabled,
            })
          }
        >
          {plugin.enabled ? "停用" : "启用"}
        </button>
      </div>
      {!plugin.available && <p className="muted">此插件在当前设备不可用。</p>}
      {pages.length === 1 && pages[0].description && !page && (
        <p className="muted">{pages[0].description}</p>
      )}
      <PluginUsage props={props} plugin={plugin} />
      {plugin.manifest.commands?.map(command =>
        <p key={command.name}><strong>/{command.name}</strong>　{command.description}</p>)}
      {plugin.enabled && plugin.available && plugin.manifest.panels?.map(item =>
        <div className="settings-form" key={item.action}>
          <button type="button" className="button" disabled={busy} onClick={async () => {
            const result = await call("plugin.action", {id: plugin.manifest.id, action: item.action}, false);
            if (result.ok) setPanel({action: item.action, value: result.value});
          }}>{item.title}</button>
          {panel?.action === item.action && <PluginCard value={panel.value} />}
        </div>)}
      {plugin.manifest.mcpTemplates?.map(server => {
        const reviewed = JSON.stringify(server);
        const risk = server.transport === "stdio" ? "将以本机用户权限启动程序，可访问本地文件。" : "将连接外部服务，工具调用可能向其发送数据。";
        return <div key={server.id} className="settings-inset settings-form">
          <h3>配套 MCP · {server.id}</h3>
          <code className="plugin-view">{reviewed}</code>
          {props.state.platform === "desktop" ? <>
            <p>{risk}仅在信任来源并核对配置后启用。</p>
            <button type="button" className="button" disabled={busy || !plugin.enabled || !plugin.available}
              onClick={async () => {
                if (!window.confirm(risk + "\n" + reviewed + "\n确认导入并启用？")) return;
                const result = await call("mcp.import", {pluginId: plugin.manifest.id, id: server.id, reviewed, confirmed: true});
                if (result.ok) props.notify("已导入，可在 MCP 设置中管理。", "success");
              }}>导入并启用 MCP</button>
          </> : <p className="muted">仅桌面端可用。</p>}
        </div>;
      })}
      {pages.length > 0 && (
        <div className="settings-tabs" aria-label="插件页面">
          <button
            className="button"
            type="button"
            aria-pressed={!page}
            onClick={() => setPageId("")}
          >
            全部设置
          </button>
          {pages.map((item) => (
            <button
              className="button"
              type="button"
              key={item.id}
              aria-pressed={pageId === item.id}
              onClick={() => setPageId(item.id)}
            >
              {item.title}
            </button>
          ))}
        </div>
      )}
      {page && (
        <>
          <h3>{page.title}</h3>
          {page.description && <p className="muted">{page.description}</p>}
        </>
      )}
      {pages
        .filter((item) => item.records)
        .map((item) => (
          <div key={item.id} hidden={pageId !== item.id}>
            <Records props={props} plugin={plugin} page={item} />
          </div>
        ))}
      <PluginSettings props={props} plugin={plugin} page={page} />
      <button
        className="settings-disclosure"
        type="button"
        aria-expanded={uninstall}
        onClick={() => setUninstall(!uninstall)}
      >
        {uninstall ? <ChevronUp size={16} /> : <ChevronDown size={16} />}卸载
      </button>
      {uninstall && (
        <div className="settings-inset settings-form">
          <p className="muted">卸载会停用插件并清理配置与凭据。</p>
          <Check checked={removeData} onChange={setRemoveData}>
            同时删除插件存储数据
          </Check>
          <div>
            <button
              className="button"
              type="button"
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    `卸载“${plugin.manifest.name}”？此操作会${removeData ? "删除" : "保留"}插件存储数据。`,
                  )
                )
                  void call("plugin.uninstall", {
                    id: plugin.manifest.id,
                    removeData,
                  }).then((result) => {
                    if (result.ok) onUninstalled();
                  });
              }}
            >
              <Trash2 size={16} />
              卸载插件
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

function SystemSlots(props: PanelProps) {
  const {busy, call} = useAction(props);
  if (!props.state.slots?.length) return null;
  return (
    <Section title="系统机制接管" description="选择后从下次调用起生效。插件停用、卸载或执行失败时，系统会使用内置实现。">
      {props.state.slots.map(slot => (
        <div className="settings-form" key={slot.name}>
          <h3>{slot.label}</h3>
          <div className="settings-tabs" role="group" aria-label={slot.label}>
            {[{id: null, name: "系统默认"}, ...slot.candidates].map(candidate => (
              <button
                key={candidate.id ?? ""}
                type="button"
                className="button"
                aria-pressed={slot.pluginId === candidate.id}
                disabled={busy}
                onClick={() => {
                  if (slot.pluginId !== candidate.id) {
                    void call("slot.bind", {name: slot.name, pluginId: candidate.id});
                  }
                }}
              >
                {candidate.name}
              </button>
            ))}
          </div>
          {slot.name === "model.protocol" && slot.pluginId && <p className="muted">在提供商设置中选择插件协议并填写完整生成地址。</p>}
          {!slot.candidates.length && <p className="muted">安装并启用提供此机制的插件后，可在这里切换。</p>}
        </div>
      ))}
    </Section>
  );
}

export function Plugins(props: PanelProps) {
  const [selected, setSelected] = useState(
    props.state.plugins[0]?.manifest.id ?? "",
  );
  const selectedPlugin =
    props.state.plugins.find((plugin) => plugin.manifest.id === selected) ??
    props.state.plugins[0];
  return (
    <div className="settings-stack">
      <SystemSlots {...props} />
      <div className="settings-plugin-layout">
        <Section title="已安装">
          {props.state.plugins.length ? (
            props.state.plugins.map((plugin) => (
              <button
                type="button"
                className="settings-plugin-item"
                aria-pressed={
                  selectedPlugin?.manifest.id === plugin.manifest.id
                }
                key={plugin.manifest.id}
                onClick={() => setSelected(plugin.manifest.id)}
              >
                <Plug size={18} />
                <span>
                  <strong>{plugin.manifest.name}</strong>
                  <small className="muted">
                    {plugin.available
                      ? plugin.enabled
                        ? "已启用"
                        : "已停用"
                      : "当前设备不可用"}
                  </small>
                </span>
              </button>
            ))
          ) : (
            <p className="muted">还没有安装插件。</p>
          )}
        </Section>
        {props.state.plugins.map((plugin) => (
          <div
            key={plugin.manifest.id}
            hidden={selectedPlugin?.manifest.id !== plugin.manifest.id}
          >
            <PluginDetail
              props={props}
              plugin={plugin}
              onUninstalled={() => setSelected("")}
            />
          </div>
        ))}
        {!selectedPlugin && (
          <section className="card settings-section">
            <p className="muted">选择插件查看设置。</p>
          </section>
        )}
      </div>
      <InstallPlugins
        props={props}
        onInstalled={(id) => setSelected(id ?? "")}
      />
    </div>
  );
}
