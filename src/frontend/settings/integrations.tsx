import {confirmAction} from '../confirm.js';
import {Collapse} from '../Collapse.js';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { ChevronLeft, ChevronRight, Plus, RefreshCw, Trash2 } from "lucide-react";
import { Check, Field, Section, useAction, type PanelProps } from "./shared.js";

interface McpServer {
  id: string;
  transport: "http" | "stdio";
  url?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  trustHints?: boolean;
  readOnlyTools?: string[];
  mutatesWorkspace?: boolean | string[];
  timeoutMs?: number;
  headerKeys?: string[];
  envKeys?: string[];
  headers?: Record<string, string>;
  env?: Record<string, string>;
  error?: string;
}

type McpValue = { id: number; name: string; value: string };

const lines = (value: string) =>
  value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

function McpEditor({
  props,
  server,
  onSaved,
  mutate,
  selected,
  disabled,
}: {
  props: PanelProps;
  server?: McpServer;
  onSaved: (id: string, editorId: string) => Promise<void>;
  mutate: (operation: () => Promise<void>) => Promise<void>;
  selected: boolean;
  disabled: boolean;
}) {
  const { busy, call } = useAction(props);
  const [id, setId] = useState(server?.id ?? "");
  const [transport, setTransport] = useState<"http" | "stdio">(
    server?.transport ?? "http",
  );
  const [url, setUrl] = useState(server?.url ?? "");
  const [command, setCommand] = useState(server?.command ?? "");
  const [args, setArgs] = useState(() => {
    const saved = server?.args ?? [];
    return saved.some(
      (arg) => !arg.trim() || arg.trim() !== arg || /[\r\n]/.test(arg),
    )
      ? JSON.stringify(saved, null, 2)
      : saved.join("\n");
  });
  const [cwd, setCwd] = useState(server?.cwd ?? "");
  const [trustHints, setTrustHints] = useState(server?.trustHints ?? false);
  const [readOnly, setReadOnly] = useState(
    server?.readOnlyTools?.join("\n") ?? "",
  );
  const [mutation, setMutation] = useState(
    server?.mutatesWorkspace === true
      ? "all"
      : Array.isArray(server?.mutatesWorkspace)
        ? "some"
        : "none",
  );
  const [mutationNames, setMutationNames] = useState(
    Array.isArray(server?.mutatesWorkspace)
      ? server.mutatesWorkspace.join("\n")
      : "",
  );
  const [timeout, setTimeout] = useState(server?.timeoutMs?.toString() ?? "");
  const [rows, setRows] = useState<McpValue[]>([]);
  const [savedNames, setSavedNames] = useState<string[]>([]);
  const [loaded, setLoaded] = useState(!server);
  const [loadError, setLoadError] = useState("");
  const [retry, setRetry] = useState(0);
  const nextRow = useRef(0);
  const isHttp = transport === "http";
  const serverId = server?.id;
  useEffect(() => {
    if (!selected || !serverId || loaded) return;
    let current = true;
    setLoadError("");
    void props.host.channel.call<McpServer>("mcp.get", { id: serverId }).then(saved => {
      if (!current) return;
      const entries = Object.entries(saved.transport === "http" ? saved.headers ?? {} : saved.env ?? {});
      const keys = saved.transport === "http" ? saved.headerKeys : saved.envKeys;
      setSavedNames(keys ?? entries.map(([name]) => name));
      setRows(entries.map(([name, value]) => ({ id: nextRow.current++, name, value })));
      setLoaded(true);
    }).catch(error => {
      if (current) setLoadError(error instanceof Error ? error.message : String(error));
    });
    return () => { current = false; };
  }, [props.host.channel, serverId, selected, loaded, retry]);
  const changeRow = (id: number, field: "name" | "value", value: string) =>
    setRows(rows => rows.map(row => row.id === id ? { ...row, [field]: value } : row));
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!loaded || disabled) return;
    if (!id.trim() || !(isHttp ? url.trim() : command.trim())) {
      props.notify("请填写服务 ID 和连接地址或命令。", "error");
      return;
    }
    const timeoutMs = Number(timeout);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
      props.notify("超时须为非负整数，0 表示不限。", "error");
      return;
    }
    let argumentList: string[] = [];
    if (!isHttp) {
      try {
        if (args.trimStart().startsWith("[")) {
          const parsed: unknown = JSON.parse(args);
          if (
            !Array.isArray(parsed) ||
            !parsed.every((item) => typeof item === "string")
          )
            throw new Error();
          argumentList = parsed;
        } else
          argumentList = args
            .split(/\r?\n/)
            .filter((line) => line.trim().length > 0);
      } catch {
        props.notify(
          "请填写每行一个参数，或填写由字符串组成的 JSON 数组。",
          "error",
        );
        return;
      }
    }
    const values = new Map<string, string>();
    for (const row of rows) {
      const name = isHttp ? row.name.trim().toLowerCase() : row.name.trim();
      if (!name && !row.value) continue;
      if (!name || values.has(name)) {
        props.notify("请为每一行填写不同的名称。", "error");
        return;
      }
      values.set(name, row.value);
    }
    const updates = new Map<string, string | null>(values);
    if (transport === server?.transport) {
      for (const name of savedNames) if (!values.has(name)) updates.set(name, null);
    }
    const data = {
      id: id.trim(),
      transport,
      ...(isHttp
        ? { url: url.trim() }
        : {
            command: command.trim(),
            args: argumentList,
            ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
          }),
      trustHints,
      readOnlyTools: lines(readOnly),
      mutatesWorkspace:
        mutation === "all"
          ? true
          : mutation === "some"
            ? lines(mutationNames)
            : false,
      timeoutMs,
      [isHttp ? "headers" : "env"]: Object.fromEntries(updates),
    };
    await mutate(async () => {
      const result = await call("mcp.save", { server: data });
      if (result.ok) {
        await onSaved(data.id, server?.id ?? "");
        props.notify("MCP 服务已保存。", "success");
      }
    });
  };
  if (!loaded) return loadError
    ? <div className="settings-form"><p role="alert" className="settings-error">{loadError}</p>
      <button type="button" className="button" onClick={() => setRetry(retry + 1)}>重试读取服务</button></div>
    : <p className="muted" role="status">正在读取服务配置…</p>;
  return (
    <form className="settings-form" onSubmit={(event) => void save(event)}>
      <div className="fields">
        <Field label="服务 ID">
          <input
            required
            readOnly={Boolean(server)}
            value={id}
            onChange={(event) => setId(event.target.value)}
          />
        </Field>
        <Field label="连接方式">
          <select
            value={transport}
            onChange={(event) => {
              setTransport(event.target.value as typeof transport);
              setUrl("");
              setCommand("");
              setArgs("");
              setCwd("");
              setRows([]);
            }}
          >
            <option value="http">HTTP</option>
            <option value="stdio">本地进程（stdio）</option>
          </select>
        </Field>
        {isHttp ? (
          <Field label="服务 URL" full>
            <input
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              required
            />
          </Field>
        ) : (
          <>
            <Field label="命令" full>
              <input
                value={command}
                onChange={(event) => setCommand(event.target.value)}
                required
              />
            </Field>
            <Field label="参数（每行一个或 JSON 数组）" full>
              <textarea
                rows={3}
                value={args}
                onChange={(event) => setArgs(event.target.value)}
              />
            </Field>
            <Field label="进程工作目录" full>
              <input
                value={cwd}
                onChange={(event) => setCwd(event.target.value)}
              />
            </Field>
          </>
        )}
      </div>
      <Check checked={trustHints} onChange={setTrustHints}>
        信任服务声明的只读提示
      </Check>
      <div className="fields">
        <Field label="只读工具名称（每行一个）" full>
          <textarea
            rows={2}
            value={readOnly}
            onChange={(event) => setReadOnly(event.target.value)}
          />
        </Field>
        <Field label="更改工作区的工具">
          <select
            value={mutation}
            onChange={(event) => setMutation(event.target.value)}
          >
            <option value="none">未指定</option>
            <option value="all">全部工具</option>
            <option value="some">指定工具</option>
          </select>
        </Field>
        <Field label="超时（毫秒）" hint="留空或填 0 表示不限。">
          <input
            type="number"
            min="0"
            step="1"
            value={timeout}
            onChange={(event) => setTimeout(event.target.value)}
          />
        </Field>
      </div>
      <Collapse open={mutation === "some"} innerClassName="collapse-pad">
        <Field label="指定工具名称（每行一个）" full>
          <textarea
            rows={2}
            value={mutationNames}
            onChange={(event) => setMutationNames(event.target.value)}
          />
        </Field>
      </Collapse>
      <h4>{isHttp ? "HTTP 请求头" : "环境变量"}</h4>
      {rows.length > 0 && <>
        <table className="settings-mcp-values" aria-label={isHttp ? "HTTP 请求头" : "环境变量"}>
          <thead><tr><th scope="col">名称</th><th scope="col">值</th><th scope="col" aria-label="操作" /></tr></thead>
          <tbody>{rows.map((row, index) => <tr key={row.id}>
            <td><input className="text-input" aria-label={`名称 ${index + 1}`} value={row.name}
              onChange={event => changeRow(row.id, "name", event.target.value)} /></td>
            <td><input className="text-input" aria-label={`值 ${index + 1}`} value={row.value} autoComplete="off"
              onChange={event => changeRow(row.id, "value", event.target.value)} /></td>
            <td><button type="button" className="icon-button" aria-label={`移除第 ${index + 1} 行`}
              onClick={() => setRows(rows => rows.filter(item => item.id !== row.id))}><Trash2 size={16} /></button></td>
          </tr>)}</tbody>
        </table>
        <p className="muted">清空值会保存空字符串，移除一行会删除该键。</p>
      </>}
      <div><button type="button" className="button" onClick={() => {
        const id = nextRow.current++;
        setRows(rows => [...rows, { id, name: "", value: "" }]);
      }}><Plus size={16} />添加{isHttp ? "请求头" : "环境变量"}</button></div>
      <div className="actions">
        <button className="button primary" type="submit" disabled={busy || disabled}>
          保存 MCP 服务
        </button>
        {server && (
          <button
            className="button"
            type="button"
            disabled={busy || disabled}
            onClick={async () => {
              if (await confirmAction(`移除 MCP 服务“${server.id}”？`))
                void mutate(async () => {
                  const result = await call("mcp.remove", { id: server.id });
                  if (result.ok) await onSaved("", server.id);
                });
            }}
          >
            <Trash2 size={16} />
            移除服务
          </button>
        )}
      </div>
    </form>
  );
}

