# QQ ↔ Antigravity 本地桥（Sonwluma-Antigravity）

连接 **QQ（SnowLuma / NapCat / OneBot v11）** 与 **Google Antigravity（`agy` CLI / Gemini Interactions API）** 的轻量本地聊天桥接服务，基于 Node.js 原生 ESM 构建（仅依赖 `ws`），自带深浅色 Web 管理控制台与完整审计日志。

---

## 核心特性

- **三种 AI 后端模式，支持状态页一键热切换**
  - **`agy` · 本机 CLI（`local`）**：直接调用本机 Windows/Linux 的 `agy` 可执行文件（自动探测 `%LOCALAPPDATA%\agy\bin\agy.exe`），免 SSH 开销，原生支持本机收图与隔离工作目录。
  - **`agy` · 远程 CLI（`ssh` / `http`）**：通过 SSH 直连（`BatchMode` 密钥鉴权 + `scp` 传图）或远端 HTTP 包装服务调用 Linux 服务器上的 `agy` CLI。
  - **`cloud` · 官方云端接口**：直连 Google Gemini Interactions API（`remote` 云端沙箱），支持配置思考深度（`thinkingLevel`）、联网搜索、网页读取与图片发送。
- **性能保活与长会话自动瘦身（`agy` 模式）**
  - **常驻保活（`keepAliveMinutes`）**：为活跃会话复用 `stream-json` 常驻子进程，跳过冷启动耗时；配置变更或空闲超时后自动回收。
  - **摘要瘦身（`compactMaxDbMB` / 手动 `🧹 瘦身`）**：当会话 `.db` 体积达到阈值或手动触发时，自动将历史记忆总结为 800 字以内摘要，开启新会话注入背景并无缝更新会话绑定 ID。
  - **零开销会话核对（`🔍 查模型`）**：通过只读查询 `conversations/*.db` 检查每条会话实际使用的模型、思考强度、轮次与 `.db` 体积，不消耗模型额度。
- **OneBot 自动探测与一键填入**：自动发现本机 SnowLuma / NapCat 进程与配置文件（`onebot_*.json` / `onebot11_*.json`），探测端口在听状态，在 WebUI 弹窗中按用途挑好接口后一键填入表单。
- **精细化会话与触发控制**
  - **单独会话专属配置（`chat.sessionPrompts`）**：可按群号或私聊 QQ 单独覆盖人设提示词、模型与思考强度（自带强度后缀的模型自动隐藏冗余 `--effort` 参数）。
  - **防误触与群聊互动体验**：支持总开关、试运行（`dryRun`）、私聊/群聊独立白名单开关、指令前缀、点名关键词、引用机器人消息判定、戳一戳通知、按发送者隔离的接听窗口（`followupCount` / `followupSeconds`）以及空 `@` 等待询问。
  - **代开接听窗口（`security.delegateFollowupUsers`）**：授权 QQ 在群内点名机器人时只要同时 `@` 了其他群友（如“猫猫你和 `@XX` 聊一下”，自动排除 `@全体成员`），即可为对方开启同样规则的接听窗口，并在「状态」页展示「由 xxx 代开」支持一键关闭。
  - **防刷屏与限流保护**：超长回复按句自然拆段发送；遇到模型超额或 429 限流时自动回复提示语并支持按会话静默冷却（可在 WebUI 一键解除）。
- **多模态与安全拦截**
  - 原生接收 QQ 图片附件（`cloud` 转 base64，`local` 传本地路径，`ssh` 通过 `scp` 上传后自动清理），并预留语音 ASR / 图片 OCR 外挂命令模板。
  - `agy` 模式下禁止并阻断文件修改、终端命令执行等危险工具调用，工作目录与个人项目隔离。
  - Web 控制台与反向 WS 默认仅监听 `127.0.0.1`，所有请求留存按天切分的 `audit-YYYY-MM-DD.log` 审计记录。

---

## 环境要求

- **Node.js**：`>= 20`
- **QQ OneBot v11 实现**：SnowLuma / NapCat（开启 HTTP 动作接口与反向 WebSocket 客户端）
- **AI 后端（任选其一）**：
  - 本机 `agy` CLI：PowerShell 运行 `irm https://antigravity.google/cli/install.ps1 | iex` 安装并完成账号登录
  - 远程 Linux 服务器上的 `agy` CLI（配置好免密 SSH 私钥）
  - Google `GEMINI_API_KEY`（使用 `cloud` 模式）
- **Python 3（可选）**：仅在使用 `agy` 的「查模型」只读检查会话 SQLite 数据库，或部署 `remote/agy-bridge/server.py` HTTP 包装服务时需要。

---

## 快速开始

### 1. 安装依赖并启动

```powershell
npm install
npm start
```

Windows 下也可直接双击根目录的 [start.bat](./start.bat) 启动。首次运行会自动把 `config/config.example.json` 复制为 `config/config.json`。

### 2. 打开 Web 管理台配置

浏览器访问默认地址：**`http://127.0.0.1:7800`**（若修改了 `webui.host` / `webui.port` 以实际配置为准）：

