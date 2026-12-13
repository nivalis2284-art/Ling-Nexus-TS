# Ling Nexus

Ling Nexus 是一个跑在自己设备上的个人 AI 助手，支持 Windows、Linux 和 Android。聊天记录、设置、插件数据和 API 密钥全部保存在本地，不需要注册账号，也不依赖云端托管。

它开箱就能聊天、干活、定时提醒和联网搜索，同时预留了完整的**插件与技能扩展接口**：除了添加新工具和工作流，你也可以用第三方插件替换上下文压缩、模型路由、模型协议、附件解析等系统自带机制。所有插件都在隔离沙箱里运行，万一出错或超时会自动回退到系统默认实现，不会把软件弄坏。

## 下载与安装

去 GitHub [Releases](https://github.com/nivalis2284-art/Ling-Nexus-TS/releases) 页面下载对应平台的安装包：

- **Windows（x64）**：下载 `Nexus_0.1.1_x64-setup.exe` 双击安装，支持 Windows 10 22H2 及 Windows 11。安装包自带 Node.js 和所有运行依赖，不用自己配环境（如果缺少 WebView2，安装程序会自动补装）。关掉主窗口后程序会缩进系统托盘继续在后台运行，右键托盘图标可以唤回窗口、打开安全模式或退出。
- **Android**：下载 `app-debug.apk` 直接安装，要求 Android 8.0 及以上。手机端自带本地数据库和完整内核，不连电脑也能独立运行。切到后台或息屏后任务会继续跑，通知栏可随时查看进度或停止。

已安装旧版的用户，打开应用内「设置 → 检查更新」即可手动检查新版本并校验下载覆盖升级。

## 首次使用

1. 第一次打开时，先给你的第一个 AI「个体」起个名字（之后点左上角随时可以新建、重命名或切换多个互相隔离的个体）。
2. 打开「设置 → 服务商与模型 → 添加提供商」，选一个常用预设或填写自己的接口地址与 API Key，测试连接并拉取模型后保存。
3. 回到「主交流」就可以直接对话。软件首次启动会自动预装好「定时任务」和「网页搜索」两个插件，不需要手动去找。

## 内置插件与内置技能

### 默认预装的 2 款插件（电脑和手机通用，随时可停用或卸载）

- **定时任务**：支持单次提醒或按小时周期循环提醒，可以在插件详情里增删改，也可以直接在聊天里顺嘴交代。支持单独设置「关闭 / 仅通知 / 允许主动唤醒」。
- **网页搜索**：支持免 Key 的 Mwmbl、Brave Search、Tavily 和自建 SearXNG，能把长网页拆成纯文本分页读取，并顺着正文链接继续查阅。

### 默认内置的 2 个技能与 AI 直装能力

- **Ling Nexus 能力说明（`ling-nexus-guide`）**：让 AI 清楚知道自己身处的平台有哪些工具、后台工作、插件和备份能力，随时按需翻阅、平时不占上下文。
- **插件与技能自建指南（`nexus-extension-builder`）**：你可以直接让 AI 帮你写一个新的技能或自定义插件。AI 写完并通过静态校验后，会弹出清晰的审批卡片（列出申请的权限、联网域名或技能正文），**你点一下「批准」就会自动装进 Ling Nexus 立刻生效**，不用自己折腾导出导入。

### 第三方插件与核心机制替换

拿到社区插件后，在「插件 → 导入插件」里直接选 `.json` 或 `.zip` 文件（或粘贴 JSON），审阅权限后确认安装。

- 插件列表和详情会自动标出 **「替换系统功能」** 或 **「拓展功能」** 标签；如果安装了可替换系统机制的插件（如自定义上下文压缩、模型路由、模型协议等），在那个插件自己的详情里即可一键切换接管或恢复系统默认。
- 聊天输入框打 `/` 可以直接呼出技能或插件快捷指令；在「设置 → 技能」里可以为每条技能单独开关。
- 插件详情里可以看到声明的能力、联网域名白名单、工具和钩子列表，每个钩子都能独立停用。

## 日常顺手的功能

- **随时插话和撤回**：AI 运行中可以直接发消息选「调整当前任务」（跳过未开始的旧步骤）或「本轮结束后发送」排队；支持编辑重发、重新生成和单次撤销。
- **电脑端后台工作**：耗时的活可以交给「工作中心」里的后台工作和子代理慢慢跑，不耽误前台聊天。输入框打 `@` 能搜工作区文件，改文件前会展示逐行对比供批准，改错了支持撤销。
- **本地备份与恢复**：每个个体都有独立的本地 SQLite 数据库（Windows 默认在 `%LOCALAPPDATA%\NexusTS`，Linux 在 `~/.local/share/nexus-ts`）。在「设置 → 本地数据」可导出或恢复 JSONL 备份，导出时自选是否包含 API Key。
- **换前端界面**：在「设置 → 界面」支持导入第三方 ZIP 前端包，浅色、深色和跟随系统主题可随时切换。遇到第三方界面打不开，Windows 右键托盘选「安全模式」、源码版访问 `/?safe=1`、手机端按系统返回键都能立刻救回官方界面。

## 从源码运行与打包

需要 **Node.js 24.14+**（Windows 构建会用到系统自带的 .NET Framework 4.x C# 编译器）：

```sh
npm ci
npm run build
npm start
```

启动后打开终端打印的本地地址即可。可用 `--home <数据目录> --workspace <工作区> --port <端口>` 指定路径和端口，加 `--default-ui` 强制使用默认界面。

**自己打包安装包：**

- **Windows 安装程序**：装好 Rust MSVC 工具链和 Visual Studio 2022 C++ Build Tools 后执行 `npm run desktop:build`，安装包在 `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`。
- **Android APK**：装好 JDK 17–23 和 Android SDK 35（Build Tools 35.0.0），设好 `JAVA_HOME` 和 `ANDROID_HOME` 后执行 `npm run android:build`，APK 在 `android/app/build/outputs/apk/debug/app-debug.apk`（也可通过 `.github/workflows/android.yml` 在 GitHub Actions 构建）。

**跑测试：**

```sh
npm run typecheck
npm test
npm run test:browser
```

浏览器测试需要 Chrome、Chromium 或 Edge（可用 `CHROME_PATH` 指定）。Windows 桌面壳测试跑 `cargo test --manifest-path src-tauri/Cargo.toml`。

## 开发插件与前端界面

想给 Ling Nexus 写插件或做自定义前端，直接去 GitHub [Releases](https://github.com/nivalis2284-art/Ling-Nexus-TS/releases) 下载 **`nexus-sdk.zip`** 即可，压缩包自带：

- `plugin-sdk/`：插件开发手册、TypeScript 类型、离线校验和打包脚手架（输出 `.json` / `.zip`），以及 4 份官方参考插件源码（含「定时任务」「网页搜索」及可选范例「记忆与成长」「交接摘要」）。
- `frontend-sdk/`：前端包开发手册与独立起步模板。

## 许可证

[MIT License](LICENSE)