export function McpSettings(props: PanelProps & { active: boolean }) {
  const [servers, setServers] = useState<McpServer[]>();
  const [error, setError] = useState("");
  const [selected, setSelected] = useState("");
  const [revisions, setRevisions] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState(false);
  const mutation = useRef(false);
  const request = useRef(0);
  const notify = useRef(props.notify);
  notify.current = props.notify;
  const load = useCallback(async (showLoading = true) => {
    const current = ++request.current;
    if (showLoading) setLoading(true);
    try {
      const result = await props.host.channel.call<{
        servers: McpServer[];
        error?: string;
      }>("mcp.list");
      if (current === request.current) {
        setServers(result.servers);
        setError(result.error ?? "");
      }
    } catch (error) {
      if (current === request.current)
        notify.current(
          error instanceof Error ? error.message : String(error),
          "error",
        );
    } finally {
      if (current === request.current) setLoading(false);
    }
  }, [props.host.channel]);
  useEffect(() => {
    if (!props.active) return;
    void load();
    const unsubscribe = props.host.channel.subscribe(event => {
      if (event.type === "state") void load(false);
    });
    return () => {
      request.current++;
      setLoading(false);
      unsubscribe();
    };
  }, [load, props.active, props.host.channel]);
  const mutate = async (operation: () => Promise<void>) => {
    if (mutation.current || loading) return;
    mutation.current = true;
    setWorking(true);
    try { await operation(); }
    catch (error) { notify.current(error instanceof Error ? error.message : String(error), "error"); }
    finally {
      mutation.current = false;
      setWorking(false);
    }
  };
  const reconnect = (id: string) => mutate(async () => {
    await props.host.channel.call("mcp.refresh", {id});
    await load();
  });
  const saved = async (id: string, editorId: string) => {
    await load();
    setSelected(id);
    setRevisions((value) => ({
      ...value,
      [editorId]: (value[editorId] ?? 0) + 1,
    }));
  };
  return (
    <Section title="MCP 服务">
      <div>
        <button
          className="button"
          type="button"
          disabled={loading || working}
          onClick={() => void load()}
        >
          <RefreshCw size={16} />
          刷新列表
        </button>
      </div>
      {error && (
        <p role="alert" className="settings-error">
          {error}
        </p>
      )}
      {!servers ? (
        <p className="muted">
          {loading ? "正在读取服务列表。" : "无法读取服务列表，请重试。"}
        </p>
      ) : (
        <>
          <Field label="选择服务">
            <select
              value={selected}
              onChange={(event) => setSelected(event.target.value)}
              disabled={working}
            >
              <option value="">添加服务</option>
              {servers.map((server) => (
                <option key={server.id} value={server.id}>
                  {server.id}
                </option>
              ))}
            </select>
          </Field>
          <div hidden={selected !== ""}>
            <McpEditor
              key={`new:${revisions[""] ?? 0}`}
              props={props}
              onSaved={saved}
              mutate={mutate}
              selected={selected === ""}
              disabled={loading || working}
            />
          </div>
          {servers.map((server) => (
            <div key={server.id} hidden={selected !== server.id}>
              {server.error && (
                <p role="alert" className="settings-error">
                  {server.error}
                </p>
              )}
              <div className="settings-inline-actions settings-mcp-actions">
                <button type="button" className="button" disabled={loading || working} onClick={() => void reconnect(server.id)}>
                  <RefreshCw size={16} />
                  重新连接
                </button>
              </div>
              <McpEditor
                key={`${server.id}:${revisions[server.id] ?? 0}`}
                props={props}
                server={server}
                onSaved={saved}
              mutate={mutate}
                selected={selected === server.id}
              disabled={loading || working}
              />
            </div>
          ))}
        </>
      )}
    </Section>
  );
}

