# Computer Bridge — 让 SillyTavern 里的 AI 读写你的电脑

> 一个本地工具桥：给 SillyTavern 的角色提供**文件读写、联网搜索、网页抓取、受控命令执行**的能力，工具结果静默注入上下文，AI 基于真实文件内容回答，而不是凭空编造。

## 这是什么

两个部分，各司其职：

| 部分 | 作用 | 技术 |
|---|---|---|
| **前端扩展**（`前端扩展/computer-bridge/`） | 注册 AI 可调用的工具（read_file / write_file / web_search / open_url / run_command / 世界书 / 记忆等），处理自动续写、收尾、动作纪律 | JavaScript（SillyTavern 扩展） |
| **本地桥**（`桥服务端/computer-bridge/`） | 真正执行文件读写/网页抓取/命令的本地服务，监听 `127.0.0.1`，带 Token 认证与读写白名单 | Python 3 **纯标准库，零第三方依赖** |

前端扩展把工具调用发给桥，桥在电脑上执行，再把结果返回给扩展注入聊天上下文。

## 核心特性

- **读文件**：txt/md/json/代码；Word/PDF/Excel/PPT/EPUB/ZIP 自动提取文本；dll/exe 二进制信息；图片 → 视觉模型画面描述 / Windows 离线 OCR / ASCII 明暗 + 主色调（三级回退）
- **写文件**：受 `write_roots` 白名单限制，只写允许的目录
- **联网**：Bing 优先、DuckDuckGo 兜底的搜索；网页正文抓取
- **受控命令**：前缀白名单自动执行，白名单外进入批准队列，由用户在酒馆里放行
- **视觉通道**：可配 Gemini / 本地 Ollama 视觉模型；未配置或失败时自动回退离线 OCR + 明暗/色块，网络挂起不卡读图
- **世界书 / 记忆工具**：读写世界书条目、追加长期记忆，AI 可自我维护设定档案

## 快速开始

```
# 1. 前端：把 前端扩展/computer-bridge/ 复制到酒馆扩展目录
#    C:\SillyTavern\public\scripts\extensions\computer-bridge\

# 2. 桥：把 桥服务端/computer-bridge/ 放到任意目录（bridge_server.py 与 bridge_config.json 必须同目录）

# 3. 配置 bridge_config.json：
#    - token 留空则启动时自动生成（在日志里查看）
#    - read_roots / write_roots 改成你自己的目录白名单
#    - command_allowlist 按需增删

# 4. 启动桥
cd 桥服务端\computer-bridge
python bridge_server.py

# 5. 验证
#    浏览器打开 http://127.0.0.1:8765/health

# 6. 酒馆里 Ctrl+F5 刷新，扩展设置里填 Bridge URL 与 Token
```

完整安装步骤见 [使用说明.md](使用说明.md)。

## 安全边界

- 桥只监听 `127.0.0.1`，不对外网开放
- 所有请求需要 `X-Bridge-Token`
- 写文件只在 `write_roots` 内；命令执行受 `command_allowlist` 约束
- 危险命令默认进入批准队列，`auto_approve_allowlist: false` 时全部需人工放行
- 所有调用记录写入 `bridge.log`

> ⚠️ 本仓库的配置已脱敏（token 置空、路径泛化为 `<YourName>` 占位）。**使用前务必改回你自己的路径，并设置自己的 token。**

## 文件结构

```
computer-bridge/
├── 使用说明.md                  ← 完整安装与使用说明
├── 前端扩展/computer-bridge/
│   ├── index.js                 ← 扩展主逻辑（工具注册/解析/自动续写/清洗）
│   ├── manifest.json            ← 酒馆扩展清单
│   ├── settings.html            ← 扩展设置面板
│   ├── style.css                ← 扩展样式（隐藏工具调用块等）
│   └── README.md
└── 桥服务端/computer-bridge/
    ├── bridge_server.py         ← 桥服务（唯一需要运行的文件，纯标准库）
    ├── bridge_config.json       ← 配置（Token/端口/读写白名单/命令白名单/视觉通道）
    ├── windows_ocr.ps1          ← Windows 内置离线 OCR（零依赖）
    └── README.md
```

## 兼容性

- 配套 SillyTavern 1.18.0（旧版本未验证，原理上通用）
- Windows 10/11；Python 3.10+
- 视觉通道：可选，不配置也能用（离线 OCR 兜底）

## 许可证

MIT
