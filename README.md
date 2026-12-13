# Ling Nexus

Ling Nexus 是一个跑在自己设备上的个人 AI 助手，支持 Windows、Linux 和 Android。聊天记录、记忆、插件数据和 API 密钥全部存在本地，不需要注册账号，也不依赖云端托管。

它开箱就能直接聊天和干活，但最有意思的部分在于**插件系统**：除了给 AI 加新工具、记事本或联网搜索，你还可以直接装插件**替换掉系统自带的机制**——比如换一套自己更喜欢的上下文压缩策略、按任务自动选模型，或者接一套新协议。插件都在隔离沙箱里运行，万一某个第三方插件写崩了或超时，系统会自动切回内置版本，不会把软件弄坏。

## 下载与安装

打开 GitHub 仓库的 [Releases](https://github.com/nivalis2284-art/Ling-Nexus-TS/releases) 页面下载对应平台的安装包：

- **Windows（x64）**：下载 `Nexus_0.1.0_x64-setup.exe` 双击安装，支持 Windows 10 22H2 及 Windows 11。安装包自带 Node.js 和所有运行依赖，不用自己配环境（如果电脑里没有 WebView2，安装程序会自动联网补装）。关掉主窗口后程序会缩到系统托盘继续在后台干活，右键托盘图标可以切回窗口、打开安全模式或彻底退出。
- **Android**：下载 `app-debug.apk` 直接安装，要求 Android 8.0 及以上。手机端自带本地数据库和完整运行核心，不连电脑也能独立用。切到后台或息屏后任务会继续跑，通知栏可以随时查看状态或点停止。

## 首次使用

1. 第一次打开时，先给你的第一个 AI「个体」起个名字（以后在侧栏顶部随时能新建或切换多个互相隔离的个体）。
2. 点开「设置 → 服务商与模型 → 添加提供商」，选一个常用预设或填你自己的接口地址和 API Key，点「测试连接」和「拉取模型列表」保存好模型。
3. 回到「交流」就可以开聊了。需要记忆、搜索或提醒，直接去「插件」页点一下就能装上。

## 自带插件与玩法

打开「插件」页，内置了 4 个电脑和手机通用的插件，按需安装即可：

- **记忆与成长**：自动记下聊过的事和摘要，也能手动存笔记、分类、置顶或搜索；配好向量模型后还能按语义回忆旧事。
- **交接摘要**：拿来演示「替换上下文压缩」的插件。装好后去「插件 → 系统机制接管」把它选成上下文压缩器，就能按目标、进展和待办来压缩长对话，随时也能切回系统默认。
- **定时跟进与提醒**：支持定一次提醒或者按小时循环提醒，可以在页面里管，也能直接在聊天里顺嘴交代。每个提醒插件都能单独设成「关闭 / 仅发通知 / 允许主动唤醒」。
- **多引擎网页研究**：支持免 Key 的 Mwmbl、Brave、Tavily 和自建 SearXNG，能把长网页拆成纯文本分页读，顺着里面的链接继续查。

如果你从社区拿到了第三方插件，在「插件 → 安装插件」里直接导入 `.json` 或 `.zip` 文件就行。几个实用细节：

- 在「系统机制接管」里，除了上下文压缩，上下文编排、模型路由、长结果整理、权限复核、自定义模型协议和附件解析也都能换成插件版。
- 聊天输入框打 `/` 可以直接呼出插件提供的快捷指令（只展示插件返回的卡片，不花模型额度）。
- 插件详情里能看到它要了哪些权限、准备连哪些域名、挂了哪些钩子；单个钩子都能独立关掉。桌面端带 MCP 配套模板的插件，必须经你看完配置、点确认后才会导入。

## 日常顺手的小功能

- **随时插话和喊停**：AI 正在跑的时候，可以直接发消息选「调整当前任务」（没开始的操作会跳过，按你的新要求接着干），或者选「本轮结束后发送」排队；想撤回重来也支持编辑重发、重新生成和撤销一次。
- **电脑端后台工作**：大一点的活可以交给「后台工作」和「子代理」慢慢干，不耽误前台继续聊天。输入框打 `@` 能搜工作区里的文件，改文件前会弹出逐行对比让你批准，改错了也能一键撤销。
- **本地备份**：每个个体都有自己的本地 SQLite 数据库（Windows 默认在 `%LOCALAPPDATA%\NexusTS`，Linux 在 `~/.local/share/nexus-ts`）。在「设置 → 本地数据」可以把整个个体导出成 JSONL 文件备份，或者一键恢复；导出时可以自己选要不要顺带把 API Key 一起打包进去。
- **换界面皮肤**：在「设置 → 界面」能导入第三方 ZIP 前端皮肤包。万一第三方皮肤打不开，Windows 右键托盘点「安全模式」、源码版访问 `/?safe=1`、手机端按系统返回键，都能立刻救回默认界面。

## 从源码运行与打包

需要 **Node.js 24.14+**（Windows 构建会用到系统自带的 .NET Framework 4.x C# 编译器）：

```sh
npm ci
npm run build
npm start
```

启动后在浏览器打开终端印出的本地地址即可。可以用 `--home <数据目录> --workspace <工作区> --port <端口>` 指定路径和端口，加上 `--default-ui` 强制用官方默认界面。

**自己打包安装包：**

- **Windows 安装程序**：装好 Rust MSVC 工具链和 Visual Studio 2022 C++ Build Tools 后执行 `npm run desktop:build`，安装包会生成在 `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`。
- **Android APK**：装好 JDK 17–23 和 Android SDK 35（Build Tools 35.0.0），设好 `JAVA_HOME` 和 `ANDROID_HOME` 后执行 `npm run android:build`，APK 在 `android/app/build/outputs/apk/debug/app-debug.apk`（也可以直接用 `.github/workflows/android.yml` 在 GitHub Actions 里编）。

**跑测试：**

```sh
npm run typecheck
npm test
npm run test:browser
```

浏览器测试需要装有 Chrome、Chromium 或 Edge（或通过 `CHROME_PATH` 指定）。Windows 桌面壳测试跑 `cargo test --manifest-path src-tauri/Cargo.toml`。

## 开发插件与前端皮肤

如果你想给 Ling Nexus 写自己的插件或换一套界面皮肤，直接去 GitHub [Releases](https://github.com/nivalis2284-art/Ling-Nexus-TS/releases) 页面下载 **`nexus-sdk.zip`** 即可。压缩包里已经打包好了：

- `plugin-sdk/`：插件开发指南、TypeScript 类型、本地校验和打包脚手架（支持导出 `.json` / `.zip`），以及官方 4 个插件的完整源码参考。
- `frontend-sdk/`：前端皮肤开发指南与独立起步模板。

## 许可证

[MIT License](LICENSE)
