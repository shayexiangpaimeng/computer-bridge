# Computer Bridge Extension (6.0)

SillyTavern front-end for the local computer-bridge server (`http://127.0.0.1:8765`).

## Features
- `[[tool:...]]` / `⌘tool:...` tool block parsing
- Silent context injection for tool results and check prompts
- Auto-continue after tool calls (up to configured steps)
- Honest read/write/search claim checks
- Write-up block auto append to MEMORY.md
- Approval requests remain visible as chat messages

## Tools
- web_search, open_url, read_file, list_dir, locate_file, write_file, run_command, open_app, codex, approval, event, memory_read, memory_append, worldbook_list, worldbook_read, worldbook_update, worldbook_add, worldbook_delete

## Settings
- Bridge URL, token, auto-approve, auto-continue, continue steps

## Diagnostics
- Run `/cbdiagnose` to check bridge health and native tool registration status.
- Extension retries egisterFunctionTool up to 5 times if ToolManager is not ready yet.

## Backend
- server: `C:/Users/<YourName>/Documents/my-project/computer-bridge/bridge_server.py`
- start: `work/start_all.ps1`

## 6.0 Native Tool Integration
- Registers bridge tools with SillyTavern's ToolManager (`registerFunctionTool`).
- Enables Chat Completion function calling (`function_calling=true`) for DeepSeek.
- Native `.mes.toolCall` messages are hidden with CSS, so tool calls never appear in the chat.
- Legacy `[[tool:...]]` / `[[tool:...]]` blocks are still parsed and cleaned as a fallback.