interface Skill {
  enabled?: boolean;
  id: string;
  name: string;
  description: string;
  when?: string;
  content?: string;
  source: "builtin" | "personal" | "workspace" | "plugin";
  editable?: boolean;
}
interface SkillPage {
  page: number;
  pages: number;
  text: string;
  resources?: string[];
}

function SkillEditor({
  props,
  skill,
  onSaved,
}: {
  props: PanelProps;
  skill?: Skill;
  onSaved: (id: string, editorId: string) => Promise<void>;
}) {
  const { busy, call } = useAction(props);
  const [name, setName] = useState(skill?.name ?? "");
  const [description, setDescription] = useState(skill?.description ?? "");
  const [when, setWhen] = useState(skill?.when ?? "");
  const [content, setContent] = useState(skill?.content ?? "");
  const [resource, setResource] = useState("");
  const [preview, setPreview] = useState<{
    page: SkillPage;
    resource?: string;
  }>();
  const read = async (page: number, path?: string) => {
    const result = await call<SkillPage>(
      "skills.read",
      { id: skill?.id, page, ...(path ? { resource: path } : {}) },
      false,
    );
    if (result.ok && result.value)
      setPreview({ page: result.value, resource: path });
  };
  if (skill && !skill.editable)
    return (
      <div className="settings-form">
        <p>{skill.description}</p>
        {skill.when && <p className="muted">触发时机 {skill.when}</p>}
        <Field label="资源路径">
          <input
            value={resource}
            onChange={(event) => setResource(event.target.value)}
            placeholder="例如 examples/sample.txt"
          />
        </Field>
        <div className="settings-inline-actions">
          <button
            className="button"
            type="button"
            disabled={busy}
            onClick={() => void read(1)}
          >
            读取技能正文
          </button>
          <button
            className="button"
            type="button"
            disabled={busy || !resource.trim()}
            onClick={() => void read(1, resource.trim())}
          >
            读取资源
          </button>
        </div>
        {preview?.page.resources?.length ? (
          <div className="settings-inline-actions">
            {preview.page.resources.map((path) => (
              <button
                className="button"
                type="button"
                key={path}
                disabled={busy}
                onClick={() => void read(1, path)}
              >
                {path}
              </button>
            ))}
          </div>
        ) : null}
      <Collapse open={Boolean(preview)} innerClassName="settings-form collapse-pad">
        {preview && (
          <>
            <div className="settings-row">
              <button
                className="icon-button"
                type="button"
                aria-label="上一页"
                disabled={busy || preview.page.page <= 1}
                onClick={() =>
                  void read(preview.page.page - 1, preview.resource)
                }
              >
                <ChevronLeft size={16} />
              </button>
              <span className="muted">
                {preview.resource ?? "技能正文"} · 第 {preview.page.page} /{" "}
                {preview.page.pages} 页
              </span>
              <button
                className="icon-button"
                type="button"
                aria-label="下一页"
                disabled={busy || preview.page.page >= preview.page.pages}
                onClick={() =>
                  void read(preview.page.page + 1, preview.resource)
                }
              >
                <ChevronRight size={16} />
              </button>
            </div>
            <pre className="settings-content">{preview.page.text}</pre>
          </>
        )}
      </Collapse>
      </div>
    );
  const save = async (event: FormEvent) => {
    event.preventDefault();
    const result = await call("skills.save", {
      name: name.trim(),
      description: description.trim(),
      ...(when.trim() ? { when: when.trim() } : {}),
      content,
    });
    if (result.ok) {
      await onSaved(`personal:${name.trim()}`, skill?.id ?? "");
      props.notify("技能已保存。", "success");
    }
  };
  return (
    <form className="settings-form" onSubmit={(event) => void save(event)}>
      <div className="fields">
        <Field label="名称">
          <input
            required
            readOnly={Boolean(skill)}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field label="技能简介">
          <input
            required
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
        </Field>
        <Field label="触发时机" full>
          <input
            value={when}
            onChange={(event) => setWhen(event.target.value)}
          />
        </Field>
        <Field label="技能内容" full>
          <textarea
            rows={8}
            required
            value={content}
            onChange={(event) => setContent(event.target.value)}
          />
        </Field>
      </div>
      <div className="actions">
        <button className="button primary" type="submit" disabled={busy}>
          保存技能
        </button>
        {skill && (
          <button
            className="button"
            type="button"
            disabled={busy}
            onClick={async () => {
              if (await confirmAction(`删除个人技能“${skill.name}”？`))
                void call("skills.remove", { name: skill.name }).then(
                  async (result) => {
                    if (result.ok) await onSaved("", skill.id);
                  },
                );
            }}
          >
            <Trash2 size={16} />
            删除技能
          </button>
        )}
      </div>
    </form>
  );
}

