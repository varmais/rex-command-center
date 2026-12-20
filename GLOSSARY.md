# Command Center

A Rex pane that lists your GitHub pull requests and keeps itself beside your work as you move between tabs.

## Rex

**Tab**:
A Rex window: one of the tabs of a session.
_Avoid_: window (except when naming the Rex API)

**Pane**:
A Rex block that shows a terminal.
_Avoid_: block (except when naming the Rex API), split

**Live list**:
The pane that runs the list now.

**Husk**:
A pane with the list's label that Rex brought back as a shell after a restart; it runs no list.
_Avoid_: dead list, stale pane

**Following**:
The list moving to the right edge of the tab you go to, at the width you gave it. Off by default; `F` turns it on and off, and the list remembers the choice, which wins over the config's `follow`.

**Bridge**:
The Rex script that the list keeps running: it passes Rex events to the list and Rex calls from it, and decides nothing.
_Avoid_: follower, follow script

**Rex port**:
Everything the list knows about Rex (placement, following, its own session, showing a tab, opening the list) behind one interface; reached through the bridge or no-Rex.
_Avoid_: Rex client, Rex API

**No-Rex**:
What answers for the Rex port when there is no bridge, in demo mode or outside Rex: no tabs, no following, no width.
_Avoid_: offline mode

## The list

**Scope**:
Whether the list shows all PRs or only those of the repositories of the tab you are in.

**View**:
What the list shows and how its keys act on it: its header, rows, details, hint, help and keys, and how it loads its data. The selection, scrolling, questions, messages, the help panel and following are the list's, whatever the view. There are two: the PR view and the issues view, and `i` switches between them.

**Issues view**:
The open issues of the repositories of the tab you are in, read-only, grouped by repository.
_Avoid_: issue list (for the view)

**Issue filter**:
The `/` search and the labels of `l` that narrow the issues view to the issues that match both. Each set of tab repositories has its own, kept while the list runs and not saved.
_Avoid_: query (that is the PR search of the config)

**Issues cache**:
The issues of each repository that the issues view loaded, with when they loaded, kept while the list runs. A tab shows its repositories' issues from it at once, and loads them again only when one is missing or older than `refresh_seconds`.
_Avoid_: issue store (the store is what the list saves between runs)

## Agents

**Agent pane**:
A pane whose program is an agent (Claude Code, Codex, Antigravity and others), known by its Program Status app or else by the name of its program.
_Avoid_: agent tab, agent session

**Agent message**:
The one line, a fact about a PR and its URL, that the list types into an idle agent pane that works on the PR, followed by Enter, when `notify_agents` is on.
_Avoid_: notification (that is the human's), prompt, nudge

**Pending message**:
An agent message that waits, for at most 30 minutes, for its agent to be idle and for you to leave its pane. Its PR's row has the 📨 mark. It is dropped when its pane closes, its agent exits or the 30 minutes pass.
_Avoid_: queued notification, held prompt
