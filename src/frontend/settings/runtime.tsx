import {confirmAction} from '../confirm.js';
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowDown, ArrowUp, FolderOpen, Plus, Trash2 } from "lucide-react";
import type { PermissionRule } from "../../core/permission.js";
import { isIdle } from "../conversation/shared.js";
import { Check, Field, Section, useAction, type PanelProps } from "./shared.js";

export function RuntimeSettings(props: PanelProps) {
  const { busy, call } = useAction(props);
  const settings = props.state.settings;
  const previous = useRef(settings);
  const [mode, setMode] = useState(settings.mode);
  const [embedding, setEmbedding] = useState(settings.embeddingId ?? "");
  const [enter, setEnter] = useState(
    settings.enterToSend ?? props.state.platform === "desktop",
  );
  const [workspace, setWorkspace] = useState(settings.workspace);
  const [stepBudget, setStepBudget] = useState(String(settings.stepBudget ?? 0));
  useEffect(() => {
    const old = previous.current;
    setMode((value) => (value === old.mode ? settings.mode : value));
    setEmbedding((value) =>
      value === (old.embeddingId ?? "") ? (settings.embeddingId ?? "") : value,
    );
    setEnter((value) =>
      value === (old.enterToSend ?? props.state.platform === "desktop")
        ? (settings.enterToSend ?? props.state.platform === "desktop")
        : value,
    );
    setWorkspace((value) =>
      value === old.workspace ? settings.workspace : value,
    );
    setStepBudget((value) => value === String(old.stepBudget ?? 0) ? String(settings.stepBudget ?? 0) : value);
    previous.current = settings;
  }, [settings, props.state.platform]);
  const chooseFolder = async () => {
    const initial = workspace;
    const result = await call<{ path: string | null }>(
      "desktop.folder.pick",
      { initial },
      false,
    );
    if (result.value?.path)
      setWorkspace((value) =>
        value === initial ? result.value!.path! : value,
      );
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    const budget = Number(stepBudget);
    if (!Number.isSafeInteger(budget) || budget < 0) {
      props.notify("步数上限必须为非负整数，0 表示不限。", "error");
      return;
    }
    const result = await call("settings.save", {
      mode,
      stepBudget: budget,
      embeddingId: embedding,
      enterToSend: enter,
      ...(props.state.platform === "desktop" ? { workspace } : {}),
    });
    if (result.ok) props.notify("设置已保存。", "success");
  };
  return (
    <Section title="运行设置">
      <form className="settings-form" onSubmit={(event) => void save(event)}>
        <div className="fields">
          <Field label="向量模型">
            <select
              value={embedding}
              onChange={(event) => setEmbedding(event.target.value)}
            >
              <option value="">不使用向量模型</option>
              {props.state.embeddings.map((item) => (
                <option key={item.id} value={item.id}>
                  {[
                    props.state.providers.find(
                      (provider) => provider.id === item.providerId,
                    )?.name,
                    item.label || item.model,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </option>
              ))}
            </select>
          </Field>
          <Field label="操作权限">
            <select
              value={mode}
              onChange={(event) => setMode(event.target.value as typeof mode)}
            >
              <option value="ask">操作前询问</option>
              <option value="allow">允许执行</option>
            </select>
          </Field>
          <Field label="每轮步数上限" hint="留空或填 0 表示不限。">
            <input type="number" min="0" step="1" value={stepBudget} onChange={(event) => setStepBudget(event.target.value)} />
          </Field>
          {props.state.platform === "desktop" && (
            <Field label="工作区" full>
              <div className="settings-input-action">
                <input
                  value={workspace}
                  onChange={(event) => setWorkspace(event.target.value)}
                  required
                />
                <button
                  className="button"
                  type="button"
                  disabled={busy}
                  onClick={() => void chooseFolder()}
                >
                  <FolderOpen size={16} />
                  选择文件夹
                </button>
              </div>
            </Field>
          )}
        </div>
        <Check checked={enter} onChange={setEnter}>
          按 Enter 发送消息
        </Check>
        <div className="actions">
          <button className="button primary" type="submit" disabled={busy}>
            保存设置
          </button>
        </div>
      </form>
    </Section>
  );
}

export function PermissionRules(props: PanelProps) {
  const { busy, call } = useAction(props);
  const nextKey = useRef(0);
  const rows = (rules: PermissionRule[]) => rules.map((rule) => ({ key: nextKey.current++, rule: { ...rule } }));
  const [rules, setRules] = useState(() =>
    rows(props.state.settings.permissionRules ?? []),
  );
  const rulesRef = useRef(rules);
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    if (!dirty) {
      const remaining = [...rulesRef.current];
      const next = (props.state.settings.permissionRules ?? []).map((rule) => {
        const match = remaining.findIndex((item) => item.rule.tool === rule.tool
          && item.rule.pattern === rule.pattern && item.rule.action === rule.action);
        return match < 0 ? { key: nextKey.current++, rule: { ...rule } } : remaining.splice(match, 1)[0];
      });
      if (next.length === rulesRef.current.length && next.every((item, index) => item === rulesRef.current[index])) return;
      rulesRef.current = next;
      setRules(next);
    }
  }, [props.state.settings.permissionRules, dirty]);
  const update = (next: typeof rules) => {
    rulesRef.current = next;
    setRules(next);
    setDirty(true);
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (rules.some(({ rule }) => !rule.tool.trim())) {
      props.notify("请填写每条规则的工具名称。", "error");
      return;
    }
    const submitted = rules;
    const result = await call("settings.save", {
      permissionRules: rules.map(({ rule }) => ({
        ...rule,
        tool: rule.tool.trim(),
        pattern: rule.pattern || "*",
      })),
    });
    if (result.ok) {
      if (rulesRef.current === submitted) setDirty(false);
      props.notify("权限规则已保存。", "success");
    }
  };
  const move = (index: number, target: number) => {
    const next = [...rules];
    [next[index], next[target]] = [next[target], next[index]];
    update(next);
  };
  return (
    <Section
      title="权限规则"
      description="依次检查规则，最后一条匹配生效。通用规则放前面，例外放后面。"
    >
      <p className="muted">
        文件工具按工作区相对路径匹配。放行 shell 时请明确填写
        shell。
      </p>
      <form className="settings-form" onSubmit={(event) => void save(event)}>
        {!rules.length && (
          <p className="muted">暂无规则，使用运行设置中的默认权限。</p>
        )}
        {rules.map(({key, rule}, index) => (
          <div className="settings-inset settings-form" key={key}>
            <div className="settings-row settings-between">
              <strong>规则 {index + 1}</strong>
              <div className="settings-inline-actions">
                <button
                  className="icon-button"
                  type="button"
                  disabled={index === 0}
                  aria-label={`上移规则 ${index + 1}`}
                  onClick={() => move(index, index - 1)}
                >
                  <ArrowUp size={16} />
                </button>
                <button
                  className="icon-button"
                  type="button"
                  disabled={index === rules.length - 1}
                  aria-label={`下移规则 ${index + 1}`}
                  onClick={() => move(index, index + 1)}
                >
                  <ArrowDown size={16} />
                </button>
                <button
                  className="icon-button"
                  type="button"
                  aria-label={`删除规则 ${index + 1}`}
                  onClick={() => update(rules.filter((_, i) => i !== index))}
                >
                  <Trash2 size={16} />
                </button>
              </div>
            </div>
            <div className="fields">
              <Field label="工具">
                <input
                  value={rule.tool}
                  onChange={(event) =>
                    update(
                      rules.map((item, i) =>
                        i === index
                          ? { ...item, rule: { ...item.rule, tool: event.target.value } }
                          : item,
                      ),
                    )
                  }
                  placeholder="例如 shell、write 或 *"
                  required
                />
              </Field>
              <Field label="处理方式">
                <select
                  value={rule.action}
                  onChange={(event) =>
                    update(
                      rules.map((item, i) =>
                        i === index
                          ? {
                              ...item,
                              rule: { ...item.rule, action: event.target
                                .value as PermissionRule["action"] },
                            }
                          : item,
                      ),
                    )
                  }
                >
                  <option value="ask">询问</option>
                  <option value="allow">允许</option>
                  <option value="deny">拒绝</option>
                </select>
              </Field>
              <Field
                label="命令、路径或技能名称"
                full
                hint="支持 *、? 和字符集，留空表示 *。"
              >
                <input
                  value={rule.pattern}
                  onChange={(event) =>
                    update(
                      rules.map((item, i) =>
                        i === index
                          ? { ...item, rule: { ...item.rule, pattern: event.target.value } }
                          : item,
                      ),
                    )
                  }
                  placeholder="例如 git * 或 docs/*"
                />
              </Field>
            </div>
          </div>
        ))}
        <div className="actions">
          <button
            className="button"
            type="button"
            onClick={() =>
              update([...rules, { key: nextKey.current++, rule: { tool: "*", pattern: "*", action: "ask" } }])
            }
          >
            <Plus size={16} />
            添加规则
          </button>
          <button className="button primary" type="submit" disabled={busy}>
            保存权限规则
          </button>
        </div>
      </form>
    </Section>
  );
}