export function Skills(props: PanelProps) {
  const [skills, setSkills] = useState<Skill[]>();
  const [selected, setSelected] = useState("");
  const [revisions, setRevisions] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(false);
  const request = useRef(0);
  const notify = useRef(props.notify);
  notify.current = props.notify;
  const scope = JSON.stringify([
    props.state.epoch,
    props.state.settings.workspace,
  ]);
  const pluginScope = JSON.stringify(
    props.state.plugins.map((plugin) => [
      plugin.manifest.id,
      plugin.manifest.version,
      plugin.enabled,
      plugin.available,
      "revision" in plugin ? plugin.revision : undefined,
    ]),
  );
  const load = useCallback(async () => {
    const current = ++request.current;
    setLoading(true);
    try {
      const result = await props.host.channel.call<Skill[]>("skills.list", {includeDisabled:true});
      if (current === request.current) {
        setSkills(
          result.map((skill) => ({
            ...skill,
            id: skill.id ?? skill.name,
            source: skill.source ?? "personal",
          })),
        );
        setSelected((id) => id && !result.some((skill) => (skill.id ?? skill.name) === id) ? "" : id);
      }
    } catch (error) {
      if (current === request.current)
        notify.current(
          error instanceof Error ? error.message : String(error),
          "error",
        );
    } finally {
      if (current === request.current) setLoading(false);
    }
  }, [props.host.channel]);
  useEffect(() => {
    setSkills(undefined);
    setSelected("");
  }, [scope]);
  useEffect(() => {
    void load();
    return () => {
      request.current++;
    };
  }, [scope, pluginScope, load]);
  const saved = async (id: string, editorId: string) => {
    await load();
    setSelected(id);
    setRevisions((value) => ({
      ...value,
      [editorId]: (value[editorId] ?? 0) + 1,
    }));
  };
  const [changing, setChanging] = useState(false);
  const toggle = async (skill: Skill) => {
    setChanging(true);
    try {
      await props.host.channel.call('skills.enable', {id: skill.id, enabled: skill.enabled === false});
      await load();
    } catch (error) { props.notify(String(error), 'error'); }
    finally { setChanging(false); }
  };
  const names = { builtin: "内置", personal: "个人", workspace: "工作区", plugin: "插件" };
  return (
    <Section title="技能">
      <div>
        <button
          className="button"
          type="button"
          disabled={loading}
          onClick={() => void load()}
        >
          <RefreshCw size={16} />
          刷新列表
        </button>
      </div>
      {!skills ? (
        <p className="muted">
          {loading ? "正在读取技能。" : "无法读取技能，请重试。"}
        </p>
      ) : (
        <>
          {skills.length > 0 && <div className="settings-form">
            <p className="muted">已启用 {skills.filter(item => item.enabled !== false).length} / {skills.length}</p>
            {skills.map(skill => <div key={skill.id} className="settings-item settings-row settings-between">
              <button className="button plain" type="button" onClick={() => setSelected(skill.id)}>{skill.name} · {names[skill.source]}</button>
              <button type="button" role="switch" className="p2-toggle" aria-checked={skill.enabled !== false}
                aria-label={'切换技能 ' + skill.name} disabled={changing} onClick={() => void toggle(skill)} />
            </div>)}
          </div>}
          <Field label="选择技能">
            <select
              value={selected}
              onChange={(event) => setSelected(event.target.value)}
            >
              <option value="">新建技能</option>
              {skills.map((skill) => (
                <option key={skill.id} value={skill.id}>
                  {skill.name}（{names[skill.source]}）
                </option>
              ))}
            </select>
          </Field>
          <div hidden={selected !== ""}>
            <SkillEditor
              key={`new:${revisions[""] ?? 0}`}
              props={props}
              onSaved={saved}
            />
          </div>
          {skills.map((skill) => (
            <div key={skill.id} hidden={selected !== skill.id}>
              <SkillEditor
                key={`${skill.id}:${revisions[skill.id] ?? 0}`}
                props={props}
                skill={skill}
                onSaved={saved}
              />
            </div>
          ))}
        </>
      )}
    </Section>
  );
}