1. **前置准备 SnowLuma 接口（以 SnowLuma 为例，一键填入前先配好）**：
   - **HTTP 服务端（`httpServers`，必填）**：负责**出站动作**（发消息、查引用原消息、解合并转发、戳一戳、断线轮询兜底）。在 SnowLuma 中确认已有或新建 HTTP 服务端（如 `127.0.0.1:3000` 或 `3004`，消息格式 `array`，建议设置 `accessToken`）。
   - **反向 WebSocket 客户端（`wsClients`，推荐必填）**：负责**实时入站收消息**（低延迟接收群聊/私聊/戳一戳事件）。在 SnowLuma 新建 WS 客户端指向 `ws://127.0.0.1:3002/ws`（或 `/onebot/v11/ws`），消息格式 `array` 并填写 `accessToken`。
   - **HTTP 客户端（`httpClients`，可选备用）**：负责 **HTTP 方式入站收消息**（可作反向 WS 备份或纯 HTTP 入站，同开会自动按 `message_id` 去重）；如需使用请指向 `http://127.0.0.1:3003/onebot/http-post`。
   - **正向 WebSocket 服务端（`wsServers`，如默认 `3001`）**：本桥暂不使用，保持默认即可。
2. **一键自动探测并填入 QQ 配置**：在「配置 → OneBot」顶部点击 **「🔍 自动探测 SnowLuma / NapCat 并一键填入」**（或点击 **「📂 手动选择 onebot_*.json」**），在弹窗中选好对应接口后点击 **「一键填入表单」** 并保存配置即可。
3. **选择并配置后端**：在「配置 → AI 模型后端」选择 `agy`（`local` / `ssh` / `http`）或 `cloud`；
   - 若使用 **本机 `agy` CLI（`local`）**，先在终端运行 `agy models` 确认已登录可用，`agyPath` 和 `workspace` 留空即可自动探测程序路径并创建隔离空目录 `data/agy-workspace`。
   - 若使用 **远程 `ssh` 模式**，填写主机、端口、用户名、私钥路径及远端隔离工作目录（如 `/opt/sonwluma-agy/workspace`）。
4. **验证与上线**：建议先开启「试运行」并用「测试 / 发送」页验证消息归一化、白名单和拆段效果；确认无误后在「配置 → 安全」配置允许私聊 QQ / 群号，最后在「状态」页打开「总开关」。

> 除监听地址和端口外，配置保存（`Ctrl+S`）与「状态」页开关均支持**立即热更新**，无需重启进程。

---

## 目录结构

```text
Sonwluma-Antigravity/
├── config/
│   └── config.example.json   # 配置模板（首次运行生成本地 config/config.json）
├── remote/
│   └── agy-bridge/           # 可选的远端 Linux HTTP 包装服务及 systemd 示例
├── scripts/
│   ├── autostart.ps1         # Windows 开机登录自启动任务计划脚本
│   └── check.mjs             # 语法检查与单元测试脚本（npm run check）
├── src/
│   ├── backends/
│   │   ├── agy.js            # agy 后端（支持 local / ssh / http、保活、瘦身与核对）
│   │   ├── cloud.js          # 官方 Gemini Interactions API 后端
│   │   └── index.js          # 后端注册与获取
│   ├── webui/                # 管理控制台前端（HTML / CSS / 原生 JS）
│   ├── config.js             # 配置加载、热更新与会话级覆盖解析
│   ├── engine.js             # 消息主流程、限流冷却、空@等待与会话瘦身
│   ├── logger.js             # 内存运行日志与按天审计日志
│   ├── main.js               # 服务入口
│   ├── normalize.js          # OneBot 事件归一化（@提及/引用/回复/图片/转发）
│   ├── onebot-discover.js    # 本机 SnowLuma / NapCat 配置自动探测与解析
│   ├── onebot.js             # 反向 WS、HTTP POST 与轮询兜底通道
│   ├── queue.js              # 按会话串行 + 全局并发限制队列
│   ├── sessions.js           # 本地会话映射持久化（data/sessions.json）
│   ├── split.js              # 按句自然拆段
│   ├── trigger.js            # 白名单、点名、戳一戳、接听窗口（含代开）与冷却判定
│   └── webui.js              # HTTP 管理台与 API 路由
├── package.json
└── start.bat
```

---

## 开发与校验

运行全量语法检查与核心模块单元测试：

```powershell
npm run check
```

---

## GitHub 归档与隐私安全提示

`.gitignore` 已默认忽略所有敏感配置与运行数据（包括 `config/config.json`、`data/`、`logs/`、`bak/`、`node_modules/` 等）。

在推送到公开或私有仓库前，请再次确认不要手动提交包含以下内容的文件：
- `config/config.json`（含 `GEMINI_API_KEY`、OneBot `accessToken`、SSH 主机与私钥路径）
- `data/`、`logs/`、`bak/`（含 QQ 群友聊天审计记录、会话 ID 与历史备份）
