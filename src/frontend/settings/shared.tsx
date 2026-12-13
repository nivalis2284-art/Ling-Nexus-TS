import { useEffect, useState, type ReactNode } from "react";
import { Copy, Eye, EyeOff } from "lucide-react";
import type { FrontendHost } from "../../frontend-host/types.js";
import type { Channel, Snapshot } from "../../core/types.js";
import { copyText } from "../conversation/markdown.js";

export interface PanelProps {
  host: FrontendHost;
  state: Snapshot;
  notify: (message: string, kind?: "error" | "success", targetId?: string) => void;
  reload: () => Promise<void>;
}

export function useAction({ host, state, notify, reload }: PanelProps) {
  const [busy, setBusy] = useState(false);
  const call = async <T,>(
    action: string,
    input?: unknown,
    refresh = true,
  ): Promise<{ ok: boolean; value?: T }> => {
    setBusy(true);
    try {
      const channel: Channel = host.channel;
      const value = await channel.call<T>(action, input);
      if (refresh) await reload();
      return { ok: true, value };
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error", action === "data.restore" ? state.entity?.id : undefined);
      return { ok: false };
    } finally {
      setBusy(false);
    }
  };
  return { busy, call };
}

export function Field({
  label,
  children,
  full,
  hint,
}: {
  label: string;
  children: ReactNode;
  full?: boolean;
  hint?: string;
}) {
  return (
    <label className={`field${full ? " settings-full" : ""}`}>
      <span>{label}</span>
      {children}
      {hint && <small className="muted">{hint}</small>}
    </label>
  );
}

export function SecretField({ label, value, onChange, load, notify, disabled, full }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  load?: () => Promise<string | null>;
  notify: PanelProps["notify"];
  disabled?: boolean;
  full?: boolean;
}) {
  const [visible, setVisible] = useState(false);
  const [saved, setSaved] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!value && !saved) setVisible(false);
  }, [value, saved]);
  const toggle = visible ? `隐藏${label}` : `显示${label}`;
  const copy = `复制${label}`;
  const act = async (action: "show" | "copy", button: HTMLButtonElement) => {
    if (action === "show" && visible) {
      setVisible(false);
      setSaved(undefined);
      return;
    }
    setBusy(true);
    try {
      const secret = value || saved || await load?.();
      if (!secret) return notify(`尚未配置${label}。`, "error");
      if (action === "copy") {
        await copyText(secret, button);
        notify(`已复制${label}。`, "success");
      } else {
        setSaved(value ? undefined : secret);
        setVisible(true);
      }
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    } finally { setBusy(false); }
  };
  return <div className={`settings-input-action${full ? " settings-full" : ""}`}>
    <Field label={label}>
      <input type={visible ? "text" : "password"} autoComplete="new-password"
        value={value || (visible ? saved : "") || ""} disabled={disabled} readOnly={busy}
        placeholder={disabled ? "保存时清除" : load ? "••••••••（已保存，留空保留）" : "未配置"}
        onChange={event => { setSaved(undefined); onChange(event.target.value); }} />
    </Field>
    <button className="icon-button" type="button" aria-label={toggle} title={toggle}
      disabled={disabled || busy || (!visible && !value && !load)} onClick={event => void act("show", event.currentTarget)}>
      {visible ? <EyeOff size={16} /> : <Eye size={16} />}
    </button>
    <button className="icon-button" type="button" aria-label={copy} title={copy}
      disabled={disabled || busy || (!value && !load)} onClick={event => void act("copy", event.currentTarget)}><Copy size={16} /></button>
  </div>;
}

export function Section({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <section className="card settings-section">
      <header className="settings-section-head">
        <h2>{title}</h2>
        {description && <p className="muted">{description}</p>}
      </header>
      {children}
    </section>
  );
}

export function Check({
  checked,
  onChange,
  children,
  disabled,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  children: ReactNode;
  disabled?: boolean;
}) {
  return (
    <label className="settings-check">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>{children}</span>
    </label>
  );
}
