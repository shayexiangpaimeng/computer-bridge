# Computer Bridge

本地工具桥：给 SillyTavern 里的角色提供联网、文件读写、受控命令、调用 Codex 的能力。

## 组成

- `bridge_server.py`：本地 HTTP 服务，默认 `127.0.0.1:8765`。
- `bridge_config.json`：token、允许读写目录、命令白名单、Codex 路径、`vision` 视觉通道配置。
- `windows_ocr.ps1`：Windows 内置离线 OCR（读图中文字，零依赖，配合 `vision.use_windows_ocr`）。
- SillyTavern 扩展：`computer-bridge`，负责把角色消息里的工具标记转成调用。

## 启动

```powershell
python bridge_server.py
```

健康检查：`GET http://127.0.0.1:8765/health`
状态与事件：`GET /api/status`、`POST /api/events/push`（需 X-Bridge-Token）

## 工具

- `web_search`：联网搜索（Bing 优先，DuckDuckGo 兜底；重试 3 次）。
- `open_url`：抓取并提取网页正文（协议校验、gzip 解压、超时与重试）。
- `read_file` / `list_dir`：读取白名单目录。
- `write_file`：写入白名单目录。
- `run_command`：白名单命令自动执行，其余需要批准。
- `open_app`：打开浏览器/记事本/资源管理器等。
- `codex`：调用 Codex CLI（`--sandbox workspace-write --ephemeral`；`auto_approve_allowlist` 开启后直接执行；`codex_timeout` 默认 300 秒。已改用独立临时 HOME，桌面 Codex 会话同时运行时也可正常调用）。
- `approval`：`{ "id": "...", "allow": true|false }` 响应批准。

版本：6.1.0（读图全面升级：`vision` 可配 Gemini/Ollama 视觉模型返回画面描述；未配置时回退 Windows 离线 OCR + ASCII 明暗/主色调；所有视觉 HTTP 调用带硬性截止，网络挂起不卡读图）。

### 读图（read_file 图片分支）

- 已配置 `vision.provider = gemini`（需 `gemini_api_key`，可访问 Google）或 `ollama`（本地视觉模型）→ 返回 `[视觉描述]` 画面内容（人物/服装/背景/文字/构图/氛围）。
- 未配置 → Windows 离线 OCR 提取图中文字（`windows_ocr.ps1`，无网络无额外安装）+ ASCII 明暗缩略图 + 8×8 主色调网格 + 平均色。
- 视觉模型调用失败/超时 → 自动回退到离线 OCR + 明暗/色块，并在结果中如实说明。

## 安全边界

- 注意：当前 `auto_approve_allowlist: true` 时，白名单外命令和 Codex 也会直接执行；需要批准模式请把配置与酒馆扩展的 autoApprove 都改为 false。
- 所有请求需要 `X-Bridge-Token`。
- 写文件只在 `write_roots` 内（默认包含项目工作目录与 `SillyTavern\data`），可用于角色自编译更新世界书/角色卡源文件。
- 危险命令默认进入批准队列，由用户在酒馆里 `/pcapprove <id>` 放行。
- 调用 Codex 使用 `--sandbox workspace-write`，不授予危险全访问。
- 所有调用记录写入 `bridge.log`。
