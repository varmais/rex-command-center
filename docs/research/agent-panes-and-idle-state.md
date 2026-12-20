# Agent panes and their idle state in Rex (research for #29)

Rex 1.0.1, api revision 31, macOS. Checked on 2026-12-20.

## Finding agent panes

- `com.superlogical.terminal.process` (as a block method) returns `foreground` {pid, name, argv0, path, invoked_path, cwd}, `ancestors` and `child`. The foreground process is the agent, so ancestors and children need no matching.
- Claude Code: `name` is a version string (e.g. `2.1.353`); `argv0` (`~/.local/bin/claude`) is the reliable field.
- Antigravity: the CLI is `agy` (~/.local/bin/agy, v1.6.0). There is no `antigravity` binary. Its OSC 7501 `app` id is unverified; `antigravity-cli` is likely.
- Codex: not installed here.
- The list already detects agents: `agentOf()` matches the OSC 7501 `app` first, then argv0/invoked_path/name, against an `AGENTS` set and an `AGENT_APPS` map. `agy` and `antigravity-cli` are missing.

## Idle state

- `com.superlogical.terminal.program_status` lists OSC 7501 records. Claude Code reports natively (`app: claude-code`; states idle, done, working, blocked with kind question/permission). The main session is the root record (no `id`); subagents are child records.
- Antigravity reports natively, per its changelog: working, waiting for input, done, failed. `AGY_CLI_OSC7501=off` turns it off.
- Codex: no evidence that it reports status (openai/codex#20140 is about the status line only).
- Rex's `rex skill` hooks add only a SessionStart context hook, and report no status.
- Events: `terminal.program_status_changed`, `program_status_removed`, `process_changed` (Lua `rex.on`, scoped to the script's session).
- Idle rule: the root agent record is `idle` or `done` and `record.owner.pid` equals the foreground pid (`done` records can outlive the process). `working`, `blocked` and `error` mean busy. Never type into `blocked`, because an Enter would answer a prompt.

## Typing

- `block.event` with `{type: "paste", payload: {text}}` is wrapped in bracketed-paste markers when the program has turned that mode on. Then `{type: "key", payload: {key: "enter"}}` sends CR. Verified in a throwaway pane.
- `rex send` and `terminal.write` send raw bytes without paste markers.
- The documented one-shot terminal method `input` {parts: [paste, key]} is not in Rex 1.0.1 yet.

## The bridge (ADR 0001)

- `lib/bridge.lua` already passes through `rex.call` and `rex.block.call`, so sending needs no bridge change. Shelling out to `rex send` would break ADR 0001.
- An optional pass-through addition: forward `terminal.program_status_changed` and `process_changed`, the same way the existing `rex.on` lines forward their events.

## Risks

1. Idle does not mean the input box is empty: a half-typed draft would be sent along with the message.
2. A stale status could flip to `blocked`, so the status must be checked again right before sending.
3. Codex reports nothing, so a message held for it would wait forever.
4. Antigravity's app id and its record layout are unverified on a live pane.
5. The paste and the Enter are two calls until Rex has `input`.
6. Prompt injection: send only the fact and the URL.

Sources: https://www.superlogical.com/rex/docs/reference/lua.md, https://www.superlogical.com/rex/docs/reference/events.md, https://www.superlogical.com/rex/docs/build/program-status.md
