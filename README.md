# rex-command-center

> A [Rex](https://www.superlogical.com/rex) pane that lists the work you have in flight. For now, that is the pull requests that wait for your review, your open pull requests and the pull requests that merged in the last five minutes, with marks for CI, merge conflicts, reviews and open review threads. You can merge and approve from the list. `i` shows the open issues of the repo of the tab you are in instead.

![The Command Center pane lists thirteen pull requests from four repositories. Each pull request has marks for its checks, its review state, its merge conflicts and its open review threads. One pull request is merged.](docs/screenshot.png)

<sub>Demo mode: the repositories and the pull requests are made up.</sub>

This is the Rex version of
[`herdr-command-center`](https://github.com/panuhorsmalahti/herdr-command-center).
The list is a normal terminal pane. You can move it, resize it and zoom it
like each other pane. When you go to another tab, the list goes with you.
In the Rex API, a tab is a window and a pane is a block.

The list uses the same marks as
[`rex-github-tabs`](https://github.com/panuhorsmalahti/rex-github-tabs). So a
pull request looks the same in a tab name and in the list.

## Requirements

- Rex 1.0 or later. The list was verified with Rex 1.0.1 on macOS.
- Node.js 18 or later.
- `git`.
- The GitHub CLI, [`gh`](https://cli.github.com), logged in.
- `nc` with `-U` (Unix sockets), for `open`, following and the tabs of PRs.
  macOS has it. Without it, the list still lists, merges and approves PRs; see
  [Without nc](#without-nc).

You do not need npm packages or a build step.

## Install

1. Clone the repository:

   ```sh
   git clone https://github.com/panuhorsmalahti/rex-command-center ~/.local/share/rex-command-center
   ```

2. Add the lines of [`examples/init.lua`](examples/init.lua) to
   `~/.config/rex/init.lua`. If you cloned the repository to another folder,
   change the path in the first line.

3. Make the Rex server read the file again:

   ```sh
   rex config reload
   ```

The command palette now has the command **Command Center: Open**. To give it a
key, remove the `--` before the `rex.bind` line in your `init.lua`. Pick a key
that the Rex app does not use.

## Open it

Use **Command Center: Open** in the command palette. Or run this command in a
Rex terminal:

```sh
~/.local/share/rex-command-center/bin/command-center open
```

The list opens at the right edge of the tab you are in, at the width that you
gave it last. If the list is open already, the command goes to it and does not
open a second list. If `open` cannot open the list, it says why and exits
with status 1.

These keys work in the list:

| Key | Action |
| --- | --- |
| `↑` `↓`, `k` `j` | Move the selection. |
| Click a PR | Select the PR, and go to [its tab](#prs-and-their-tabs) if a tab works on it. |
| Double-click a PR | Open the PR in your browser. |
| Mouse wheel | Move the selection. |
| `PgUp` `PgDn`, `g` `G` | Move one page, to the top, or to the bottom. |
| `⏎`, `o` | Open the selected PR in your browser. |
| `r` | Refresh now. |
| `F` | [Follow you](#it-follows-you) from tab to tab, or stay in the tab the list is in now. |
| `m` | Merge the selected PR. The list asks for the method first. |
| `M` | [Merge as admin](#admin-merge), past the rules of the base branch, when GitHub lets you. The list asks first, in red. |
| `a` | Approve the selected PR. The list asks first. Only for PRs by other people. |
| `f` | Show only the PRs of the repo of the tab you are in, or all PRs again. |
| `i` | Show the [open issues](#issues) of the repo of the tab you are in, or the PRs again. |
| `/` | In the issues list: [search](#search-the-issues) the titles and numbers of the issues. |
| `l` | In the issues list: [filter by labels](#filter-by-labels). |
| `h`, `?` | Show the help: every key, mouse action and mark, and what the list does now (its searches, scope, merge method, refresh, following and config file). `↑` `↓` scroll it, and any other key closes it. |
| `q`, `Esc` | Close the list. Rex closes its pane. In the issues list, `Esc` first clears the search, if there is one. |

The list opens a PR with `rex open`. So the PR opens in the browser of the
computer with the Rex app, also when the Rex server is on another machine. If
`rex open` fails, the list uses `gh pr view --web`.

To print the list one time, without the pane, run this command:

```sh
~/.local/share/rex-command-center/bin/command-center once
```

## It follows you

The list stays in the tab where you opened it. Press `F` to make it follow
you, and `F` again to keep it in the tab it is in now. While it follows you,
the header says so:

```text
 Pull requests 3 · following
```

A Rex pane is in one tab, and no pane shows in all tabs. Floating panes also
belong to one tab. So to stay in view, the list follows you. When `F` turns
following on, the list moves to the tab you are in at once. When you go to
another tab of its session, the list moves to the right edge of that tab, at
the width that it had. Resize the list one time, and it keeps that width in
each tab. The program of the list does not stop during the move, so nothing
loads again.

The move comes some milliseconds after you switch tabs in the tab bar. So for
a short time, you can see the new tab without the list. When you click a PR in
the list, the list moves into the tab of the PR first, and then Rex shows that
tab. So you do not see that tab without the list. When the list does not
follow you, a click on a PR still shows its tab, and the list stays where it
is.

While the list follows you, and the last of your panes in a tab exits, the
list is alone in that tab. Rex closes a tab when its last pane closes, but
the list keeps the tab open. So the list takes you to the tab you were in
before. The list follows you, and Rex closes the empty tab. This is what Rex
does without the list.

The list follows you only in its own session. If you go to another session,
the list stays in its tab.

The list remembers your choice of `F` in
`~/.local/state/rex/command-center/follow.json`, next to `scope.json`, so a new
list starts the same way. Until you first press `F`, `follow` in the
[configuration](#configuration) decides: set `follow = true` to have the list
follow you from the start; a change of `follow` applies at the next refresh,
without a new list. Once you have pressed `F`, your choice wins over
`follow`. Without the bridge (see below), in demo mode or outside Rex, the
list cannot follow you, and `F` says so.

### Without nc

The list reaches Rex through a small Rex script, the bridge, that talks to
the list over a Unix socket with `nc -U`. If Rex cannot run `nc`, or its `nc`
has no `-U`, the header says `Rex features off` and why. The list then works
as it does outside Rex: it lists, merges and approves PRs, but it does not
follow you, go to the tab of a PR or select the PR of a tab, and `f` shows all
PRs. `open` cannot open the list at all: it says why and exits with status
1. Install an `nc` with `-U` (the OpenBSD netcat has it) and open the list
again.

## PRs and their tabs

When you click a PR, you go to the tab that works on it. That is a tab with a
pane whose checkout has the branch of the PR, in a clone of its repository.
With `rex-github-tabs`, this is the tab with the name of the PR. If no tab works
on the PR, the click only selects the PR. A click on the PR of the tab that you
are in also only selects it.

This also works in the other direction. When you go to a tab that works on a
PR, the list selects that PR and scrolls to it. When the list opens, it starts
on the PR of the tab you are in. A tab that works on no PR does not change the
selection.

These rules find the tab of a PR:

- A branch counts under its own name and under the name that it was pushed
  as. So the worktree branch `worktree/fix-login`, pushed as `fix/login`, finds
  the PR of `fix/login`.
- During a rebase, HEAD is detached. The branch of the rebase counts.
- Claude Code can move a session into a worktree, but its process stays in
  the folder where it started. The list reads the real folder from the
  transcript of the session, in `~/.claude`, or in `CLAUDE_CONFIG_DIR` if you
  set it.
- A tab in the session of the list wins over a tab in another session. In one
  session, a tab where an agent has the branch wins over a tab with only a
  shell.
- When one tab has the branches of more than one PR, the PR of the focused
  pane wins. Then the PR of an agent wins.

A click goes to a tab in another session only through the Rex app that shows
the list. If no Rex app shows the list, a click does not change other sessions.

## Agent messages

Your agents (Claude Code, Codex, Antigravity and others) work on PR branches
in Rex tabs. With `notify_agents = true` in the configuration, the list tells
them what happened to their PRs, so that an agent does not keep working on a
branch that merged. It is off by default: nothing is typed into a pane unless
you turn it on.

When one of your PRs (the `query` section, not the PRs that wait for your
review) merges, or gets merge conflicts with its base, the list types one line
into each agent pane that works on the PR, and presses Enter:

```text
[command-center] PR acme/web#42 was merged. https://github.com/acme/web/pull/42
[command-center] PR acme/web#42 has merge conflicts with main. https://github.com/acme/web/pull/42
```

A PR has merge conflicts when it has the 🔀 mark in the list. While GitHub
still calculates whether a PR can merge, the list keeps what it knew.

The line holds only the fact and the URL of the PR, no title and no
instruction. Your agent and your own instructions decide what to do with it.
The message line of the list says what it sent, for example `Told 2 agents:
acme/web#42 merged`.

These rules decide which panes are told:

- **Agents only.** A pane is an agent pane when the list marks it as one for
  the tabs of PRs: by its Program Status (OSC 7501) app, or else by the name
  of its program. Shells, editors and test runners are never typed into.
- **On the PR.** The pane's checkout works on the PR, by the same rules that
  find the tab of a PR (see [PRs and their tabs](#prs-and-their-tabs)). Every
  agent pane on the PR is told.
- **In the list's own session.** Agents in other Rex sessions are not told.
- **Idle.** The agent reports over OSC 7501 that it is idle or done, and the
  report is from the program that runs in the pane now. An agent that works,
  waits on a question or a permission, or reports an error is not told: an
  Enter would answer its question. Claude Code and Antigravity report their
  state. Codex reports nothing by itself, so it is never idle.
- **Not the pane you are in.** The focused pane of the tab you are in is not
  told, so a prompt you are writing is not sent.
- **Once.** Each merge is told once. A conflict is told once, and again only
  after a refresh found the PR without conflicts and a later one found new
  ones. The first refresh after the list starts only records where your PRs
  are, so a restart repeats nothing, and a conflict that a PR already had is
  not told.

A message for an agent that is not idle, or whose pane you are in, waits:
the PR's row has the 📨 mark while it does. The list tries again at each
refresh, when you go to another tab, and as soon as Rex says that the
agent's status or program changed. It looks at the agent again right before
it types, so a message never goes into an agent that just started to wait on
a question. An agent gets one message at a time: after the Enter it works,
and the next message waits until it is idle again.

A waiting message is dropped, with a line on the message line, when:

- its pane closes,
- its agent exits: another program is in front of the pane, or the program
  there is no agent,
- 30 minutes pass after the event. A message that arrives later says
  something stale, and an agent that reports no status would wait forever.

Waiting messages are kept only while the list runs. Turning `notify_agents`
off drops them.

Merges are told also with `merged_minutes = 0`. Then the list still searches
for the PRs that merged in the last two refreshes (`2 × refresh_seconds`), to
tell their agents, but does not show them. With `notify_agents` off,
`merged_minutes = 0` does no merged search, as before.

## This repo or all

`f` switches the list between all PRs and the PRs of the repo of the tab you
are in. The header then names the repo:

```text
 Pull requests 3 · acme/api-server
```

The repo comes from the git checkouts of the panes in the tab, with all their
remotes. So a clone of a fork shows the PRs of the fork and of its upstream,
and a tab with two checkouts shows the PRs of both. A PR also counts when its
branch is in the fork of the tab. When you go to another tab, the list looks
again. A tab with no checkout shows all PRs, and the header says so.

The list remembers the choice in
`~/.local/state/rex/command-center/scope.json` (under `XDG_STATE_HOME` if you
set it), so a new list starts the same way.

## Issues

`i` switches the list between your PRs and the open issues of the repo of
the tab you are in. `i` again goes back to the PRs, where you left them. The
hint says where `i` goes: `i issues` in the PR list and `i PRs` in the
issues list, and a short message confirms the switch.

```text
 Issues 24 +8 more · acme/api-server                        updated 12:03

 acme/api-server 24
  #512 Login fails on Safari when cookies are blocked      bug, ui  35m
  #509 Document the rate limits of the export API             docs   5h
```

Each row is the issue's number, title, labels and age. The age is the time
since the issue was opened, and the newest issues come first. When the pane
is narrow, the labels go first, so that the title has room.

Labels show in their GitHub colours, as on GitHub: on the label's colour, in
black or white text, whichever reads better on it. That needs a terminal with
truecolor, as Rex's is. A label with no colour, and every label when the list
has no colour (`once`, or output that is not a terminal), is dim text. The
detail line and the [label picker](#filter-by-labels) show labels the same
way.

The repo comes from the git checkouts of the panes in the tab, as for
[`f`](#this-repo-or-all). A tab with several repos, such as a clone of a fork
with the fork and its upstream as remotes, lists the issues of each repo
that has issues turned on, under a heading for each. So a fork with issues
off shows only the issues of its upstream. When you go to another tab, the
list looks up its repos and shows their issues, without a key. Until the
lookup ends, it says `Finding the repo of this tab…`: it never shows the
issues of the tab you left. A tab with no repo shows
`No repo in this tab · i back to PRs`, and the list stays on issues until you
press `i`.

The line above the key hints tells you more about the selected issue: its
number, author, assignees, comment count and all its labels. When it does not
fit, it wraps onto a second line, and the list is one line shorter:

```text
 #512 · @maija · assigned @teemu · 4 comments · bug, ui
```

Nobody assigned and no comments are left out.

The list loads the newest 100 open issues of each repo. When a repo has
more, the header says how many more, for example `Issues 100 +8 more`.

The issues list is read-only. `⏎`, `o` and a double-click open the selected
issue in your browser, with `rex open`, or with `gh issue view --web` when
`rex open` fails. A click selects an issue and does not go to a tab. `r`
refreshes, and the moves, the wheel and `h` work as in the PR list. `m`,
`M`, `a` and `f` do nothing here, and the hint does not show them.

The list keeps the issues of each repo that it loaded while it runs. So when
you come back to a tab, or press `i`, the issues show at once. If they loaded
less than `refresh_seconds` ago, that is all: GitHub gets no call. If they
are older, they show while the list loads them again, and the new ones
replace them. The header's `updated` time is when the issues on screen were
loaded. The PRs work the same way: `i` back to the PR list searches again
only when the PRs are older than `refresh_seconds`.

The refresh timer refreshes only the list you see, and `r` always loads it,
however new it is. The list remembers which one you saw last in
`~/.local/state/rex/command-center/view.json`, next to `scope.json`, so a new
list opens in it.

### Search the issues

`/` opens a search field on the bottom line, and the list shows only the
issues that match as you type. An issue matches when its title has the text
in it, in any case, or when its number starts with the text, with or without
`#`: `#512` and `512` both find issue 512. While the field is open, every key
types into it, also `q`, `j` and `i`. Backspace deletes.

`⏎` keeps the search and goes back to moving through the list. `Esc` clears
the search, in the field or in the list. `/` again edits the search you
have. The header shows the search in quotes:

```text
 Issues 3 · acme/api-server · "login"                          updated 12:03
```

The search covers only the issues that the list loaded, the newest 100 of
each repo; the header's `+N more` says when a repo has more. The selection
stays on its issue while the issue still matches, and otherwise goes to the
first match. When no issue matches, the list says so. Each tab's repos keep
their own search while the list runs, so a tab you come back to shows the
search you left it with. The search is not saved.

### Filter by labels

`l` opens a picker over the list, the way the help opens, with the labels of
the tab's repos and how many of the loaded issues have each:

```text
 LABELS
  [x] bug   3
  [ ] docs  1
  [x] ui    2
```

`↑` `↓` or `k` `j` move, space turns a label on or off, `⏎` applies, and
`Esc` closes the picker and leaves the filter as it was. While it is open,
every key goes to it. With several labels on, an issue must have all of
them, as GitHub's `label:bug label:ui` does. The header shows the labels,
before the search when there is one:

```text
 Issues 2 · acme/api-server · bug, ui · "login"                updated 12:03
```

When no issue has the labels, the list says so, and `l` changes them. Each
tab's repos keep their own labels while the list runs, as they keep their
search, and the labels are not saved. When the issues load, the filter drops
a label that the repos no longer have.

## Merge and approve

`m` merges the selected PR and `a` approves it, through `gh`, as you. Each
asks first, in the line at the bottom of the list. `m` asks for the merge
method, and offers only the methods that the repository allows:

```text
 Merge #479 of acme/api-server: s squash · c merge commit · r rebase · any other key cancels
```

`s` runs `gh pr merge --squash`, `c` runs `--merge` and `r` runs `--rebase`.
`merge_method` sets the method that the question shows first. A merge commit
is `c`, not `m`, so `m` pressed twice cancels and does not merge.

### Admin merge

`M` (shift-m) merges the selected PR past the rules of its base branch, with
`gh pr merge --admin`. Use it for a PR that GitHub blocks, for example for a
missing review, when you are allowed to bypass that rule. First the list asks
GitHub which rulesets apply to the base branch, and whether you can bypass
each of them. Then it asks for the method, in red, and names the rulesets
that the merge goes past:

```text
 ADMIN MERGE #479 of acme/api-server: s squash · r rebase · any other key cancels · goes past pr-gate on main
```

The keys come first. So when the pane is narrow, the end of the question is
what gets cut, not the keys.

The list counts only the rulesets that can stop a merge. A ruleset that only
stops deletion, force pushes or creation does not count. You can bypass a
ruleset when GitHub says `always`, `pull_requests_only` or `exempt` for you.
If any ruleset that stops the merge says `never`, `M` names it and does not
ask. When no ruleset stops the merge, classic branch protection decides
(`viewerCanMergeAsAdmin`).

GitHub's `viewerCanMergeAsAdmin` covers only classic branch protection. For
a PR that only rulesets block, it says `false`, also when you are on their
bypass list. So the list asks about the rulesets itself. It asks only when
you press `M`, one time for each repository and base branch while the list
runs, so a refresh is still one GitHub call.

`M` does not ask about a PR that is ready to merge: `m` merges it. A draft or
a PR with merge conflicts is refused as with `m`.

`a` asks for `y`. Any other key, `Esc` too, cancels and leaves the list open.
The list does not ask when it already knows the answer: a draft, a PR with
merge conflicts, and your own PR for `a`. GitHub decides the rest. If a
required review or check is missing, `gh` fails and the bottom line shows
why. After a merge or an approval, the list refreshes.

A question or a message that does not fit on the bottom line wraps onto up to
three lines, and the list is shorter while it shows. The hint is always one
line.

## The selected PR

The line above the key hints tells you more about the selected PR. When it
does not fit, it wraps onto a second line:

```text
 fix/login → main · +120 −30 · 4 files · @maija · review required · behind main · 2 unresolved threads · bug, ui
```

That is its branch and base, the size of the change, the author, the review
decision, what GitHub says about the merge (`ready to merge`, `behind main`,
`blocked`, `merge conflicts`), the review threads that nobody resolved, and
its labels.

## The marks

The marks are the same as the marks of `rex-github-tabs`, and ✋ is new. Each kind of mark
has its own column, so the marks align down the list. The list does not show a
column that no PR uses.

| Mark | Meaning |
| --- | --- |
| 📝 | The PR is approved. |
| ✋ | A reviewer requested changes. |
| ✅ | All checks passed. |
| ❌ | A check failed, also when other checks still run. |
| 🟡 | Checks still run. |
| 🔀 | The PR has merge conflicts. This mark replaces the CI mark. |
| 💬 | The PR has review threads that nobody resolved. |
| 🟣 | The PR merged in the last five minutes, or in the time that `merged_minutes` sets. |
| 📨 | A message for an agent that works on the PR waits for the agent to be idle. See [Agent messages](#agent-messages). |

Draft PRs are dim. Set `show_drafts = false` to remove them. The column on the
right shows when each PR changed last.

A merged PR stays in the list for five minutes after it merged, and then
leaves it. The list removes it on time, also between two refreshes. Set
`merged_minutes` to keep merged PRs longer, or `merged_minutes = 0` to list
only open PRs. An old config with `merged_hours` still works when it has no
`merged_minutes`.

The PRs that wait for your review come first, under **Review requested**,
with the author of each PR beside its age. Your PRs follow, under **Your
pull requests**. Without review requests, the list has no section headings.
Set `review_query = ""` to turn the section off.

In each section, the list puts the PRs in groups by repository. The repository with the most
recently updated PR is first. In each group, the newest PR is first.

## Configuration

The configuration file is optional. Each key has a default. Copy
[`examples/config.toml`](examples/config.toml) to start:

```sh
cp ~/.local/share/rex-command-center/examples/config.toml ~/.config/rex/command-center.toml
```

| Key | Default | Description |
| --- | --- | --- |
| `query` | `"is:pr is:open author:@me archived:false"` | The GitHub search that picks the PRs. |
| `exclude_repos` | `[]` | The repositories (`"owner/name"`) whose PRs the list never shows. |
| `show_drafts` | `true` | Show draft PRs (dim). `false` removes them. |
| `merged_minutes` | `5` | Also show the PRs that merged in the last this many minutes (🟣). `0` shows only open PRs. |
| `refresh_seconds` | `120` | How often the list refreshes by itself. The minimum is 30. |
| `follow` | `false` | `true` moves the list to the tab you go to; `false` keeps it in its tab. Only until you first press `F`: then your choice wins. |
| `review_query` | `"is:pr is:open review-requested:@me archived:false"` | The search for the PRs that wait for your review. `""` turns the section off. |
| `merge_method` | `"squash"` | The merge method that `m` offers first: `"squash"`, `"merge"` or `"rebase"`. |
| `notify_agents` | `false` | Type a line into the idle agents that work on your PR when it merges or gets merge conflicts. See [Agent messages](#agent-messages). |

`query` takes anything that the GitHub search box takes:

```toml
query = "is:pr is:open author:@me org:acme"             # one organization
query = "is:pr is:open review-requested:@me"            # PRs that wait for your review
query = "is:pr author:@me merged:>=2026-10-01"          # PRs merged since October, marked 🟣
```

The merged PRs come from the same `query`. The list replaces `is:open` with
"merged in the last `merged_minutes`". For example, with `review-requested:@me`,
the merged PRs are the PRs that you had to review and that merged since then.

To hide some repositories without a change to the query, put them in
`exclude_repos`:

```toml
exclude_repos = [
  "acme/website",
  "acme/marketing-site",
]
```

The list adds these repositories to the search as `-repo:` qualifiers. So the
PRs of these repositories do not use up any of the 50 results. GitHub ignores
a name that matches no repository.

The list reads the configuration file again at each refresh. So a change
shows without a new list. The file is `rex/command-center.toml` in
`XDG_CONFIG_HOME` if you set it. To use another file, set
`COMMAND_CENTER_CONFIG` to its path.

## How it works

- **One GitHub call for each refresh.** One GraphQL request through
  `gh api graphql` does three searches: the PRs that wait for your review,
  your open PRs, and the PRs that merged recently. It gets all PRs with
  their checks, review decision, mergeability, size, labels and review
  threads. The list shows the first 50 PRs of each search. When a search
  finds more, the header says how many more, for example
  `Pull requests 50 +23 more`. For each PR, it counts up to 100 checks and
  100 review threads.
- **One GitHub call for the issues.** The issues list asks for the open
  issues of every repo of the tab in one GraphQL request, with whether each
  repo has issues turned on, its labels, and its newest 100 open issues. A
  repo that GitHub cannot find, such as a remote that is not on GitHub, is
  left out.
- **A cache of the issues of each repo.** The list keeps the issues of each
  repo it loaded, with the time it loaded them, while it runs. A tab shows
  its repos' issues from it, and loads them again only when one of them is
  missing or older than `refresh_seconds`. One load runs at a time: a tab
  you go to while one runs loads after it, and when you walk through tabs
  fast, only the last one loads.
- **Offline or logged out.** The list keeps the last PRs and issues that it
  got, and shows the error in its header. An error loading issues shows only
  on the tabs whose issues failed to load.
- **The snapshot.** To find the tab of a PR, the list reads each session,
  tab and pane through the bridge, with the folder, the program, the title
  and the width of each terminal. The agent of a pane comes from its Program
  Status record (Claude Code, Codex and Gemini CLI write one), or else from
  the name of the program in front. It asks for all panes at once, and Rex
  answers each call in some milliseconds.
- **The bridge.** While the list runs, it also runs
  [`lib/bridge.lua`](lib/bridge.lua) with `rex do`. This script stays
  connected to the Rex server. It talks to the list over a Unix socket in the
  temp folder, one for each list, which the list removes when it exits. A Rex
  script cannot read its input without stopping its events, so the script
  runs `nc -U` and talks through it. The bridge sends the events of the
  session of the list (`active_window_changed`, `session_view_changed`) and
  runs the Rex calls that the list asks for. It decides nothing: the rules are
  in the list, where the tests reach them. A call takes some milliseconds. A
  call fails at once while the bridge is down, and after 3 seconds without an
  answer. If the bridge stops (when the Rex server restarts, for example), the
  list starts it again after 5 seconds.
- **The move.** On a tab switch, the list moves itself with
  `session.move_block`, beside the top pane at the right edge of the new tab,
  and selects the PR of the new tab. If the list had the focus, the focus goes
  back to the pane that you used last in that tab. On a change of the layout,
  the list looks, 0.2 seconds after the last change, for a list that is alone
  in a tab you are in. After it takes you out of such a tab, it waits a second
  before it does that again.
- **The width.** The list saves its width in columns in
  `~/.local/state/rex/command-center/width.json` (under `XDG_STATE_HOME` if
  you set it). It saves the width only when it shares its tab, the tab is not
  zoomed, and a Rex app shows it. A terminal that no app shows has 80
  columns, and that is not your width.
- **Its own pane.** Rex sets `REX_BLOCK` in each terminal, and a block keeps
  its ID when it moves to another tab. So the list always knows its pane. The
  pane has the label `Command Center`.
- **`open`.** `open` starts a bridge of its own, the same way the list does,
  and stops it before it exits. It opens the list beside the pane where you
  asked for it: the pane of the palette action (`block=ID`), the terminal
  where you ran the command, or else the focused pane of the active tab. It
  places the list as following does, so the list does not jump at the first
  tab switch. It finds a list that runs by its label and by the script that
  its node runs, which Rex gives for each terminal. A pane with the label
  that runs anything else is a husk (see below).
- **The environment.** The list reads its environment once, when it starts.
  A pane that `open` starts gets the environment of the Rex server, not of
  your shell. So `open` gives the new pane the rex command, demo mode, the
  configuration file, the state folder and the Claude Code folder as your
  shell has them. Then `once`, `open` and the list use the same files, also
  when you set `XDG_CONFIG_HOME`, `XDG_STATE_HOME` or `CLAUDE_CONFIG_DIR` only
  in your shell.
- **After a restart.** If Rex brings back the pane of the list as a shell with
  the label `Command Center`, `open` starts a new list and closes that shell.
- **Short PATH.** The Rex server runs an action with a short `PATH`, such as
  `/usr/bin:/bin`. [`bin/command-center`](bin/command-center) finds `rex` and
  `node` in their usual folders. It uses the first node of version 18 or
  later: from `PATH`, the newest of nvm, then the usual install folders. Set
  `REX_BIN` or `NODE_BIN` to use another file.
- **Intel tools on Apple Silicon.** Without Rosetta, an Intel build of `gh` or
  `git` cannot start. The list then tries the same tool from
  `/opt/homebrew/bin`.
- **Demo mode.** With `COMMAND_CENTER_DEMO=1`, the list shows made-up PRs and
  issues in made-up repositories. Use it for screenshots that must not show your own
  repositories:

  ```sh
  ~/.local/share/rex-command-center/bin/command-center demo
  ```

## Differences from herdr-command-center

- herdr has Spaces. Rex has tabs in sessions. So a click goes to a tab, and
  with `F` the list follows you from tab to tab in its session.
- herdr plugins have hooks for focus events. Rex has Lua scripts that get
  events. So the list runs its own script while it runs. You do not need a
  hook or a lock file.
- A herdr pane gets a new ID when it moves. A Rex block keeps its ID. So the
  list does not save a record of its pane.
- The herdr version nudges the split after each move, because herdr does not
  resize the pane that a new split divides. The Rex version does not do this.
- The list opens a PR with `rex open`. Then the PR opens on the computer of
  the Rex app, also with a remote Rex server.

## Limits

- The list follows you only in its own session.
- A click finds a tab in another session only when a Rex app shows the
  session of the list.
- The behavior after a restart of the Rex server is not tested. If the pane
  of the list comes back as a shell, use `open` again.
- A pane on another host has a folder that is not on this machine. The list
  does not look at the checkouts of these panes.

## Tests

```sh
node --test
```

The tests do not need Rex or GitHub.

## License

[MIT](LICENSE)
