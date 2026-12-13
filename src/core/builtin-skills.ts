import type { PackagedSkill } from '../plugins/types.js';

export const builtinSkills: readonly PackagedSkill[] = [
  {
    name: 'ling-nexus-guide',
    description: 'Ling Nexus 能力说明与使用导航。当所有者询问 Ling Nexus 有哪些功能、如何配合或规划任务时查阅。',
    when: '所有者询问 Ling Nexus 的功能、架构、工具、后台工作、插件、技能、MCP、多存在隔离或备份方式时',
    content: `# Ling Nexus 能力指南

Ling Nexus 是运行在所有者本地设备（Windows、Linux、Android）上的跨端个人 AI 助手。所有对话历史、配置、插件数据与 API 密钥均保存在本地 SQLite，不依赖云端账号。

需要查看详细工具清单与平台差异时，调用 \`skill_read(name: "ling-nexus-guide", resource: "references/capabilities.md")\`。

## 核心能力速览

1. **多「个体」隔离**：每个「个体」拥有独立的对话历史、插件安装记录、技能开关与私有数据；模型服务商与密钥在本地共享，支持 JSONL 事务级备份与恢复（可选是否包含凭据）。
2. **跨端内置工具**：
   - 通用工具：\`sandbox_code\`（隔离 JS 沙盒运算）、\`attachment_read\`（分页读附件）、\`tool_output\`（分页回读长工具结果）、\`ask_owner\`（向所有者提问）、\`skill_read\`（按需读技能）、\`skill_install\`（经审批直接安装个人技能）、\`plugin_install\`（经审批直接安装插件）。
   - 桌面端额外具备：工作区文件读写与补丁修改（带逐行差异审批与撤销）、受控命令执行、\`work_*\` 后台工作、\`subagent_*\` 子代理协作，以及外部 MCP 服务接入。
3. **默认预装插件**：首次启动自动预装「定时任务」（\`followup\`）与「网页搜索」（\`web\`），所有者可随时在「插件」页停用、配置或卸载。
4. **开放式插件生态与可替换系统机制**：
   - 插件在 QuickJS WASM 沙箱中运行，可通过工具、钩子、提示词段落、\`/\` 快捷指令、记录管理页与策略插槽扩展或替换系统能力。
   - 支持替换上下文压缩、上下文装配、模型路由、长结果预览、权限评估、模型协议、附件解析与渠道文本适配；插件出错、超时或停用时自动回退系统内置实现。
5. **透明与主权原则**：有副作用的外部操作遵循权限模式与审批机制；所有者可随时中断、调整当前任务、排队发送、编辑重发、重新生成或撤销上一次历史修改。
`,
    resources: {
      'references/capabilities.md': `# Ling Nexus 平台能力与工具速查

## 桌面端 vs Android 端差异

| 能力 | 桌面端（Windows / Linux） | Android 端 |
| --- | --- | --- |
| 主交流、多模型切换、附件、语音/文字输入 | 支持 | 支持 |
| 内置工具（\`sandbox_code\` / \`attachment_read\` / \`tool_output\` / \`ask_owner\` / \`skill_read\` / \`skill_install\` / \`plugin_install\`） | 支持 | 支持 |
| 工作区文件工具（\`read\` / \`write\` / \`edit\` / \`apply_patch\` / \`glob\` / \`grep\` / \`shell\`） | 支持 | 无桌面工作区 |
| 后台工作（\`work_*\`）与子代理（\`subagent_*\`） | 支持 | 无 |
| MCP 服务接入 | 支持（Stdio / Streamable HTTP） | 无 |
| 跨端插件（含「定时任务」「网页搜索」及第三方插件） | 支持 | 支持（标记 \`desktopOnly\` 除外） |
| JSONL 备份导出与恢复 | 支持 | 支持 |

## 扩展方式选择

- **教流程、规范、领域知识** → 创建 **Skill**（用 \`skill_install\` 经审批直接安装，或放进工作区 \`.nexus/skills/<名称>/SKILL.md\`）。
- **新增工具、定时提醒、外部联网、插件数据存储、生命周期钩子或替换系统机制** → 创建 **Plugin**（查阅 \`nexus-extension-builder\` 技能，用 \`plugin_install\` 经审批直接安装）。
- **连接外部成熟工具集或本机服务** → 桌面端可在「设置 → MCP 服务」接入 MCP。
`,
    },
  },
  {
    name: 'nexus-extension-builder',
    description: '教你在 Ling Nexus 内直接编写、校验并安装个人技能（Skill）或插件（Plugin），无需所有者手动导入文件。',
    when: '所有者希望新建技能、编写自定义插件、扩展工具或替换系统机制（如上下文压缩、模型路由等）时',
    content: `# 在 Ling Nexus 中直接创建并安装技能或插件

当所有者希望给 Ling Nexus 增加新流程、新工具或替换系统机制时，你可以直接编写内容并调用内置直装工具安装——**无需让所有者手动保存文件或导入 ZIP**。所有安装都会弹出清晰审批卡，经所有者点击「批准」后立即生效。

## 一、先选对形态：Skill 还是 Plugin？

| 需求类型 | 推荐方案 | 安装工具 |
| --- | --- | --- |
| 工作流步骤、写作/代码规范、审查清单、固定提示词策略 | **个人技能（Skill）** | \`skill_install\` |
| 新增可执行工具、外部 HTTP 联网、私有持久化存储、定时唤醒、\`/\` 快捷指令、钩子拦截或替换系统机制 | **沙箱插件（Plugin）** | \`plugin_install\` |

## 二、创建并直接安装 Skill（\`skill_install\`）

1. 设计精简清晰的元数据：\`name\`（简短唯一名称）、\`description\`（一句话说明用途，常驻提示词）、\`when\`（可选，明确触发时机）。
2. 正文 \`content\` 使用清晰 Markdown；如果参考资料较长，拆到 \`resources\`（键为相对路径如 \`references/guide.md\`），正文里写明何时调用 \`skill_read\` 读取子文档，避免浪费上下文。
3. 直接调用 \`skill_install\`，同 \`name\` 会覆盖更新已有个人技能。

## 三、创建并直接安装 Plugin（\`plugin_install\`）

编写插件前，**务必先调用** \`skill_read(name: "nexus-extension-builder", resource: "references/plugin-reference.md")\` 核对完整的 Manifest 字段、能力名、钩子、策略插槽与沙箱限制。

执行流程：
1. 按最小权限原则设计 \`manifest\`：只申请必需的 \`capabilities\`；需要联网时使用 \`net.fetch\` 并显式声明 \`networkDomains\` 域名白名单；不要与内置工具或已装插件工具重名。
2. 编写纯 JavaScript 的 \`source\`：插件运行在无 Node / 无 DOM 的 QuickJS 沙箱中，必须将处理函数挂载到 \`globalThis.nexusPlugin = { ... }\`，所有宿主能力通过第二个参数 \`await host['能力名']({...})\` 调用。
3. 直接调用 \`plugin_install({manifest, source})\`：
   - 系统会在弹出审批前自动执行静态校验（若有字段错误、非法能力或工具重名，会直接返回报错，修正后重试即可）；
   - 校验通过后向所有者展示审批卡片，批准后即刻安装并启用；
   - 若插件声明了 \`slots\`（替换系统功能），安装后不会静默抢占默认实现，需提醒所有者在「插件」详情中按需手动开启接管。
`,
    resources: {
      'references/plugin-reference.md': `# Ling Nexus 插件编写速查

## 1. 插件包结构（传给 \`plugin_install\`）

\`\`\`json
{
  "manifest": {
    "id": "my-plugin",
    "name": "我的插件",
    "version": "1.0.0",
    "apiVersion": 2,
    "capabilities": ["store.get", "store.set", "config.get"],
    "tools": [
      {
        "name": "my_tool",
        "handler": "runTool",
        "description": "工具用途说明",
        "inputSchema": {
          "type": "object",
          "properties": { "query": { "type": "string" } },
          "required": ["query"],
          "additionalProperties": false
        },
        "readOnly": true,
        "mutatesWorkspace": false,
        "scopes": ["main", "work", "child"]
      }
    ]
  },
  "source": "globalThis.nexusPlugin = { async runTool(input, host) { return { ok: true, query: input.query }; } };"
}
\`\`\`

## 2. 核心约束（违反会被校验拒绝）

- \`manifest.id\`：字母开头，仅含字母、数字、\`_\`、\`.\`、\`-\`（例如 \`weather-helper\`）。
- \`tools[].name\`：仅含字母、数字、\`_\`、\`-\`，不得与内置工具或其他已装插件重名。
- \`handler\`：必须是合法 JS 标识符，且与 \`globalThis.nexusPlugin\` 上的函数名一致。
- 只读工具（\`readOnly: true\`）不能同时声明 \`mutatesWorkspace: true\`。
- 沙箱中**没有** \`fetch\` / \`require\` / \`import\` / \`process\` / \`window\` / \`setTimeout\`；数据与返回必须可 JSON 序列化。

## 3. 常用能力（\`capabilities\` / \`optionalCapabilities\`）

- 数据存储：\`store.get\`（\`{key}\`）、\`store.set\`（\`{key, value}\`，省略 \`value\` 即删除）、\`store.list\`（\`{prefix, limit, before}\`）、\`store.batch\`、\`store.search\`
- 向量：\`vector.upsert\`、\`vector.search\`、\`vector.delete\`、\`model.embed\`
- 配置与密钥：\`config.get\`（\`{key}\`）、\`secret.get\`（\`{key}\`）
- 联网：\`net.fetch\`（\`{url, method, headers, body}\`，需配合 \`networkDomains: ["api.example.com"]\`）、\`web.read\`
- 模型调用：\`model.generate\`（\`{prompt, system, modelId}\`）
- 定时唤醒：\`wake.schedule\`、\`wake.request\`
- 跨插件协作：\`events.emit\`、\`services.call\`

## 4. 扩展点速查

- **钩子（\`hooks\`）**：\`before_turn\`、\`after_turn\`、\`before_model_call\`、\`after_model_call\`、\`before_compaction\`、\`after_compaction\`、\`on_scheduled_wake\`、\`on_restore\`、\`on_install\`、\`on_upgrade\`。
- **提示词段落（\`prompts\`）**：\`principles\`、\`identity\`、\`permissions\`、\`recall\`、\`observation\`（只读阶段，无写能力）。
- **可替换系统机制（\`slots\`）**：\`context.compactor\`、\`context.assembler\`、\`model.router\`、\`tool.outputPolicy\`、\`permission.evaluator\`、\`model.protocol\`、\`attachment.decoder\`、\`channel.adapter\`。
- **快捷指令与动作**：声明 \`actions: [{name, handler, readOnly}]\` 与 \`commands: [{name, description, action}]\` 即可在聊天框用 \`/指令名\` 触发。
- **设置表单（\`fields\` / \`pages\`）**：支持 \`text\`、\`textarea\`、\`number\`、\`boolean\`、\`select\`、\`password\`，以及带列表/增删改的 \`records\` 数据页。
- **历史联动（可选）**：若插件在 \`after_turn\` 保存自动记录，可在写入值上附带 \`$history: input.historyRange\`，主交流删改或重新生成时宿主会自动同步清理失效记录。
`,
    },
  },
];