function ProjectEditor({
  props,
  selectedId,
  onSelect,
}: {
  props: PanelProps;
  selectedId: string;
  onSelect: (id: string) => void;
}) {
  const { busy, call } = useAction(props);
  const selected = props.state.projects.find(
    (project) => project.id === selectedId,
  );
  const [name, setName] = useState(selected?.name ?? "");
  const [workspace, setWorkspace] = useState(
    selected?.workspace ?? props.state.settings.workspace,
  );
  const main = props.state.runs.find((run) => run.scope === "main");
  const idle = Boolean(main && isIdle(main));
  const choose = async () => {
    const initial = workspace;
    const result = await call<{ path: string | null }>(
      "desktop.folder.pick",
      { initial },
      false,
    );
    if (result.value?.path) {
      const path = result.value.path;
      setWorkspace((value) => (value === initial ? path : value));
      setName((value) =>
        value.trim()
          ? value
          : (path.split(/[\\/]/).filter(Boolean).at(-1) ?? path),
      );
    }
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    const result = await call<{ id: string }>("project.save", {
      ...(selected ? { id: selected.id } : {}),
      name: name.trim(),
      workspace: workspace.trim(),
    });
    if (result.ok) {
      onSelect(result.value?.id ?? selected?.id ?? "");
      props.notify("项目已保存。", "success");
    }
  };
  return (
    <form className="settings-form" onSubmit={(event) => void save(event)}>
      <div className="fields">
        <Field label="项目名称">
          <input
            required
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field label="项目目录">
          <input
            required
            readOnly={Boolean(selected)}
            value={workspace}
            onChange={(event) => setWorkspace(event.target.value)}
          />
        </Field>
      </div>
      <div className="actions">
        {!selected && (
          <button
            className="button"
            type="button"
            disabled={busy}
            onClick={() => void choose()}
          >
            <FolderOpen size={16} />
            选择文件夹
          </button>
        )}
        <button className="button primary" type="submit" disabled={busy}>
          {selected ? "保存项目名称" : "添加项目"}
        </button>
        {selected && (
          <>
            <button
              className="button"
              type="button"
              disabled={
                busy ||
                !idle ||
                selected.workspace === props.state.settings.workspace
              }
              onClick={() => void call("project.select", { id: selected.id })}
            >
              切换项目
            </button>
            <button
              className="button"
              type="button"
              disabled={busy}
              onClick={async () => {
                if (await confirmAction(`移除“${selected.name}”的项目记录？`))
                  void call("project.remove", { id: selected.id }).then(
                    (result) => {
                      if (result.ok) onSelect("");
                    },
                  );
              }}
            >
              <Trash2 size={16} />
              移除项目记录
            </button>
          </>
        )}
      </div>
      {selected && !idle && <p className="muted">{props.state.entity ? '「' + props.state.entity.name + '」' : '主交流'}空闲或暂停时可以切换项目。</p>}
    </form>
  );
}

export function Projects(props: PanelProps) {
  const [selected, setSelected] = useState("");
  return (
    <Section title="常用项目">
      <Field label="选择项目">
        <select
          value={selected}
          onChange={(event) => setSelected(event.target.value)}
        >
          <option value="">添加项目记录</option>
          {props.state.projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
      </Field>
      <ProjectEditor
        key={selected || "new"}
        props={props}
        selectedId={selected}
        onSelect={setSelected}
      />
    </Section>
  );
}
