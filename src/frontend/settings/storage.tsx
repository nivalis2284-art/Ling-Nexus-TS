import {confirmAction} from '../confirm.js';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
} from "react";
import { Download, RefreshCw, ShieldAlert, Trash2, Upload } from "lucide-react";
import {
  FRONTEND_ZIP_LIMIT,
  type FrontendList,
  type FrontendPack,
} from "../../frontend-host/types.js";
import { Check, Section, useAction, type PanelProps } from "./shared.js";

function fileData(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("无法读取文件。"));
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        reject(new Error("无法读取文件。"));
        return;
      }
      resolve(reader.result.slice(reader.result.indexOf(",") + 1));
    };
    reader.readAsDataURL(file);
  });
}

export function FrontendPacks(props: PanelProps) {
  const { busy, call } = useAction(props);
  const [list, setList] = useState<FrontendList>();
  const [loading, setLoading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const notify = useRef(props.notify);
  notify.current = props.notify;
  const load = useCallback(async () => {
    setLoading(true);
    try {
      setList(await props.host.channel.call<FrontendList>("frontend.list"));
    } catch (error) {
      notify.current(
        error instanceof Error ? error.message : String(error),
        "error",
      );
    } finally {
      setLoading(false);
    }
  }, [props.host.channel]);
  useEffect(() => {
    void load();
  }, [load]);
  const importPack = async (event?: ChangeEvent<HTMLInputElement>) => {
    try {
      const file = event?.target.files?.[0];
      if (event && !file) return;
      if (file && !/\.zip$/i.test(file.name)) {
        props.notify("请选择 ZIP 格式的前端包。", "error");
        return;
      }
      if (file && file.size > FRONTEND_ZIP_LIMIT) {
        props.notify("前端包不能超过 18 MiB。", "error");
        return;
      }
      const input = file
        ? { data: await fileData(file), name: file.name }
        : undefined;
      const result = await call<FrontendPack | null>(
        "frontend.import",
        input,
        false,
      );
      if (result.ok && result.value) {
        await load();
        props.notify("前端包已导入。", "success");
      }
    } catch (error) {
      props.notify(
        error instanceof Error ? error.message : String(error),
        "error",
      );
    } finally {
      if (event) event.target.value = "";
    }
  };
  const select = async (id: string) => {
    const result = await call("frontend.select", { id }, false);
    if (result.ok) {
      try {
        await props.host.reloadFrontend();
      } catch (error) {
        props.notify(
          error instanceof Error ? error.message : String(error),
          "error",
        );
        await load();
      }
    }
  };
  const useDefault = async () => {
    try {
      await props.host.useDefaultFrontend();
    } catch (error) {
      props.notify(
        error instanceof Error ? error.message : String(error),
        "error",
      );
    }
  };
  return (
    <Section title="界面与前端包" description="选择在此设备上使用的界面。">
      <div className="settings-notice">
        <ShieldAlert size={18} />
        <p>
          前端包运行在主界面环境中，可以访问应用提供的数据与能力。请只导入信任来源的前端包。
        </p>
      </div>
      {props.host.safeMode && (
        <div className="settings-notice">
          <p>
            {list?.forcedDefault
              ? "当前启动参数强制使用官方界面。移除启动参数后，保存的选择才会生效。"
              : "已临时使用官方界面。可以重试已保存的界面，或恢复官方界面。"}
          </p>
          <button
            className="button"
            type="button"
            onClick={() => void useDefault()}
          >
            恢复官方界面
          </button>
        </div>
      )}
      <p className="muted">导入相同 ID 的前端包会覆盖并升级已有版本。</p>
      <div className="settings-inline-actions">
        <button
          className="button"
          type="button"
          disabled={busy}
          onClick={() => {
            if (props.host.platform === "android") void importPack();
            else fileInput.current?.click();
          }}
        >
          <Upload size={16} />
          导入前端包
        </button>
        <input
          ref={fileInput}
          type="file"
          accept=".zip,application/zip"
          className="settings-file-input"
          onChange={(event) => void importPack(event)}
        />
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
      {!list ? (
        <p className="muted">
          {loading ? "正在读取前端包。" : "无法读取前端包，请重试。"}
        </p>
      ) : (
        <div className="settings-form">
          {list.packs.map((pack) => {
            const saved = list.selected === pack.id;
            const active = props.host.pack.id === pack.id;
            const available = pack.platforms.includes(props.host.platform);
            return (
              <div className="settings-item" key={pack.id}>
                <div>
                  <div className="settings-row">
                    <strong>{pack.name}</strong>
                    {active && <span className="pill">当前使用</span>}
                    {saved && !active && (
                      <span className="pill">已保存选择</span>
                    )}
                    {!available && <span className="pill">当前设备不可用</span>}
                  </div>
                  <p className="muted settings-wrap">
                    {[pack.version, pack.author].filter(Boolean).join(" · ")}
                  </p>
                  {pack.description && (
                    <p className="muted settings-wrap">{pack.description}</p>
                  )}
                </div>
                <div className="settings-inline-actions">
                  <button
                    className="button"
                    type="button"
                    disabled={
                      busy ||
                      !available ||
                      (active && saved && !props.host.safeMode)
                    }
                    onClick={() => void select(pack.id)}
                  >
                    {saved &&
                    props.host.safeMode &&
                    pack.id !== "builtin:default" &&
                    !list.forcedDefault
                      ? "重试已保存界面"
                      : list.forcedDefault && pack.id !== "builtin:default"
                        ? "保存选择"
                        : "使用"}
                  </button>
                  {pack.id !== "builtin:default" && (
                    <button
                      className="icon-button"
                      type="button"
                      disabled={busy}
                      aria-label={`移除前端包 ${pack.name}`}
                      onClick={async () => {
                        if (await confirmAction(`移除前端包“${pack.name}”？`))
                          void call(
                            "frontend.remove",
                            { id: pack.id },
                            false,
                          ).then(async (result) => {
                            if (result.ok) {
                              if (active) await props.host.reloadFrontend();
                              else {
                                await load();
                                props.notify("前端包已移除。", "success");
                              }
                            }
                          });
                      }}
                    >
                      <Trash2 size={16} />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}

function fileSize(bytes: number): string {
  const unit = bytes >= 1024 ** 3 ? 3 : bytes >= 1024 ** 2 ? 2 : bytes >= 1024 ? 1 : 0;
  const value = (bytes / 1024 ** unit).toLocaleString('zh-CN', {maximumFractionDigits: unit ? 1 : 0});
  return value + ' ' + ['字节', 'KiB', 'MiB', 'GiB'][unit];
}

export function LocalData(props: PanelProps) {
  const { busy, call } = useAction(props);
  const [includeCredentials, setIncludeCredentials] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const entity = props.state.entity;
  const android = props.state.platform === "android";
  const restore = async (file?: File) => {
    if (!entity || (!android && !file)) return;
    if (!await confirmAction(`恢复会替换「${entity.name}」的对话、附件、工作、记忆、提醒和设置。若备份包含共享模型与凭据，它们会一并导入。继续恢复？`)) return;
    try {
      const result = await call<{cancelled?: boolean; restored?: number}>("data.restore",
        {id: entity.id, ...(file ? {data: file} : {})}, false);
      if (result.ok && !result.value?.cancelled) props.notify("个体备份已恢复。", "success", entity.id);
    } catch (error) {
      props.notify(error instanceof Error ? error.message : String(error), "error");
    }
  };
  const exportBackup = async () => {
    if (!entity) return;
    const name = entity.name.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, "_").trim() || entity.id;
    const result = await call<string | {cancelled: boolean}>("data.export", {includeCredentials, id: entity.id, name}, false);
    if (!result.ok) return;
    if (typeof result.value === "string") {
      const url = URL.createObjectURL(new Blob([result.value], {type: "application/x-ndjson"}));
      const link = document.createElement("a");
      link.href = url;
      link.download = "nexus-" + name + ".jsonl";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } else if (result.value?.cancelled) return;
    props.notify("个体备份已导出。", "success");
  };
  const clean = async () => {
    const preview = await call<{files: number; bytes: number}>("attachments.orphans", undefined, false);
    if (!preview.ok || !preview.value) return;
    const {files, bytes} = preview.value;
    if (!files) {
      props.notify("没有未被引用的附件。", "success");
      return;
    }
    if (!await confirmAction(`删除 ${files} 个未被引用的附件（${fileSize(bytes)}）？`)) return;
    const removed = await call<{files: number}>("attachments.orphans", {remove: true}, false);
    if (removed.ok && removed.value) props.notify(`已清理 ${removed.value.files} 个附件。`, "success");
  };
  return (
    <Section title="本地数据" description={entity
      ? `备份「${entity.name}」的历史、附件、工作、设置与插件数据。`
      : "清理附件会回收未被对话和工作记录引用的附件所占的空间。"}>
      {entity && <Check checked={includeCredentials} onChange={setIncludeCredentials}>包含 API Key 与凭据</Check>}
      <div className="actions">
        {entity && <>
          <button className="button" type="button" disabled={busy} onClick={() => void exportBackup()}>
            <Download size={16} />导出 JSONL
          </button>
          <button className="button" type="button" disabled={busy} onClick={() => android ? void restore() : picker.current?.click()}>
            <Upload size={16} />恢复 JSONL
          </button>
          {!android && <input ref={picker} type="file" hidden accept=".jsonl" onChange={event => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void restore(file);
          }} />}
        </>}
        <button className="button" type="button" disabled={busy} onClick={() => void clean()}>
          <Trash2 size={16} />
          清理未引用附件
        </button>
        <button className="button danger" disabled={busy} onClick={async () => {
          if (await confirmAction("清除主交流全部模型请求记录？不会删除对话。")) {
            const result = await call("model.requests.clear", {runId:props.state.runs.find(item => item.scope === "main")?.id});
            if (result.ok) props.notify("已清除主交流请求记录", "success");
          }
        }}>清除主交流请求记录</button>
      </div>
    </Section>
  );
}
