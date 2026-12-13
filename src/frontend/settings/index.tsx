import { useId, useRef, useState } from "react";
import type { PanelProps } from "./shared.js";
import { Providers } from "./providers.js";
import { RuntimeSettings, PermissionRules, Projects } from "./runtime.js";
import { McpSettings, Skills } from "./integrations.js";
import { FrontendPacks, LocalData } from "./storage.js";
import { Plugins } from "./plugins.js";
import "./settings.css";

export type { PanelProps } from "./shared.js";

export function SettingsPanel(props: PanelProps & { open: boolean }) {
  const [active, setActive] = useState("providers");
  const page = useRef<HTMLElement>(null);
  const id = useId();
  const sections = [
    { id: "providers", title: "服务商与模型", content: <Providers {...props} /> },
    { id: "runtime", title: "运行", content: <RuntimeSettings {...props} /> },
    { id: "permissions", title: "权限", content: <PermissionRules {...props} /> },
    ...(props.state.platform === "desktop" ? [
      { id: "projects", title: "项目", content: <Projects {...props} /> },
      { id: "mcp", title: "MCP 服务", content: <McpSettings {...props} active={props.open && active === "mcp"} /> },
    ] : []),
    { id: "skills", title: "技能", content: <Skills {...props} /> },
    { id: "appearance", title: "界面", content: <FrontendPacks {...props} /> },
    { id: "data", title: "本地数据", content: <LocalData {...props} /> },
  ];
  return (
    <main className="page settings-page" ref={page}>
      <h1 className="settings-title">设置</h1>
      <nav className="settings-navigation" aria-label="设置分区">
        {sections.map((section) => <button type="button" key={section.id}
          aria-pressed={active === section.id} aria-controls={`${id}-${section.id}`}
          onClick={() => {
            setActive(section.id);
            const scroll = page.current?.closest(".stage-scroll");
            if (scroll) scroll.scrollTop = 0;
          }}>{section.title}</button>)}
      </nav>
      <div>
        {sections.map((section) => <div key={`${props.state.epoch}:${section.id}`} id={`${id}-${section.id}`} hidden={active !== section.id}>
          {section.content}
        </div>)}
      </div>
    </main>
  );
}

export function PluginsPanel(props: PanelProps) {
  return (
    <main className="page settings-page">
      <h1 className="settings-title">插件</h1>
      <Plugins {...props} />
    </main>
  );
}
