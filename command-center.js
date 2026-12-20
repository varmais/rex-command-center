#!/usr/bin/env node
//
// Command Center for Rex: a pane that lists the work you have in flight. For
// now, that is your open pull requests and the pull requests that merged in
// the last five minutes, each marked the way rex-github-tabs marks a tab: 📝 approved, ✅ ❌ 🟡 for its checks, 🔀 for merge conflicts,
// 💬 for review threads that nobody resolved, 🟣 when merged. Also ✋ when a
// reviewer requested changes. The PRs that wait for your review come first,
// in a section of their own. `i` shows the open issues of the repositories
// of the tab you are in instead.
//
// This is the Rex version of herdr-command-center. herdr has Spaces. Rex has
// tabs, so the list goes to the tab that works on a PR, and with `F` it
// follows you from tab to tab. In the Rex API, a tab is a window and a pane
// is a block.
//
//   node command-center.js           run the list (in a Rex pane)
//   node command-center.js --open    open the list, or focus it if it is open
//   node command-center.js --once    print the list one time and exit
//
// With COMMAND_CENTER_DEMO=1 it lists made-up PRs and issues, for screenshots
// that must not show private repositories.
//
// Requires: Rex 1.0 or later, node 18 or later, and the GitHub CLI (`gh`),
// logged in. No npm dependencies, no build step.

"use strict";

const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs");
const { readFileSync, writeFileSync, mkdirSync } = fs;
const net = require("node:net");
const { homedir, tmpdir } = require("node:os");
const { join } = require("node:path");

const TERMINAL_FLAVOR = "com.superlogical.terminal.shell";
// The label of the block of the list. `--open` finds the list by it.
const TITLE = "Command Center";

// ---------------------------------------------------------------------------
// Settings
//
// Everything that the list takes from its environment, decided in one place
// from an environment object and the arguments.
// ---------------------------------------------------------------------------

function settingsOf(env, args = [], { tty = false } = {}) {
  const home = env.HOME || homedir();
  // The pane that this list runs in. Rex sets REX_BLOCK in each terminal, and
  // a pane keeps its ID when it moves to another tab.
  const ownPane = env.REX_BLOCK || "";
  const block = args.find((a) => a.startsWith("block="));
  const rex = env.REX_BIN || "rex";
  const demo = env.COMMAND_CENTER_DEMO === "1";
  const configPath = env.COMMAND_CENTER_CONFIG || join(env.XDG_CONFIG_HOME || join(home, ".config"), "rex", "command-center.toml");
  const stateHome = env.XDG_STATE_HOME || join(home, ".local", "state");
  const claudeDir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  return {
    mode: args.includes("--open") ? "open" : args.includes("--once") ? "once" : "run",
    rex,
    ownPane,
    // The pane where you asked for the list: from an init.lua action
    // (block=ID), or the terminal where you ran the command.
    openBeside: block?.slice("block=".length) || ownPane,
    demo,
    home,
    configPath,
    stateDir: join(stateHome, "rex", "command-center"),
    claudeDir,
    color: !!tty,
    // The width of `--once` when its output is not a terminal. 0 when not set.
    columns: Number(env.COLUMNS) || 0,
    // The environment of a pane that `--open` starts the list in. The pane
    // gets the environment of the Rex server, not of this command, so it gets
    // each setting as this command resolved it. Then the list reads the same
    // config, remembers in the same folder and finds the same Claude Code
    // sessions, whatever the server has.
    paneEnv: {
      REX_BIN: rex,
      COMMAND_CENTER_DEMO: demo ? "1" : "0",
      COMMAND_CENTER_CONFIG: configPath,
      XDG_STATE_HOME: stateHome,
      CLAUDE_CONFIG_DIR: claudeDir,
    },
  };
}

// The settings of this process, and what follows from them: the styles, the
// GitHub port, the store and the Rex port. useSettings() sets them once,
// before anything runs.
let settings;
let github;
let store;
let rex;

function useSettings(s) {
  settings = s;
  ({ bold, dim, red, yellow, inverse, label } = stylesOf(s));
  github = s.demo ? githubDemo() : githubCli();
  store = storeIn(s.stateDir);
  rex = rexFor(s, { store, follow: () => following(ui), onTab: (id) => onTab(id), onPane: (pane) => onPaneChanged(pane), onChange: () => draw() });
}

// Put other ports in place of those of the settings: { github, rex }, each
// optional. The tests give fakes that count or hold the calls.
function usePorts(ports) {
  ({ github = github, rex = rex } = ports);
}

// ---------------------------------------------------------------------------
// Store
//
// What the list remembers between runs: the scope, the view, whether it
// follows you, and the width.
// Each value is a JSON file of its own in the state folder, as
// { name: value }.
// ---------------------------------------------------------------------------

function storeIn(dir) {
  const file = (name) => join(dir, `${name}.json`);
  return {
    // The value, or `fallback` when the file is missing or bad.
    recall(name, fallback) {
      try {
        return parseJson(readFileSync(file(name), "utf8"))?.[name] ?? fallback;
      } catch {
        return fallback;
      }
    },
    remember(name, value) {
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(file(name), JSON.stringify({ [name]: value }));
      } catch {
        // Not remembered: the next list starts with the default.
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Config
//
// A small TOML subset: flat `key = value` pairs, where a value is a quoted
// string, a bare number, a bool, or an array of strings, which can continue
// on more lines.
// ---------------------------------------------------------------------------

const DEFAULTS = {
  // The GitHub search that picks the PRs. Anything the search box takes
  // works: add `org:acme`, or replace `is:open` with `merged:>=2026-10-01`.
  // Newest-updated first, unless the query has its own `sort:`.
  query: "is:pr is:open author:@me archived:false",
  // The search for the PRs that wait for your review. They show in a section
  // of their own, above your PRs. "" turns the section off.
  review_query: "is:pr is:open review-requested:@me archived:false",
  // The merge method that `m` offers first: "squash", "merge" or "rebase".
  merge_method: "squash",
  // Repositories ("owner/name") whose PRs are never listed.
  exclude_repos: [],
  // List draft PRs (dimmed). false leaves them out.
  show_drafts: true,
  // Also list the PRs that `query` finds that merged in the last this many
  // minutes, marked 🟣. 0 lists only open PRs.
  merged_minutes: 5,
  // How often the list refreshes by itself. `r` refreshes on demand.
  refresh_seconds: 120,
  // Move the list to the tab you go to, so it is always in view. false
  // leaves it where you opened it. Only the start value: once you press `F`,
  // the list remembers your choice, and that wins.
  follow: false,
  // Tell the agents that work on your PRs when a PR merges or gets merge
  // conflicts: the list types a line into their panes. See "Agent
  // messages" in the README.
  notify_agents: false,
};

// Remove a trailing `# comment`, but not a `#` in a quoted value.
function stripComment(line) {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseToml(text) {
  const out = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = stripComment(lines[i]).trim();
    if (!line || line.startsWith("[")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (!key) continue;
    if (val.startsWith("[")) {
      // A list of repos reads best one per line: collect lines up to the `]`.
      while (!val.includes("]") && i + 1 < lines.length) val += ` ${stripComment(lines[++i]).trim()}`;
      out[key] = [...val.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2]);
    } else if (/^"(.*)"$|^'(.*)'$/.test(val)) {
      out[key] = val.slice(1, -1);
    } else if (val === "true" || val === "false") {
      out[key] = val === "true";
    } else if (/^-?\d+$/.test(val)) {
      out[key] = Number(val);
    } else {
      out[key] = val;
    }
  }
  return out;
}

function makeConfig(user) {
  const cfg = { ...DEFAULTS, ...user };
  if (typeof cfg.query !== "string" || !cfg.query.trim()) cfg.query = DEFAULTS.query;
  // "" is a real value: it turns the review section off.
  cfg.review_query = typeof cfg.review_query === "string" ? cfg.review_query.trim() : DEFAULTS.review_query;
  if (!MERGE_METHODS.includes(cfg.merge_method)) cfg.merge_method = DEFAULTS.merge_method;
  if (!Array.isArray(cfg.exclude_repos)) cfg.exclude_repos = [];
  cfg.show_drafts = cfg.show_drafts !== false;
  // 0 turns merged PRs off. So 0 must not change to the default, as a value
  // that is not a number does. An old config with merged_hours and no
  // merged_minutes still works.
  const legacy = user?.merged_minutes === undefined && user?.merged_hours !== undefined;
  const minutes = legacy ? Number(user.merged_hours) * 60 : Number(cfg.merged_minutes);
  cfg.merged_minutes = minutes >= 0 ? minutes : DEFAULTS.merged_minutes;
  delete cfg.merged_hours;
  cfg.refresh_seconds = Math.max(30, Number(cfg.refresh_seconds) || DEFAULTS.refresh_seconds);
  cfg.follow = cfg.follow === true;
  // Only a real true turns it on: it types into your agents.
  cfg.notify_agents = cfg.notify_agents === true;
  return cfg;
}

// Read again on each refresh, so that an edit shows without a new list.
function loadConfig() {
  let user = {};
  try {
    user = parseToml(readFileSync(settings.configPath, "utf8"));
  } catch {
    // No config file is the normal case. Every key has a default.
  }
  return makeConfig(user);
}

// ---------------------------------------------------------------------------
// Pull requests
//
// One GraphQL request does two searches: the open PRs, and the PRs that
// merged recently. It gets every PR with its checks, review decision,
// mergeability and review threads. So a refresh is one `gh` call, for any
// number of PRs.
// ---------------------------------------------------------------------------

// The merge methods that `merge_method` takes, as `gh pr merge` names them.
const MERGE_METHODS = ["squash", "merge", "rebase"];
// The field of a repository that says whether it allows each method.
const ALLOWED_FIELDS = { squash: "squashMergeAllowed", merge: "mergeCommitAllowed", rebase: "rebaseMergeAllowed" };

// `viewer` says which PRs are by other people: their rows show the author,
// and only their PRs can be approved. `issueCount` is the size of each search,
// not the number of PRs that came back, so the header can say what the 50 left
// out.
const SEARCH_QUERY = `query($q: String!, $merged: String!, $withMerged: Boolean!, $review: String!, $withReview: Boolean!) {
  viewer { login }
  open: search(query: $q, type: ISSUE, first: 50) { issueCount nodes { ...pr } }
  merged: search(query: $merged, type: ISSUE, first: 50) @include(if: $withMerged) { issueCount nodes { ...pr } }
  review: search(query: $review, type: ISSUE, first: 50) @include(if: $withReview) { issueCount nodes { ...pr } }
}
fragment pr on PullRequest {
  number title url state isDraft mergeable mergeStateStatus reviewDecision updatedAt mergedAt viewerCanMergeAsAdmin
  additions deletions changedFiles
  author { login }
  labels(first: 10) { nodes { name } }
  repository { nameWithOwner squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed }
  baseRefName headRefName headRepository { nameWithOwner }
  commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
    ... on CheckRun { status conclusion }
    ... on StatusContext { state }
  } } } } } }
  reviewThreads(first: 100) { totalCount nodes { isResolved } }
}`;

// The same marks as rex-github-tabs, so a PR reads the same in a tab name and
// in this list.
const CI_MARKS = { pass: "✅", fail: "❌", pending: "🟡" };
// Shown instead of the CI mark when the PR has merge conflicts: you cannot
// merge it until you fix them, whatever its checks say.
const CONFLICT_MARK = "🔀";
// From reviewDecision. "Review required" has no mark: it is the normal state
// of a PR that waits, and a mark on each of them would hide the two that say
// something.
const REVIEW_MARKS = { APPROVED: "📝", CHANGES_REQUESTED: "✋" };
// The PR has review threads that nobody resolved.
const COMMENTS_MARK = "💬";
// The only mark of a merged PR: its checks, conflicts and reviews do not
// matter any more.
const MERGED_MARK = "🟣";
// A message for an agent that works on the PR waits for the agent to be
// idle: see agentNotifier.
const PENDING_MARK = "📨";

function prMarks(pr) {
  if (pr.state === "MERGED") return { review: "", ci: MERGED_MARK, comments: "" };
  return {
    review: REVIEW_MARKS[pr.review] || "",
    ci: hasConflicts(pr) ? CONFLICT_MARK : CI_MARKS[pr.ci] || "",
    comments: pr.comments > 0 ? COMMENTS_MARK : "",
  };
}

// The marks of a PR's row: prMarks, and the pending mark, which a merged PR
// can have too.
function rowMarks(pr, pending = () => false) {
  return { ...prMarks(pr), pending: pending(pr.url) ? PENDING_MARK : "" };
}

// Conclusions and commit-status states that mean that a check did not pass.
const CI_FAILED = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);

// One verdict for all the checks of a PR, as the GitHub badge does. One
// failure is a failure, because more time does not make it pass. A check in
// progress makes it "pending". Otherwise it passes. "" means no checks.
function ciState(checks) {
  if (!Array.isArray(checks) || !checks.length) return "";
  let pending = false;
  for (const c of checks) {
    // A CheckRun (Actions) has status and conclusion. A StatusContext has
    // only state.
    const verdict = c.conclusion || c.state || "";
    if (CI_FAILED.has(verdict)) return "fail";
    if ((c.status && c.status !== "COMPLETED") || verdict === "PENDING" || verdict === "EXPECTED") pending = true;
  }
  return pending ? "pending" : "pass";
}

// `section` is the search that found the PR: "review" for the PRs that wait
// for your review, "mine" for the PRs of `query`.
function toPr(node, section = "mine") {
  const checks = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes;
  const threads = node.reviewThreads?.nodes || [];
  return {
    section,
    // GitHub gives no author for a deleted account, and calls it ghost.
    author: oneLine(node.author?.login) || "ghost",
    base: node.baseRefName || "",
    additions: Number(node.additions) || 0,
    deletions: Number(node.deletions) || 0,
    files: Number(node.changedFiles) || 0,
    labels: (node.labels?.nodes || []).map((l) => oneLine(l?.name)).filter(Boolean),
    // CLEAN, BEHIND, BLOCKED, DIRTY, UNSTABLE, HAS_HOOKS, DRAFT or UNKNOWN.
    mergeState: node.mergeStateStatus || "",
    // Classic branch protection lets you merge it past its rules. This says
    // nothing about rulesets: `M` asks GitHub about those when you press it.
    canAdmin: node.viewerCanMergeAsAdmin === true,
    // More threads than the first 100: the count below is a floor.
    moreComments: (Number(node.reviewThreads?.totalCount) || 0) > threads.length,
    number: node.number,
    title: oneLine(node.title),
    url: node.url,
    repo: oneLine(node.repository?.nameWithOwner),
    // The merge methods that the repository allows. [] when the search did
    // not say, and then `m` offers all three.
    methods: MERGE_METHODS.filter((m) => node.repository?.[ALLOWED_FIELDS[m]] === true),
    // Where its commits are: the branch, in this repository or in a fork of
    // it. A click uses this to find the tab that works on the PR.
    branch: node.headRefName || "",
    headRepo: node.headRepository?.nameWithOwner || "",
    draft: !!node.isDraft,
    updatedAt: Date.parse(node.updatedAt) || 0,
    // 0 for a PR that did not merge.
    mergedAt: Date.parse(node.mergedAt) || 0,
    state: node.state,
    ci: ciState(checks),
    // MERGEABLE, CONFLICTING, or UNKNOWN while GitHub calculates it.
    mergeable: node.mergeable || "UNKNOWN",
    // APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED, or "" without rules.
    review: node.reviewDecision || "",
    // Only the first 100 threads count.
    comments: threads.filter((t) => !t.isResolved).length,
  };
}

// What macOS says to a program for Intel when Rosetta is not installed.
const BAD_CPU = -86;
// The Homebrew folder on Apple Silicon. An old PATH can still find the Intel
// builds in /usr/local first. So a command that cannot start is tried from
// here, and found here after that.
const NATIVE_BIN = "/opt/homebrew/bin";
const native = new Map();

// execFile, but a program that cannot start fails like any other program,
// and does not throw.
function run(cmd, args, options) {
  return new Promise((resolve) => {
    const start = (file) => {
      try {
        execFile(file, args, options, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
      } catch (error) {
        const alt = join(NATIVE_BIN, cmd);
        if (error.errno === BAD_CPU && file === cmd && fs.existsSync(alt)) {
          native.set(cmd, alt);
          return start(alt);
        }
        resolve({ error, stdout: "", stderr: "" });
      }
    };
    start(native.get(cmd) || cmd);
  });
}

function gh(args) {
  return run("gh", args, {
    timeout: 30000,
    maxBuffer: 16 << 20,
    env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
  });
}

// The first useful line of the error, short enough for the header.
function ghError(r) {
  if (r.error?.code === "ENOENT") return "gh not found: install the GitHub CLI";
  if (r.error?.errno === BAD_CPU) return "gh is built for another CPU: install a native gh";
  if (r.error?.killed) return "gh timed out";
  const line = `${r.stderr || ""}`.split(/\r?\n/).find((l) => l.trim());
  return oneLine(line || r.error?.message || "gh failed");
}

const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;

// The search that the list sends. Excluded repos and drafts become
// qualifiers, not a filter on the results, so their PRs do not use up the 50
// that the search returns. GitHub ignores a `-repo:` for a repo that does not
// exist. An entry that is not a plain owner/name is ignored, so it cannot
// change the rest of the query.
function searchQuery(cfg) {
  const parts = [cfg.query];
  for (const repo of cfg.exclude_repos) if (REPO_NAME.test(repo.trim())) parts.push(`-repo:${repo.trim()}`);
  if (!cfg.show_drafts) parts.push("draft:false");
  if (!/\bsort:/.test(cfg.query)) parts.push("sort:updated-desc");
  return parts.join(" ");
}

// The search for the PRs that wait for your review, with the same excluded
// repos and drafts as `query`. "" when the section is off.
function reviewQuery(cfg) {
  return cfg.review_query ? searchQuery({ ...cfg, query: cfg.review_query }) : "";
}

// The search for the PRs that merged recently: `query`, with "merged in the
// last `merged_minutes`" in place of "open". "" when merged PRs are off.
// With merged PRs off and notify_agents on, it looks back two refreshes, so
// that a PR that merged since the last refresh is still told to its agents:
// see unlistedMerged.
function mergedQuery(cfg, now = Date.now()) {
  const minutes = cfg.merged_minutes || (cfg.notify_agents ? (2 * cfg.refresh_seconds) / 60 : 0);
  if (!minutes) return "";
  const since = new Date(now - minutes * 60000).toISOString().replace(/\.\d+Z$/, "Z");
  const query = cfg.query
    .replace(/(^|\s)(is|state):open(?=\s|$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return searchQuery({ ...cfg, query: `${query} is:merged merged:>=${since}` });
}

// A merged PR leaves the list `merged_minutes` after it merged, also
// between two refreshes. A merged PR without a merge time stays until the
// next search leaves it out. With merged PRs off, a query without is:open
// can still find merged PRs, and they stay.
function freshPrs(prs, cfg, now = Date.now()) {
  if (!cfg.merged_minutes) return prs;
  const since = now - cfg.merged_minutes * 60000;
  return prs.filter((pr) => pr.state !== "MERGED" || !pr.mergedAt || pr.mergedAt > since);
}

// When the next merged PR leaves the list, or 0 when none will.
function nextExpiry(prs, cfg, now = Date.now()) {
  if (!cfg.merged_minutes) return 0;
  const times = prs
    .filter((pr) => pr.state === "MERGED" && pr.mergedAt)
    .map((pr) => pr.mergedAt + cfg.merged_minutes * 60000)
    .filter((t) => t > now);
  return times.length ? Math.min(...times) : 0;
}

// Whether the merged search finds PRs that the list does not show, only for
// agent messages: merged PRs are off, and notify_agents is on.
function unlistedMerged(cfg) {
  return !cfg.merged_minutes && cfg.notify_agents;
}

// The PRs of the two searches as one list. A query that finds merged PRs
// already finds them in both searches: each PR shows one time. The merged PRs
// go in among the open PRs, newest first. A query with its own `sort:` keeps
// its order, with the merged PRs after the open PRs.
//
// The PRs that wait for your review come first, in their own section. A PR
// that both searches find shows there, because it waits for you.
//
// With merged PRs off, the merged PRs that the search found for agent
// messages are not in the list: → { prs, unlisted }.
function combinePrs(data, cfg) {
  const byUrl = new Map();
  const add = (nodes, section) => {
    for (const node of nodes) if (node?.number && !byUrl.has(node.url)) byUrl.set(node.url, toPr(node, section));
  };
  add(data?.review?.nodes || [], "review");
  const merged = data?.merged?.nodes || [];
  add([...(data?.open?.nodes || []), ...(unlistedMerged(cfg) ? [] : merged)], "mine");
  const unlisted = unlistedMerged(cfg) ? merged.filter((n) => n?.number && !byUrl.has(n.url)).map((n) => toPr(n, "mine")) : [];
  const viewer = String(data?.viewer?.login || "").toLowerCase();
  const prs = [...byUrl.values()];
  for (const pr of prs) pr.byOther = !!viewer && pr.author.toLowerCase() !== viewer;
  const newest = (a, b) => b.updatedAt - a.updatedAt;
  const review = prs.filter((pr) => pr.section === "review");
  const mine = prs.filter((pr) => pr.section === "mine");
  if (!/\bsort:/.test(cfg.review_query || "")) review.sort(newest);
  if (!/\bsort:/.test(cfg.query)) mine.sort(newest);
  return { prs: [...review, ...mine], unlisted };
}

// How many PRs the searches found that the list does not show: each search
// returns its first 50. Not exact when two searches find one PR, so the header
// says "more", not a total. A merged search only for agent messages lists
// nothing, so it hides nothing.
function hiddenCount(data, cfg) {
  let hidden = 0;
  for (const s of [data?.open, unlistedMerged(cfg) ? null : data?.merged, data?.review]) {
    if (s) hidden += Math.max(0, (Number(s.issueCount) || 0) - (s.nodes || []).length);
  }
  return hidden;
}

// ---------------------------------------------------------------------------
// Issues
//
// One GraphQL request asks each repository of the tab for its open issues:
// whether it has issues turned on, how many it has, its labels, and its
// newest 100 open issues. A repository is one alias (r0, r1, …) of the
// request, so a tab with a fork and its upstream is still one `gh` call.
// ---------------------------------------------------------------------------

const ISSUES_FIELDS = `nameWithOwner hasIssuesEnabled
  labels(first: 100) { nodes { name color } }
  issues(first: 100, states: OPEN, orderBy: {field: CREATED_AT, direction: DESC}) {
    totalCount
    nodes {
      number title url createdAt
      author { login }
      assignees(first: 10) { nodes { login } }
      comments { totalCount }
      labels(first: 20) { nodes { name color } }
    }
  }`;

// The request for `repos` ("owner/name" each), with one alias per repo.
function issuesQuery(repos) {
  const vars = repos.map((_, i) => `$o${i}: String!, $n${i}: String!`).join(", ");
  const aliases = repos.map((_, i) => `  r${i}: repository(owner: $o${i}, name: $n${i}) { ...repo }`).join("\n");
  return `query(${vars}) {\n${aliases}\n}\nfragment repo on Repository {\n  ${ISSUES_FIELDS}\n}`;
}

// A label as the list keeps it: its name, and its colour as six hex digits,
// or "" when GitHub gives none that the terminal can show.
function toLabel(node) {
  const color = String(node?.color || "");
  return { name: oneLine(node?.name), color: /^[0-9a-f]{6}$/i.test(color) ? color : "" };
}

// The labels of a `labels { nodes { name color } }` connection.
function labelsOf(connection) {
  return (connection?.nodes || []).map(toLabel).filter((l) => l.name);
}

function toIssue(node, repo) {
  return {
    number: node.number,
    title: oneLine(node.title),
    url: node.url,
    repo,
    createdAt: Date.parse(node.createdAt) || 0,
    // GitHub gives no author for a deleted account, and calls it ghost.
    author: oneLine(node.author?.login) || "ghost",
    assignees: (node.assignees?.nodes || []).map((a) => oneLine(a?.login)).filter(Boolean),
    comments: Number(node.comments?.totalCount) || 0,
    labels: labelsOf(node.labels),
  };
}

// The repositories of the answer that have issues turned on, in the order of
// `repos`: { repo, asked, total, labels, issues }, the issues in GitHub's
// order (newest created first). `asked` is the name in `repos` that the group
// answers, which `repo` (GitHub's name) can differ from in case or after a
// rename. `total` counts every open issue, also those beyond the 100 that
// came back.
function issueGroups(data, repos) {
  const groups = [];
  repos.forEach((asked, i) => {
    const node = data?.[`r${i}`];
    if (!node?.hasIssuesEnabled) return;
    const repo = oneLine(node.nameWithOwner) || asked;
    const issues = (node.issues?.nodes || []).filter((n) => n?.number).map((n) => toIssue(n, repo));
    groups.push({
      repo,
      asked,
      total: Math.max(issues.length, Number(node.issues?.totalCount) || 0),
      labels: labelsOf(node.labels),
      issues,
    });
  });
  return groups;
}

// One GraphQL request for the issues of `repos`. A repository that GitHub
// cannot find (a remote that is not on GitHub, a repo you cannot see) is
// left out, as one with issues off is; the request fails only when it finds
// none of them.
async function issuesWith(runGh, repos) {
  const asked = repos.filter((r) => REPO_NAME.test(r));
  if (!asked.length) return [];
  const vars = asked.flatMap((r, i) => {
    const [owner, name] = r.split("/");
    return ["-f", `o${i}=${owner}`, "-f", `n${i}=${name}`];
  });
  const r = await runGh(["api", "graphql", "-f", `query=${issuesQuery(asked)}`, ...vars]);
  let body;
  try {
    body = JSON.parse(r.stdout);
  } catch {
    throw new Error(ghError(r));
  }
  const found = asked.some((_, i) => body?.data?.[`r${i}`]);
  if (!found && body?.errors?.length) throw new Error(oneLine(body.errors[0].message));
  if (!found && r.error) throw new Error(ghError(r));
  return issueGroups(body?.data, asked);
}

// Made-up PRs in made-up repositories, with every mark, a draft, and ages
// from minutes to weeks. Newest first, as the search returns them.
function demoPrs() {
  const pr = (repo, number, title, minutes, extra) => ({
    section: "mine",
    number,
    title,
    url: `https://github.com/${repo}/pull/${number}`,
    repo,
    branch: title
      .replace(/^[^:]*:\s*/, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 28)
      .replace(/^-+|-+$/g, ""),
    base: "main",
    author: "you",
    byOther: false,
    additions: (number * 37) % 400,
    deletions: (number * 13) % 120,
    files: 1 + (number % 9),
    labels: [],
    draft: false,
    updatedAt: Date.now() - minutes * 60000,
    state: "OPEN",
    ci: "pass",
    mergeable: "MERGEABLE",
    mergeState: "CLEAN",
    methods: [],
    mergedAt: 0,
    canAdmin: false,
    review: "",
    comments: 0,
    moreComments: false,
    ...extra,
  });
  const review = (repo, number, title, minutes, author, extra) =>
    pr(repo, number, title, minutes, { section: "review", author, byOther: true, review: "REVIEW_REQUIRED", mergeState: "BLOCKED", ...extra });
  return [
    review("acme/web-app", 1293, "feat(search): fuzzy-match customer names", 12, "maija", { labels: ["search"] }),
    review("acme/infra", 90, "fix(dns): lower the TTL before the cutover", 140, "olli", { ci: "pending" }),
    pr("acme/api-server", 482, "feat(auth): rotate session tokens when a role changes", 6, { comments: 2 }),
    pr("acme/api-server", 479, "fix(billing): round invoice totals per line item", 25, { ci: "fail", review: "CHANGES_REQUESTED", mergeState: "BLOCKED", labels: ["billing", "bug"], methods: ["squash", "rebase"], canAdmin: true }),
    pr("acme/web-app", 1290, "feat(dashboard): add a weekly usage chart", 48, { review: "APPROVED", comments: 1 }),
    pr("acme/api-server", 476, "chore(deps): bump the Go toolchain to 1.25", 52, { ci: "pending" }),
    pr("acme/web-app", 1288, "fix(auth): keep the session when a tab wakes from sleep", 75, { state: "MERGED", mergedAt: Date.now() - 2 * 60000 }),
    pr("acme/infra", 88, "ci: run the integration tests on arm64 runners", 130, { ci: "pending" }),
    pr("acme/api-server", 471, "perf(search): cache query plans across requests", 190, { review: "APPROVED" }),
    pr("acme/web-app", 1284, "fix(forms): keep focus on the first invalid field", 310, { ci: "fail", comments: 3 }),
    pr("acme/api-server", 463, "refactor(storage): put the blob store behind an interface", 2900, { mergeable: "CONFLICTING", comments: 4 }),
    pr("acme/infra", 85, "feat(terraform): add a read replica to staging", 5800),
    pr("acme/api-server", 455, "feat(export): stream large exports instead of buffering", 8700, { draft: true }),
    pr("acme/handbook", 31, "docs: explain how the on-call rotation works", 13000, { ci: "" }),
    pr("acme/web-app", 1271, "feat(settings): let teams pick a default region", 26000, { draft: true, mergeable: "CONFLICTING" }),
  ];
}

// Made-up open issues of `repo`, newest created first, with labels,
// assignees and comments, and more of them than came back.
function demoIssues(repo) {
  const LABELS = {
    bug: "d73a4a",
    ui: "1d76db",
    docs: "0075ca",
    perf: "fbca04",
    "good first issue": "7057ff",
    question: "d876e3",
  };
  const issue = (number, title, minutes, author, { labels = [], assignees = [], comments = 0 } = {}) => ({
    number,
    title,
    url: `https://github.com/${repo}/issues/${number}`,
    repo,
    createdAt: Date.now() - minutes * 60000,
    author,
    assignees,
    comments,
    labels: labels.map((name) => ({ name, color: LABELS[name] })),
  });
  const issues = [
    issue(512, "Login fails on Safari when cookies are blocked", 35, "maija", { labels: ["bug", "ui"], assignees: ["you"], comments: 4 }),
    issue(509, "Document the rate limits of the export API", 300, "olli", { labels: ["docs"], comments: 1 }),
    issue(507, "Search is slow for accounts with many projects", 1500, "you", { labels: ["perf"], assignees: ["olli", "maija"], comments: 7 }),
    issue(503, "Typo in the password reset email", 4000, "aino", { labels: ["good first issue"] }),
    issue(498, "Export to CSV keeps the time zone of the server", 9000, "maija", { labels: ["bug"], assignees: ["you"], comments: 2 }),
    issue(494, "Should archived projects count towards the quota?", 15000, "olli", { labels: ["question"], comments: 12 }),
    issue(488, "Dark mode: the chart legend is unreadable", 30000, "aino", { labels: ["ui", "bug"] }),
    issue(471, "Retry webhooks with a backoff", 90000, "you", { assignees: ["olli"], comments: 3 }),
  ];
  return { repo, asked: repo, total: issues.length + 8, labels: Object.entries(LABELS).map(([name, color]) => ({ name, color })), issues };
}

// The repository of the tab you are in, in demo mode, where no tab is real.
const DEMO_TAB_REPOS = ["acme/api-server"];

// ---------------------------------------------------------------------------
// The GitHub port
//
// Everything the list asks of GitHub or sends to it goes through one
// interface:
//
//   search(cfg, now)         → { prs, hidden }: the PRs of the list, and how
//                              many the searches found beyond the PRs that
//                              came back
//   merge(pr, method, {admin})
//   approve(pr)
//   branchRules(repo, base)  → { rules, rulesets }: the rules of the branch
//                              and the rulesets of the rules that can block a
//                              merge (see HARMLESS_RULES), asked once per
//                              repo and branch
//   open(pr)                 shows the PR in a browser
//   issues(repos)            → [{ repo, asked, total, labels, issues }]: the
//                              open issues of each of `repos` that has
//                              issues turned on, newest created first;
//                              `asked` is its name in `repos`
//   openIssue(issue)         shows the issue in a browser
//
// Each method rejects with an Error whose message says why, in one line.
// Two adapters: githubCli runs `gh` as you, and githubDemo lists made-up PRs
// and issues, and rejects every action with `notSent`. The tests give
// githubCli a fake `gh` and a recorded response, so the query and its parser
// are tested together.
// ---------------------------------------------------------------------------

// `run(args)` runs gh and resolves { error, stdout, stderr }. `openUrl(url)`
// shows a URL on the computer of the Rex app and resolves { error }.
function githubCli({ run: runGh = gh, openUrl = (url) => run(settings.rex, ["open", url], { timeout: 15000 }) } = {}) {
  // Sends `args` to gh, and rejects with what gh says when it fails.
  const send = async (args) => {
    const r = await runGh(args);
    if (r.error) throw new Error(ghError(r));
    return r.stdout;
  };
  const rulesCache = new Map();
  return {
    search: (cfg, now = Date.now()) => searchWith(runGh, cfg, now),
    issues: (repos) => issuesWith(runGh, repos),
    async merge(pr, method, { admin = false } = {}) {
      await send(["pr", "merge", pr.url, `--${method}`, ...(admin ? ["--admin"] : [])]);
    },
    async approve(pr) {
      await send(["pr", "review", pr.url, "--approve"]);
    },
    branchRules(repo, base) {
      const key = `${repo}\n${base}`;
      if (!rulesCache.has(key)) {
        const lookup = (async () => {
          const rules = JSON.parse(await send(["api", rulesPath(repo, base)]));
          const ids = [...new Set(rules.filter((r) => !HARMLESS_RULES.has(r.type)).map((r) => r.ruleset_id))];
          const rulesets = await Promise.all(ids.map(async (id) => JSON.parse(await send(["api", `repos/${repo}/rulesets/${id}`]))));
          return { rules, rulesets };
        })();
        // A lookup that fails is forgotten, so the next one asks again.
        lookup.catch(() => rulesCache.delete(key));
        rulesCache.set(key, lookup);
      }
      return rulesCache.get(key);
    },
    // `rex open` opens the URL on the computer of the Rex app, also when the
    // Rex server is on another machine. If it fails, gh opens it here.
    async open(pr) {
      const r = await openUrl(pr.url);
      if (r.error) await send(["pr", "view", pr.url, "--web"]);
    },
    async openIssue(issue) {
      const r = await openUrl(issue.url);
      if (r.error) await send(["issue", "view", issue.url, "--web"]);
    },
  };
}

function githubDemo() {
  const notSent = (pr) => Object.assign(new Error(`Demo data: #${pr.number} is made up, nothing was sent`), { notSent: true });
  return {
    search: async () => ({ prs: demoPrs(), hidden: 0 }),
    issues: async (repos) => repos.map(demoIssues),
    merge: async (pr) => {
      throw notSent(pr);
    },
    approve: async (pr) => {
      throw notSent(pr);
    },
    branchRules: async () => ({ rules: [], rulesets: [] }),
    open: async (pr) => {
      throw notSent(pr);
    },
    openIssue: async (issue) => {
      throw notSent(issue);
    },
  };
}

// One GraphQL request for the three searches.
async function searchWith(runGh, cfg, now) {
  const merged = mergedQuery(cfg, now);
  const review = reviewQuery(cfg);
  const r = await runGh([
    "api",
    "graphql",
    "-f",
    `query=${SEARCH_QUERY}`,
    "-f",
    `q=${searchQuery(cfg)}`,
    "-f",
    `merged=${merged}`,
    "-F",
    `withMerged=${!!merged}`,
    "-f",
    `review=${review}`,
    "-F",
    `withReview=${!!review}`,
  ]);
  let body;
  try {
    body = JSON.parse(r.stdout);
  } catch {
    throw new Error(ghError(r));
  }
  if (body.errors?.length) throw new Error(oneLine(body.errors[0].message));
  if (r.error) throw new Error(ghError(r));
  return { ...combinePrs(body.data, cfg), hidden: hiddenCount(body.data, cfg) };
}

// PRs grouped by section and repository, in the order that the search gave
// them: in each section, the repo with the most recently updated PR comes
// first.
function groupByRepo(prs) {
  const groups = new Map();
  for (const pr of prs) {
    const section = pr.section || "mine";
    const key = `${section}\n${pr.repo}`;
    if (!groups.has(key)) groups.set(key, { section, repo: pr.repo, prs: [] });
    groups.get(key).prs.push(pr);
  }
  return [...groups.values()];
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

// A PR title is text from other people: no control character from it can go
// to the terminal.
function oneLine(value) {
  return String(value ?? "")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// The terminal cells that a character takes. Emoji and East Asian wide
// characters take two (every PR mark is one), and combining marks, joiners
// and variation selectors take none. Near enough to wcwidth for PR titles.
const WIDE =
  /[\p{Emoji_Presentation}ᄀ-ᅟ⺀-〾ぁ-㏿㐀-䶿一-鿿ꀀ-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{20000}-\u{3fffd}]/u;
const ZERO = /[\p{Mn}\p{Me}\p{Cf}]/u;

function charWidth(ch) {
  return ZERO.test(ch) ? 0 : WIDE.test(ch) ? 2 : 1;
}

function width(str) {
  let w = 0;
  for (const ch of str) w += charWidth(ch);
  return w;
}

// Cut `str` to `max` cells or fewer, with … at the end when it cut text.
function fit(str, max) {
  if (max <= 0) return "";
  if (width(str) <= max) return str;
  let out = "";
  let w = 0;
  for (const ch of str) {
    const cw = charWidth(ch);
    if (w + cw > max - 1) break;
    out += ch;
    w += cw;
  }
  return `${out.trimEnd()}…`;
}

// `text` in lines of at most `w` cells, and at most `max` lines. A line
// breaks between the parts that `sep` separates, and the separator does not
// start or end a line. A part longer than a line breaks at its spaces, and a
// word longer than a line anywhere. When text is left over, the last line
// ends with "…".
function wrap(text, w, max, sep = " ") {
  if (w <= 0 || max <= 0) return [];
  const lines = [];
  let line = "";
  for (const part of String(text).split(sep)) {
    const joined = line ? `${line}${sep}${part}` : part;
    if (width(joined) <= w) {
      line = joined;
      continue;
    }
    if (line) lines.push(line);
    line = part;
    if (width(part) <= w) continue;
    const pieces = sep === " " ? splitCells(part, w) : wrap(part, w, Infinity, " ");
    lines.push(...pieces.slice(0, -1));
    line = pieces[pieces.length - 1];
  }
  lines.push(line);
  if (lines.length <= max) return lines;
  return [...lines.slice(0, max - 1), fit(lines.slice(max - 1).join(sep), w)];
}

// `word` in pieces of at most `w` cells.
function splitCells(word, w) {
  const pieces = [""];
  for (const ch of word) {
    if (width(pieces[pieces.length - 1]) + charWidth(ch) > w) pieces.push("");
    pieces[pieces.length - 1] += ch;
  }
  return pieces;
}

function pad(str, cells) {
  return str + " ".repeat(Math.max(0, cells - width(str)));
}

// `lines`, which wrap() or fit() made of `text`, styled: each span of `text`
// ({ from, to, paint }) with its paint, and the rest with `rest`. Styles go
// on after the text is measured and cut, so they never change a width. A
// line that was cut keeps the style of each part up to its "…"; a line not
// found in `text` is all `rest`.
function paintLines(lines, text, spans, rest) {
  let at = 0;
  return lines.map((line) => {
    let body = line;
    let start = text.indexOf(body, at);
    let cut = "";
    if (start < 0 && line.endsWith("…")) {
      body = line.slice(0, -1);
      start = text.indexOf(body, at);
      cut = "…";
    }
    if (start < 0) return rest(line);
    at = start + body.length;
    let out = "";
    for (let pos = start; pos < at; ) {
      const span = spans.find((sp) => sp.from <= pos && pos < sp.to);
      const next = Math.min(at, span ? span.to : Math.min(Infinity, ...spans.map((sp) => sp.from).filter((f) => f > pos)));
      out += (span ? span.paint : rest)(text.slice(pos, next));
      pos = next;
    }
    return out + rest(cut);
  });
}

// The styles of the text, with colour or without, as `settings` say. Each
// style closes with its own off code, not a full reset, so a dim title in the
// selected (reversed) row stays reversed.
//
// label(text, hex) draws a label as GitHub does: on its colour (truecolor),
// in black or white, whichever reads better on it. A label with no colour is
// dim, as all labels are without colour.
function stylesOf({ color }) {
  const style = (on, off) => (s) => (color && s ? `\x1b[${on}m${s}\x1b[${off}m` : s);
  const dim = style(2, 22);
  const label = (text, hex) => {
    if (!color || !text || !/^[0-9a-f]{6}$/i.test(hex)) return dim(text);
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
    // Perceived lightness, as GitHub picks the text colour of a label.
    const ink = (r * 299 + g * 587 + b * 114) / 1000 >= 128 ? "0;0;0" : "255;255;255";
    return `\x1b[48;2;${r};${g};${b}m\x1b[38;2;${ink}m${text}\x1b[39;49m`;
  };
  return { bold: style(1, 22), dim, red: style(31, 39), yellow: style(33, 39), inverse: style(7, 27), label };
}

// The styles in use. useSettings() sets them from the settings.
let bold;
let dim;
let red;
let yellow;
let inverse;
let label;

function age(ms) {
  const m = Math.floor(Math.max(0, Date.now() - ms) / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d`;
  return d < 365 ? `${Math.floor(d / 30)}mo` : `${Math.floor(d / 365)}y`;
}

function clock(ms) {
  const t = new Date(ms);
  return `${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Layout
//
// The list has three kinds of lines: a repository heading, a PR, and the
// blank line between repositories. You can select only PR lines.
// ---------------------------------------------------------------------------

const AGE_WIDTH = 4; // "11mo"
const MIN_WIDTH_FOR_AGE = 50;
// The author column shows only on PRs by other people, and only when the
// pane has room for it beside the title.
const MIN_WIDTH_FOR_AUTHOR = 64;
const AUTHOR_MAX = 14;

const SECTION_TITLES = { review: "Review requested", mine: "Your pull requests" };

// A section heading goes above each section, but only when there are PRs
// that wait for your review. Without them, the list looks as it always did.
function buildLines(groups) {
  const lines = [];
  const headed = groups.some((g) => g.section === "review");
  let section = null;
  let index = 0;
  for (const g of groups) {
    if (lines.length) lines.push({ kind: "gap" });
    if (headed && g.section !== section) {
      section = g.section;
      const count = groups.filter((x) => x.section === section).reduce((n, x) => n + x.prs.length, 0);
      lines.push({ kind: "section", title: SECTION_TITLES[section] || section, count });
    }
    lines.push({ kind: "repo", repo: g.repo, count: g.prs.length });
    for (const pr of g.prs) lines.push({ kind: "pr", pr, index: index++ });
  }
  return lines;
}

// The list as the screen shows it, from the PRs of the search. It drops the
// merged PRs that are older than merged_minutes and the PRs out of scope,
// groups the rest by section and repository, and places the selection.
//
//   prs                    the PRs of the search, in its order
//   cfg                    the configuration (merged_minutes)
//   scope, tabRepos        "all", or "repo" with the repositories of the tab
//   now                    the time to drop merged PRs at
//   selectedUrl, selected  the selected PR, and its place in the list
//
// Returns { groups, lines, ordered, selected, selectedUrl, nextExpiryAt }:
// `ordered` is the order of the selection, and `nextExpiryAt` the time when
// a PR that it shows leaves the list (0 for never). The selection stays on
// its PR. When the PR is gone, it stays on its place, which the next PR
// takes. With nothing to show, it keeps its URL, to go back to the PR when
// it comes back.
function listView(prs, { cfg, scope = "all", tabRepos = null, now = Date.now(), selectedUrl = "", selected = 0 }) {
  const shown = inScope(freshPrs(prs, cfg, now), scope, tabRepos);
  const groups = groupByRepo(shown);
  const ordered = groups.flatMap((g) => g.prs);
  return {
    groups,
    lines: buildLines(groups),
    ordered,
    ...placeSelection(ordered, selectedUrl, selected),
    nextExpiryAt: nextExpiry(shown, cfg, now),
  };
}

// The selection in `items`: { selected, selectedUrl }. It stays on the item
// with `selectedUrl`. When that item is gone, it stays on its place,
// `selected`, which the next item takes. With no items, it keeps its URL, to
// go back to the item when it comes back.
function placeSelection(items, selectedUrl, selected) {
  if (!items.length) return { selected, selectedUrl };
  const at = items.findIndex((item) => item.url === selectedUrl);
  const index = at >= 0 ? at : Math.max(0, Math.min(items.length - 1, selected));
  return { selected: index, selectedUrl: items[index].url };
}

// The same for all rows, so that the columns line up: the mark columns that
// a PR uses (a column that no PR uses is left out), the width of the widest
// #number, and of the widest author of a PR by someone else. `pending(url)`
// says whether a message for the PR waits for an agent.
function columns(prs, w, pending = () => false) {
  const marks = prs.map((pr) => rowMarks(pr, pending));
  const authors = prs.filter((pr) => pr.byOther).map((pr) => width(`@${pr.author}`));
  return {
    pending,
    slots: ["review", "ci", "comments", "pending"].filter((k) => marks.some((m) => m[k])),
    numWidth: Math.max(0, ...prs.map((pr) => width(`#${pr.number}`))),
    age: w >= MIN_WIDTH_FOR_AGE,
    author: w >= MIN_WIDTH_FOR_AUTHOR && authors.length ? Math.min(AUTHOR_MAX, Math.max(...authors)) : 0,
  };
}

function sectionLine(line, w) {
  const title = fit(line.title.toUpperCase(), w - 1);
  return ` ${bold(title)}${dim(` ${line.count}`)}`;
}

const REVIEW_WORDS = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes requested",
  REVIEW_REQUIRED: "review required",
};

// What mergeStateStatus says about the merge button. BLOCKED is most often a
// review or a required check that the PR still waits for.
function mergeWords(pr) {
  if (hasConflicts(pr)) return "merge conflicts";
  if (READY_STATES.includes(pr.mergeState)) return "ready to merge";
  switch (pr.mergeState) {
    case "UNSTABLE":
      return "ready to merge, some checks failed";
    case "BEHIND":
      return `behind ${pr.base || "its base"}`;
    case "BLOCKED":
      return "blocked";
    default:
      return "";
  }
}

// One line about the selected PR, under the list:
//   fix/login → main · +120 −30 · 4 files · @maija · review required · blocked · bug, ui
function detailLine(pr) {
  if (!pr) return "";
  const parts = [];
  if (pr.branch) parts.push(pr.base ? `${pr.branch} → ${pr.base}` : pr.branch);
  parts.push(`+${pr.additions || 0} −${pr.deletions || 0}`);
  if (pr.files) parts.push(`${pr.files} file${pr.files === 1 ? "" : "s"}`);
  if (pr.author) parts.push(`@${pr.author}`);
  if (pr.state === "MERGED") {
    parts.push("merged");
  } else if (pr.draft) {
    parts.push("draft");
  } else {
    if (REVIEW_WORDS[pr.review]) parts.push(REVIEW_WORDS[pr.review]);
    const merge = mergeWords(pr);
    if (merge) parts.push(merge);
    if (pr.comments) {
      const n = `${pr.moreComments ? "at least " : ""}${pr.comments}`;
      parts.push(`${n} unresolved thread${pr.comments === 1 && !pr.moreComments ? "" : "s"}`);
    }
  }
  if (pr.labels?.length) parts.push(pr.labels.join(", "));
  return parts.join(" · ");
}

function repoLine(line, w) {
  const slash = line.repo.lastIndexOf("/");
  const owner = line.repo.slice(0, slash + 1);
  const name = line.repo.slice(slash + 1);
  const count = ` ${line.count}`;
  if (1 + width(line.repo) + width(count) > w) return ` ${bold(fit(line.repo, w - 1))}`;
  return ` ${dim(owner)}${bold(name)}${dim(count)}`;
}

//   📝 ✅ 💬 #1290 feat(dashboard): add a weekly usage chart     1h
function prLine(pr, cols, w, selected) {
  const m = rowMarks(pr, cols.pending);
  const marks = cols.slots.map((k) => pad(m[k], 2)).join(" ");
  const lead = `  ${marks}${marks ? " " : ""}`;
  const num = pad(`#${pr.number}`, cols.numWidth);
  const who = cols.author ? ` ${pad(pr.byOther ? fit(`@${pr.author}`, cols.author) : "", cols.author)}` : "";
  const when = cols.age ? ` ${age(pr.updatedAt).padStart(AGE_WIDTH)}` : "";
  const tail = `${who}${when}`;
  const room = w - width(lead) - width(num) - 1 - width(tail);
  const title = fit(pr.title, room);
  const gap = " ".repeat(Math.max(0, room - width(title)));
  const text = pr.draft ? dim(`${num} ${title}`) : `${num} ${title}`;
  const row = `${lead}${text}${gap}${dim(tail)}`;
  return selected ? inverse(row) : row;
}

function bodyLines(lines, cols, w, selected) {
  return lines.map((line) => {
    if (line.kind === "gap") return "";
    if (line.kind === "section") return sectionLine(line, w);
    if (line.kind === "repo") return repoLine(line, w);
    return prLine(line.pr, cols, w, line.index === selected);
  });
}

// The issues list: a repository heading above the issues of each repository
// of the tab, in the order of the tab's repositories, newest created first.
// A repository with no open issues has no heading.
//
//   groups                 the port's [{ repo, total, labels, issues }]
//   selectedUrl, selected  the selected issue, and its place in the list
//
//   search, labels         the filters: only the issues that match the `/`
//                          search and have every label show
//
// Returns { items, lines, selected, selectedUrl }, with the selection placed
// as placeSelection() does.
function issueLayout(groups, { search = "", labels = [], selectedUrl = "", selected = 0 } = {}) {
  const lines = [];
  const items = [];
  for (const g of groups) {
    const issues = filterIssues(g.issues, { search, labels }).sort((a, b) => b.createdAt - a.createdAt);
    if (!issues.length) continue;
    if (lines.length) lines.push({ kind: "gap" });
    lines.push({ kind: "repo", repo: g.repo, count: issues.length });
    for (const issue of issues) {
      lines.push({ kind: "issue", issue, index: items.length });
      items.push(issue);
    }
  }
  return { items, lines, ...placeSelection(items, selectedUrl, selected) };
}

// The issues that match the `/` search and have every label of `labels`
// (as GitHub's label:a label:b does), in their order. An issue matches the
// search when its title has it in it, in any case, or when its number
// starts with the search's digits, with or without "#": "#5" and "5" find
// #512 as you type it. An empty search matches every issue.
function filterIssues(issues, { search = "", labels = [] } = {}) {
  const text = search.trim().toLowerCase();
  const digits = /^#?(\d+)$/.exec(text)?.[1];
  return issues.filter((issue) => {
    if (!labels.every((name) => issue.labels.some((l) => l.name === name))) return false;
    if (digits && String(issue.number).startsWith(digits)) return true;
    return issue.title.toLowerCase().includes(text);
  });
}

// The labels of the repositories of `groups`, for the label picker:
// [{ name, color, count }], in the order GitHub gives them, then the labels
// that only an issue carries (a repository gives its first 100). Labels with
// one name are one label, in the colour of the first. `count` is how many of
// the loaded issues have the label.
function labelCounts(groups) {
  const labels = new Map();
  const add = (l) => labels.has(l.name) || labels.set(l.name, { name: l.name, color: l.color, count: 0 });
  for (const g of groups) g.labels.forEach(add);
  for (const g of groups) {
    for (const issue of g.issues) {
      for (const l of issue.labels) {
        add(l);
        labels.get(l.name).count += 1;
      }
    }
  }
  return [...labels.values()];
}

// The labels of `issue`, as plain text: "bug, ui".
function labelNames(issue) {
  return issue.labels.map((l) => l.name).join(", ");
}

// Where each label is in labelNames(), from `from` on, with its colour: the
// spans of paintLines().
function labelSpans(labels, from = 0) {
  return labels.map((l) => {
    const span = { from, to: from + l.name.length, paint: (text) => label(text, l.color) };
    from = span.to + 2;
    return span;
  });
}

// One line about the selected issue, under the list:
//   #512 · @maija · assigned @teemu · 4 comments · bug, ui
// Nobody assigned and no comments say nothing. Every label shows, also
// those that its row had no room for.
function issueDetail(issue) {
  if (!issue) return "";
  const parts = [`#${issue.number}`, `@${issue.author}`];
  if (issue.assignees.length) parts.push(`assigned ${issue.assignees.map((a) => `@${a}`).join(", ")}`);
  if (issue.comments) parts.push(`${issue.comments} comment${issue.comments === 1 ? "" : "s"}`);
  if (issue.labels.length) parts.push(labelNames(issue));
  return parts.join(" · ");
}

// The same for all issue rows, so that the columns line up: the width of the
// widest #number, and whether the age shows.
function issueColumns(issues, w) {
  return {
    numWidth: Math.max(0, ...issues.map((i) => width(`#${i.number}`))),
    age: w >= MIN_WIDTH_FOR_AGE,
  };
}

// The fewest cells that the labels of a row show in. With less room left
// beside the title, the row shows none: the title matters more, and the
// detail line shows every label of the selected issue.
const LABELS_MIN = 6;

//   #512 Login fails on Safari                  bug, ui   3d
// The age is the time since the issue was opened.
function issueLine(issue, cols, w, selected) {
  const lead = "  ";
  const num = pad(`#${issue.number}`, cols.numWidth);
  const when = cols.age ? ` ${age(issue.createdAt).padStart(AGE_WIDTH)}` : "";
  const room = w - width(lead) - width(num) - 1 - width(when);
  const names = labelNames(issue);
  const labelRoom = room - 2 - width(issue.title);
  const labels = names && labelRoom >= LABELS_MIN ? `  ${fit(names, labelRoom)}` : "";
  const title = fit(issue.title, room - width(labels));
  const gap = " ".repeat(Math.max(0, room - width(labels) - width(title)));
  const painted = labels && `  ${paintLines([labels.slice(2)], names, labelSpans(issue.labels), dim)[0]}`;
  const row = `${lead}${num} ${title}${gap}${painted}${dim(when)}`;
  return selected ? inverse(row) : row;
}

function issueRows(lines, cols, w, selected) {
  return lines.map((line) => {
    if (line.kind === "gap") return "";
    if (line.kind === "repo") return repoLine(line, w);
    return issueLine(line.issue, cols, w, line.index === selected);
  });
}

// ---------------------------------------------------------------------------
// --once: print the list and exit
// ---------------------------------------------------------------------------

async function printOnce(cfg) {
  let prs;
  try {
    ({ prs } = await github.search(cfg));
  } catch (err) {
    process.stderr.write(`command-center: ${err.message}\n`);
    return 1;
  }
  const w = (process.stdout.columns || settings.columns || 100) - 1;
  const { lines, ordered } = listView(prs, { cfg });
  for (const line of bodyLines(lines, columns(ordered, w), w, -1)) process.stdout.write(`${line.trimEnd()}\n`);
  if (!ordered.length) process.stdout.write(`No pull requests match: ${cfg.query}\n`);
  return 0;
}

// ---------------------------------------------------------------------------
// Rex
// ---------------------------------------------------------------------------

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// All blocks of the layers of a tab.
function blocksOf(window) {
  return listOf(window?.layers).flatMap((l) => listOf(l.blocks).map((b) => b.block_id));
}

// The block at the right edge of a tab (the top one, if several touch it).
// The list goes there, so that it shows as a column beside your work, not
// between two panes of it. Only the tiled layout counts.
function rightEdge(window, except) {
  const tiled = listOf(window?.layers).find((l) => l.kind === "tiled");
  const leaves = [...rectsOf(tiled?.layout)].filter(([id]) => id !== except).map(([id, rect]) => ({ id, rect: rect || [0, 0, 0, 0] }));
  const right = (l) => l.rect[0] + l.rect[2];
  let best = null;
  for (const l of leaves) {
    if (!best || right(l) > right(best) + 1e-9 || (Math.abs(right(l) - right(best)) < 1e-9 && l.rect[1] < best.rect[1])) best = l;
  }
  return best?.id || "";
}

// The share of the target pane that your work keeps, when the width of the
// list is not known: the list gets the other 38%.
const DEFAULT_RATIO = 0.62;

// The split ratio that gives the list `listCols` columns of a pane that has
// `targetCols` columns. Your work keeps from 25% to 80% of the pane.
function splitRatio(listCols, targetCols) {
  if (!listCols || !targetCols) return DEFAULT_RATIO;
  return Math.max(0.25, Math.min(0.8, 1 - listCols / targetCols));
}

// ---------------------------------------------------------------------------
// The bridge connection
//
// lib/bridge.lua runs in Rex with `rex do` and talks to the list over a Unix
// socket that the list listens on. Both send one JSON object per line. The
// list sends requests: { id, method, params } calls a server method, and
// { id, block, method, params } calls a method of a block of that flavor. The
// bridge answers { id, result } or { id, error }, and sends the Rex events as
// { type, session_id, window_id }. Any process can run a connection: the
// list keeps one while it runs.
//
// `start(sock)` starts a bridge that connects to `sock`, and returns
// { stop(), exited }: `exited` resolves to { fail } when it ends, where
// `fail` says why the bridge cannot run at all (no `nc` with `-U`), or is ""
// for any other end.
// ---------------------------------------------------------------------------

// How long a request waits for its answer. Rex answers in some milliseconds:
// a request with no answer must not freeze a click.
const BRIDGE_TIMEOUT_MS = 3000;

// When the bridge stops (when the Rex server restarts, for example), the
// connection starts it again after this long.
const BRIDGE_RESTART_MS = 5000;

// `onChange()` runs when the bridge turns off for good, so the list can say
// why.
function bridgeConnection({ start, onChange = () => {}, timers = globalThis }) {
  const sock = socketPath();
  const pending = new Map();
  const listeners = [];
  let server = null;
  // The inode of the socket file that the server listens on.
  let listening = 0;
  let conn = null;
  let bridge = null;
  let nextId = 0;
  let restart = null;
  let closed = false;
  // Whether a bridge has connected in this process. Then nc works, and a
  // bridge that fails later met something that can pass: a Rex server that
  // restarts, or a socket that went.
  let reached = false;
  // Why the bridge cannot run, once it said so. "" while it can.
  let off = "";
  // Resolves open(): once the first bridge connected, ended, or took too
  // long. Until then the list cannot tell where it is.
  let opened = () => {};

  function launch() {
    restart = null;
    if (closed) return;
    if (socketGone()) {
      // Nobody can connect to a socket without its file: listen again.
      server.close();
      return listen(launch, () => {
        if (!closed) restart = timers.setTimeout(launch, BRIDGE_RESTART_MS);
      });
    }
    const started = start(sock);
    bridge = started;
    started.exited.then(({ fail = "" } = {}) => {
      if (bridge !== started) return;
      bridge = null;
      opened();
      conn?.destroy();
      if (closed) return;
      // Once a bridge connected, a fail is one more stop: try again later.
      if (fail && !reached) {
        // Without a usable nc, a new bridge would fail in the same way.
        off = fail;
        failPending(fail);
        return onChange();
      }
      restart = timers.setTimeout(launch, BRIDGE_RESTART_MS);
    });
  }

  const removeSocket = () => {
    try {
      fs.unlinkSync(sock);
    } catch {
      // Gone already.
    }
  };

  // Listens on `sock` with a new server, then runs `then()`, or `failed(err)`.
  function listen(then, failed) {
    // A socket of an old process with the same ID, or of an old server.
    removeSocket();
    server = net.createServer(onConnection);
    server.once("error", failed);
    server.listen(sock, () => {
      // Only you can connect to it.
      fs.chmodSync(sock, 0o600);
      listening = fs.statSync(sock).ino;
      then();
    });
  }

  // Whether the socket file of the server went. macOS deletes files in its
  // temp folder that nobody used for days, and a list can run that long.
  function socketGone() {
    try {
      return fs.statSync(sock).ino !== listening;
    } catch {
      return true;
    }
  }

  function onConnection(socket) {
    if (!bridge || conn) return socket.destroy();
    conn = socket;
    reached = true;
    opened();
    // The first line tells the bridge that nc reached the list.
    socket.write(`${JSON.stringify({ type: "welcome" })}\n`);
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("data", (data) => {
      buf += data;
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const msg = parseJson(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (msg) receive(msg);
      }
    });
    socket.on("error", () => {}); // "close" comes next
    socket.on("close", () => {
      if (conn !== socket) return;
      conn = null;
      failPending("the bridge stopped");
      // A bridge without its socket is of no use. Its end starts the next.
      bridge?.stop();
    });
  }

  function failPending(why) {
    for (const waiting of pending.values()) {
      timers.clearTimeout(waiting.timer);
      waiting.reject(new Error(why));
    }
    pending.clear();
  }

  function receive(msg) {
    const waiting = msg.id !== undefined && pending.get(msg.id);
    if (waiting) {
      pending.delete(msg.id);
      timers.clearTimeout(waiting.timer);
      if (msg.error !== undefined) waiting.reject(new Error(`${msg.error}`));
      else waiting.resolve(msg.result ?? null);
    } else if (msg.type) {
      for (const fn of listeners) fn(msg);
    }
  }

  // Fails at once while no bridge is connected: Rex is not there to ask.
  function send(request) {
    return new Promise((resolve, reject) => {
      if (!conn) return reject(new Error(off || "the bridge is not running"));
      const id = ++nextId;
      const timer = timers.setTimeout(() => {
        pending.delete(id);
        reject(new Error(`no answer from Rex to ${request.method}`));
      }, BRIDGE_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      conn.write(`${JSON.stringify({ id, ...request })}\n`);
    });
  }

  return {
    get up() {
      return !!conn;
    },
    get off() {
      return off;
    },
    // Listens on the socket and starts the bridge. Resolves once the bridge
    // has connected, has ended, or has had a few seconds to connect.
    open() {
      return new Promise((resolve) => {
        let wait = null;
        opened = () => {
          timers.clearTimeout(wait);
          resolve();
        };
        listen(
          () => {
            process.on("exit", removeSocket);
            wait = timers.setTimeout(opened, BRIDGE_TIMEOUT_MS);
            launch();
          },
          (err) => {
            // No socket, no bridge: the Rex features stay off.
            off = `cannot listen on ${sock}: ${err.message}`;
            onChange();
            opened();
          },
        );
      });
    },
    // Stops the bridge and removes the socket. Synchronous, so that it can
    // run when the process exits.
    close() {
      closed = true;
      timers.clearTimeout(restart);
      bridge?.stop();
      conn?.destroy();
      server?.close();
      removeSocket();
      process.off("exit", removeSocket);
      failPending("the bridge closed");
    },
    call: (method, params = {}) => send({ method, params }),
    blockCall: (block, method, params = {}) => send({ block, method, params }),
    subscribe(fn) {
      listeners.push(fn);
    },
  };
}

// ---------------------------------------------------------------------------
// The Rex port
//
// Everything the list knows about Rex, behind one interface:
//
//   start()             starts the way to Rex; resolves once Rex can be
//                       asked, or cannot
//   stop()              stops it
//   ownSession()        → the session of the list, or ""
//   showTab(tab)        shows { session_id, window_id }; → whether it did
//   noteWidth()         remembers the width of the list in the store
//   tell(pane, text)    types `text` into the terminal pane { session_id,
//                       block_id } and presses Enter; → whether it did
//   look(pane)          → that pane as the snapshot has it, looked at now;
//                       null when it is gone, undefined when Rex cannot say
//   snapshot()          → every session, tab and pane: { host_id, sessions:
//                       [{ session_id, label, active_window_id, windows:
//                       [{ window_id, label, number, focused_block_id,
//                       zoomed_block_id, blocks: [{ block_id, label, layer,
//                       rect, terminal, host_id, and for a terminal cwd, pid,
//                       agent, agent_pid, idle, title, columns }] }] }] }
//   open(beside, pane)  goes to the list when it runs, or else opens it as
//                       `pane` ({ command, cwd, env }) at the right edge of
//                       the tab of the pane `beside` (or of the pane you
//                       are in) and closes the husks; → "" or why not
//   followChanged()     following turned on or off: when it is on now, moves
//                       the list into the tab you are in now
//   canFollow           whether the list can follow you: not in no-Rex, nor
//                       when the bridge cannot run
//   off                 why the Rex features are off, or ""
//   tabRepos            in demo mode, the made-up repositories of every tab
//
// It also follows you: on a tab switch it moves the list to the right edge
// of the new tab, at the width you gave it, gives the focus back, and calls
// `onTab(windowId)`. And it takes you out of a tab where the list is alone.
// When the Program Status or the program of a pane changes, it calls
// `onPane({ session_id, block_id })`: a bridge older than that change says
// nothing, and the snapshots alone show it.
//
// Two adapters: rexPort reaches Rex through a bridge, and noRex answers with
// no tabs, no following, no width and no session. A Rex call that fails or
// gets no answer means "nothing happens": the port never throws.
// ---------------------------------------------------------------------------

const TERMINAL = "com.superlogical.terminal";
// A burst of layout changes is looked at once, this long after the last one.
const LEAVE_DEBOUNCE_MS = 200;
// After the list takes you out of a tab where it is alone, it waits this long
// before it does that again.
const LEAVE_COOLDOWN_MS = 1000;

// `bridge` is a bridge connection, or an in-memory bridge in the tests.
// `follow()` says whether the list follows you now: the config can change
// while the list runs.
function rexPort({ bridge, ownPane, store, follow = () => true, onTab = () => {}, onPane = () => {}, timers = globalThis }) {
  const call = (method, params) => bridge.call(method, params);
  // Rex events are handled one at a time, in order, as a Rex script would.
  let queue = Promise.resolve();
  const inTurn = (fn) => (queue = queue.then(fn).catch(() => {}));

  // The session view, the tab of the list and the active tab.
  async function where(sessionId) {
    const view = await call("session.view", { session_id: sessionId });
    const windows = listOf(view?.windows);
    return {
      view,
      windows,
      mine: windows.find((w) => blocksOf(w).includes(ownPane)),
      active: windows.find((w) => w.window_id === view?.active_window_id),
    };
  }

  // Where the list goes: after the pane `anchor`, at the width you gave it,
  // as a share of the columns of that pane. Following and --open both place
  // the list here, so it does not jump on the first tab switch.
  async function placeAfter(sessionId, anchor) {
    const size = await bridge.blockCall(TERMINAL, "size", { session_id: sessionId, block_id: anchor }).catch(() => null);
    const ratio = splitRatio(Number(store.recall("width", 0)) || 0, size?.columns);
    return { direction: "horizontal", side: "after", ratio: Number(ratio.toFixed(3)) };
  }

  // Move the list to the right edge of the tab `target`. Then give the focus
  // to the pane that had it in that tab: when the list had the focus, the
  // move takes the focus with the list.
  async function moveInto(sessionId, mine, target) {
    const anchor = rightEdge(target, ownPane);
    if (!anchor) return;
    const place = await placeAfter(sessionId, anchor);
    await call("session.move_block", { session_id: sessionId, block_id: ownPane, anchor_block_id: anchor, ...place });
    const back = target.focused_block_id;
    if (mine.focused_block_id === ownPane && back && back !== ownPane) {
      await call("session.focus_block", { session_id: sessionId, block_id: back });
    }
  }

  // The tabs you were in, most recent last.
  const visited = [];
  let pending = null;
  let leaving = false;

  async function onTabSwitch({ session_id: sessionId, window_id: windowId }) {
    const at = visited.indexOf(windowId);
    if (at >= 0) visited.splice(at, 1);
    visited.push(windowId);
    try {
      if (follow()) {
        const { mine, active } = await where(sessionId);
        if (mine && active && mine !== active) await moveInto(sessionId, mine, active);
      }
    } finally {
      onTab(windowId);
    }
  }

  // When the last of your panes in a tab exits, the list is alone in the
  // tab, and it keeps the tab open. Without the list, Rex closes the tab. So
  // the list takes you to the tab you were in before, or else to the tab
  // beside it. The list follows you, and Rex closes the empty tab. This
  // happens only when you are in that tab: in other cases, the list follows
  // you already.
  async function leaveIfAlone(sessionId) {
    if (leaving || !follow()) return;
    const { view, windows, mine } = await where(sessionId);
    if (!mine || blocksOf(mine).length !== 1 || view.active_window_id !== mine.window_id) return;
    const at = windows.indexOf(mine);
    const others = new Set(windows.filter((w) => w !== mine).map((w) => w.window_id));
    const next = visited.findLast((id) => others.has(id)) || windows[at - 1]?.window_id || windows[at + 1]?.window_id;
    if (!next) return;
    leaving = true;
    timers.setTimeout(() => (leaving = false), LEAVE_COOLDOWN_MS);
    await call("session.focus_window", { session_id: sessionId, window_id: next });
  }

  bridge.subscribe((ev) => {
    if (ev.type === "active_window_changed") return inTurn(() => onTabSwitch(ev));
    if (ev.type === "program_status_changed" || ev.type === "process_changed") return onPane({ session_id: ev.session_id, block_id: ev.block_id });
    if (ev.type === "session_view_changed" && follow()) {
      // A burst of changes: look one time, after the burst.
      timers.clearTimeout(pending);
      pending = timers.setTimeout(() => inTurn(() => leaveIfAlone(ev.session_id)), LEAVE_DEBOUNCE_MS);
    }
  });

  // The pane keeps its ID when its tab moves to another session, so ask for
  // its session each time.
  async function ownSession() {
    for (const { session_id: id } of listOf((await call("session.list", {}))?.sessions)) {
      const { mine } = await where(id);
      if (mine) return id;
    }
    return "";
  }

  // A tab of the session of the list: move the list into the tab first, and
  // then show the tab, so you never see the tab without the list. A tab of
  // another session: ask the Rex app that shows the list to go to it. When
  // no app shows the list, a tab of another session stays as it is: a
  // change there can move the view of somebody else.
  async function showTab(tab) {
    const own = await ownSession();
    if (!own) return false;
    if (tab.session_id === own) {
      const { windows, mine } = await where(own);
      const target = windows.find((w) => w.window_id === tab.window_id);
      if (!target) return false;
      if (follow() && mine && mine !== target) await moveInto(own, mine, target);
      // The move can make the tab active already. This makes sure of it.
      await call("session.focus_window", { session_id: own, window_id: tab.window_id });
      return true;
    }
    const app = listOf((await call("client.list", {}))?.clients).find(
      (c) => c.info?.kind === "app" && c.connection_state !== "lost" && listOf(c.session_ids).includes(own),
    );
    if (!app) return false;
    // Like `rex -C APP do session.select`: it needs Remote Control in the app.
    await call("client.perform", {
      client_id: app.client_id,
      action: "session.select",
      args: { session_id: tab.session_id, window_id: tab.window_id },
    });
    return true;
  }

  // Following just turned on: the list goes to the tab you are in, as on a
  // tab switch, so you need not switch tabs to see it. Turned off, the list
  // stays where it is.
  async function followChanged() {
    if (!follow()) return;
    const own = await ownSession();
    if (!own) return;
    const { mine, active } = await where(own);
    if (mine && active && mine !== active) await moveInto(own, mine, active);
  }

  // The width of the list when it shares its tab, and its tab is not zoomed.
  // A list alone in a tab, or zoomed, is as wide as the tab, and that is not
  // the width you want. Only a list that a Rex app shows has a real width: a
  // terminal that no app shows has 80 columns.
  async function noteWidth() {
    const own = await ownSession();
    if (!own) return;
    const { mine } = await where(own);
    if (!mine || blocksOf(mine).length < 2 || mine.zoomed_block_id) return;
    const size = await bridge.blockCall(TERMINAL, "size", { session_id: own, block_id: ownPane });
    if (size?.columns && listOf(size.desired).length) store.remember("width", size.columns);
  }

  // Open the list beside the pane `beside`, in a new pane: `pane` gives its
  // command, folder and environment. → "" when it opened, else why not.
  async function open(beside, pane) {
    const views = await viewsOf(listOf((await call("session.list", {}))?.sessions));
    // Asked from no pane: the pane you are in, in the first session.
    if (!beside) {
      const first = views[0];
      beside = listOf(first?.windows).find((tab) => tab.window_id === first.active_window_id)?.focused_block_id || "";
    }
    const at = views.flatMap((view) => listOf(view.windows).map((tab) => ({ view, tab }))).find(({ tab }) => blocksOf(tab).includes(beside));
    if (!at) return "cannot find a Rex pane to open the list beside";
    const sessionId = at.view.session_id;
    const { live, husks } = await listsIn(at.view);
    if (live) {
      // The list runs already: go to it. Its tab becomes the active tab.
      try {
        await call("session.focus_block", { session_id: sessionId, block_id: live });
      } catch (err) {
        return `Rex did not go to the list: ${err.message}`;
      }
      return "";
    }
    const anchor = rightEdge(at.tab) || beside;
    const place = await placeAfter(sessionId, anchor);
    const layout = { block: { flavor: TERMINAL_FLAVOR, label: TITLE, options: pane } };
    try {
      await call("session.new_split", { session_id: sessionId, anchor_id: anchor, ...place, focus: true, layout });
    } catch (err) {
      return `Rex did not open the list: ${err.message}`;
    }
    // A list from before a restart goes, now that a live one runs.
    for (const husk of husks) await call("block.close", { session_id: sessionId, block_id: husk }).catch(() => {});
    return "";
  }

  // The panes of a session with the label of the list: the live list, if
  // one runs, and the husks. After a restart of the Rex server, Rex brings
  // back the pane of the list as a shell with the same label. Rex gives the
  // script that node runs, so a pane that runs command-center.js is the list.
  async function listsIn(view) {
    const labelled = listOf(view.windows).flatMap((tab) => listOf(tab.layers).flatMap((l) => listOf(l.blocks))).filter((b) => b.label === TITLE);
    const scripts = await Promise.all(
      labelled.map((b) =>
        bridge
          .blockCall(TERMINAL, "process", { session_id: view.session_id, block_id: b.block_id })
          .then((p) => p?.foreground?.script || "")
          .catch(() => ""),
      ),
    );
    const live = labelled.find((b, i) => /(^|[/\\])command-center\.js$/.test(scripts[i]))?.block_id || "";
    return { live, husks: labelled.map((b) => b.block_id).filter((id) => id !== live) };
  }

  // The views of `sessions`, without those that Rex cannot read.
  async function viewsOf(sessions) {
    const views = await Promise.all(
      sessions.map((s) =>
        call("session.view", { session_id: s.session_id }).then(
          (view) => ({ ...view, session_id: s.session_id }),
          () => null,
        ),
      ),
    );
    return views.filter(Boolean);
  }

  // Every session, tab and pane. Each pane takes four calls, so the calls go
  // out together: Rex answers each in some milliseconds.
  async function snapshot() {
    const [list, status] = await Promise.all([call("session.list", {}), call("server.status", {}).catch(() => null)]);
    const sessions = await Promise.all(listOf(list?.sessions).map((s) => sessionOf(s).catch(() => null)));
    // A session that closed while the snapshot was taken is left out.
    return { host_id: status?.host_id, sessions: sessions.filter(Boolean) };
  }

  async function sessionOf(s) {
    const view = await call("session.view", { session_id: s.session_id });
    const windows = listOf(view?.windows).map(async (w, i) => {
      const blocks = listOf(w.layers).flatMap((layer) => {
        const where = rectsOf(layer.layout);
        // The pane you are in: the focused pane of the active tab.
        const here = (b) => w.window_id === view?.active_window_id && w.focused_block_id === b.block_id;
        return listOf(layer.blocks).map((b) => blockOf(s.session_id, b, layer.kind, where.get(b.block_id), here(b)));
      });
      return {
        window_id: w.window_id,
        label: w.label || "",
        number: i + 1,
        focused_block_id: w.focused_block_id,
        zoomed_block_id: w.zoomed_block_id,
        blocks: await Promise.all(blocks),
      };
    });
    return {
      session_id: s.session_id,
      label: s.label || "",
      active_window_id: view?.active_window_id,
      windows: await Promise.all(windows),
    };
  }

  // A block, and for a terminal its folder, its program and agent, whether
  // the agent is idle (see agentIdle), its title and its width. `here` says
  // that you are in the pane. A call that fails leaves its fields empty.
  async function blockOf(sessionId, b, layer, rect, here) {
    const block = { block_id: b.block_id, label: b.label || "", layer, rect, terminal: b.creator_name === TERMINAL, host_id: b.host_id };
    if (!block.terminal) return block;
    const ask = (method) => bridge.blockCall(TERMINAL, method, { session_id: sessionId, block_id: b.block_id }).catch(() => null);
    const [p, status, title, size] = await Promise.all(["process", "program_status", "title", "size"].map(ask));
    const fg = p?.foreground;
    return {
      ...block,
      cwd: fg?.cwd || "",
      pid: fg?.pid,
      ...agentOf(fg, status),
      idle: agentIdle({ foreground: fg, status, focused: here }),
      title: title?.title || "",
      columns: size?.columns,
    };
  }

  // The terminal `pane` ({ session_id, block_id }) as the snapshot has it,
  // looked at now, with `session_id`, `window_id` and `focused`; null when
  // it or its session is gone. Throws when Rex cannot say.
  async function look(pane) {
    const view = await call("session.view", { session_id: pane.session_id }).catch(async (err) => {
      const sessions = listOf((await call("session.list", {}))?.sessions);
      if (sessions.some((s) => s.session_id === pane.session_id)) throw err;
      return null;
    });
    for (const w of listOf(view?.windows)) {
      for (const layer of listOf(w.layers)) {
        const b = listOf(layer.blocks).find((x) => x.block_id === pane.block_id);
        if (!b) continue;
        const focused = w.focused_block_id === b.block_id;
        const here = focused && w.window_id === view?.active_window_id;
        const block = await blockOf(pane.session_id, b, layer.kind, rectsOf(layer.layout).get(b.block_id), here);
        return block.terminal ? { ...block, session_id: pane.session_id, window_id: w.window_id, focused } : null;
      }
    }
    return null;
  }

  // Type `text` into the terminal `pane` ({ session_id, block_id }) and press
  // Enter: a paste, which Rex wraps in bracketed-paste markers when the
  // program asked for them, then the Enter key. → whether Rex took both.
  async function tell(pane, text) {
    const to = { session_id: pane.session_id, block_id: pane.block_id };
    await call("block.event", { ...to, event: { type: "paste", payload: { text } } });
    await call("block.event", { ...to, event: { type: "key", payload: { key: "enter" } } });
    return true;
  }

  // Each answer of the port: what it gives when Rex fails it.
  const safely = (fn, fallback) => (...args) => fn(...args).catch(() => fallback);
  return {
    start: () => bridge.open(),
    stop: () => bridge.close(),
    get off() {
      return bridge.off;
    },
    get canFollow() {
      return !bridge.off;
    },
    ownSession: safely(ownSession, ""),
    // In turn with the tab switches, so that it never moves the list at the
    // same time as one.
    followChanged: () => inTurn(followChanged),
    showTab: safely(showTab, false),
    noteWidth: safely(noteWidth, undefined),
    tell: safely(tell, false),
    look: safely(look, undefined),
    // When Rex cannot be asked, the list is as it is outside Rex.
    snapshot: safely(snapshot, { sessions: [] }),
    open: (beside, pane) => open(beside, pane).catch((err) => `cannot reach Rex: ${err.message}`),
  };
}

// Program names that count as agents.
const AGENTS = new Set(["claude", "codex", "gemini", "opencode", "aider", "amp", "goose", "cursor-agent", "copilot", "crush", "qwen", "droid", "kiro-cli", "agy"]);

// Names of apps in Program Status records (OSC 7501), as agent names.
// Antigravity's app name is the likely one: it was not seen on a live pane.
const AGENT_APPS = { "claude-code": "claude", "codex-cli": "codex", "gemini-cli": "gemini", "antigravity-cli": "agy" };

// The last part of a path.
function baseName(path) {
  return String(path || "").split(/[/\\]/).pop();
}

// The agent of a pane, as { agent, agent_pid }: from its newest Program
// Status record of an agent, or else from the name of the program in front
// (`fg`, from the terminal's `process`). An agent says what it does in its
// record, so the record wins over a name. `agent` is "" when no agent runs.
function agentOf(fg, status) {
  let best = null;
  for (const rec of listOf(status?.records)) {
    const app = rec.effective_app || rec.app;
    const name = AGENT_APPS[app] || app;
    if (AGENTS.has(name) && (!best || String(rec.updated_at || "") > String(best.rec.updated_at || ""))) best = { rec, name };
  }
  if (best) return { agent: best.name, agent_pid: best.rec.owner?.pid };
  // A login shell has a "-" before its name. An agent can run under a
  // name of its version, so its path counts too.
  for (const name of [baseName(fg?.argv0).replace(/^-/, ""), baseName(fg?.invoked_path), fg?.name || ""]) {
    if (AGENTS.has(name)) return { agent: name, agent_pid: fg.pid };
  }
  return { agent: "", agent_pid: undefined };
}

// The states of a Program Status record in which an agent waits for a prompt.
const IDLE_STATES = new Set(["idle", "done"]);

// Whether the list can type into an agent's pane now: the root Program
// Status record (the one without an `id`: the agent itself, not a subagent)
// is an agent's, says idle or done, and was reported by the program in front
// (`foreground`, from the terminal's `process`). A done record can outlive
// its agent, so the pid must match. Working, blocked, error, no record or a
// pid that does not match mean "not now": an Enter into a blocked agent
// would answer its question. So does a pane that you are in (`focused`),
// where an Enter would send what you were typing.
function agentIdle({ foreground, status, focused }) {
  if (focused || !foreground?.pid) return false;
  const root = listOf(status?.records).find((rec) => !rec.id);
  const app = root?.effective_app || root?.app;
  if (!root || !AGENTS.has(AGENT_APPS[app] || app)) return false;
  return IDLE_STATES.has(root.state) && root.owner?.pid === foreground.pid;
}

// The rectangle of each block in a layout tree, as fractions of the tab.
function rectsOf(node, out = new Map()) {
  if (!node || typeof node !== "object") return out;
  if (node.block_id) out.set(node.block_id, node.rect);
  if (node.split) {
    rectsOf(node.split.before, out);
    rectsOf(node.split.after, out);
  }
  return out;
}

// No-Rex: what answers for the Rex port in demo mode, outside Rex, and when
// the bridge cannot run. `tabRepos` are the repositories that every tab
// works on: demo's made-up one.
function noRex({ tabRepos } = {}) {
  return {
    start: async () => {},
    stop() {},
    off: "",
    canFollow: false,
    tabRepos,
    ownSession: async () => "",
    followChanged: async () => {},
    showTab: async () => false,
    noteWidth: async () => {},
    tell: async () => false,
    look: async () => undefined,
    snapshot: async () => ({ sessions: [] }),
  };
}

// The Rex port of a process with settings `s`: no-Rex in demo mode, which
// must not touch your tabs, and outside a Rex pane; else the port through a
// bridge in the session of the list. `onChange()` runs when the Rex features
// turn off.
function rexFor(s, { store, follow, onTab, onPane, onChange, start = startBridge(s) }) {
  if (s.demo) return noRex({ tabRepos: DEMO_TAB_REPOS });
  if (!s.ownPane) return noRex();
  return rexPort({ bridge: bridgeConnection({ start, onChange }), ownPane: s.ownPane, store, follow, onTab, onPane });
}

// A list from Rex. Lua has one kind of table, so an empty list comes through
// the bridge as {}.
function listOf(value) {
  return Array.isArray(value) ? value : [];
}

const BRIDGE_LUA = join(__dirname, "lib", "bridge.lua");

// A `start` for a bridge connection: runs lib/bridge.lua with `rex do`, in
// the session of the pane `s.ownPane` when there is one. The bridge prints
// { fail } on its way out when it cannot run nc.
function startBridge(s) {
  return (sock) => {
    const session = s.ownPane ? ["-s", s.ownPane] : [];
    const child = spawn(s.rex, ["do", ...session, BRIDGE_LUA, `sock=${sock}`], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.setEncoding("utf8");
    // Only the last lines matter.
    child.stdout.on("data", (data) => (out = (out + data).slice(-4096)));
    const exited = new Promise((resolve) => {
      child.on("error", () => resolve({ fail: "" })); // no rex: try again later
      child.on("close", () => {
        const fail = out.split("\n").map(parseJson).findLast((m) => m?.fail)?.fail;
        resolve({ fail: fail || "" });
      });
    });
    return { stop: () => child.kill(), exited };
  };
}

// A socket path of this process in the OS temp folder: macOS allows only
// 104 characters in a socket path, and a home folder can be deep.
let sockets = 0;
function socketPath() {
  sockets += 1;
  return join(tmpdir(), `command-center-${process.pid}-${sockets}.sock`);
}

// ---------------------------------------------------------------------------
// Tabs
//
// A click on a PR also takes you to the tab that works on it, if there is
// one: a tab with a pane whose checkout has the branch of the PR, in a clone
// of its repository. rex-github-tabs finds the PR of a tab in the same way,
// so you go to the tab named after the PR that you clicked.
// ---------------------------------------------------------------------------

const TRANSCRIPT_TAIL_BYTES = 256 * 1024;

// The output of a command, or "" when it fails: here a failure only means
// "not this one".
async function output(cmd, args) {
  const r = await run(cmd, args, { encoding: "utf8", timeout: 5000, maxBuffer: 16 << 20 });
  return r.error ? "" : r.stdout;
}

// The real folder of a Claude Code agent. Claude Code can move a session into
// a worktree (`claude --worktree`, or its EnterWorktree tool), but its process
// stays in the folder where it started. So Rex reports that folder, usually
// the main checkout on main. The transcript of the session has the real
// folder in each entry. Claude Code writes the session ID of each process to
// ~/.claude/sessions/<pid>.json. "" when the script cannot read it.
function claudeCwd(block) {
  if (block.agent !== "claude" || !block.agent_pid) return "";
  let id = "";
  let launch = "";
  try {
    const meta = JSON.parse(readFileSync(join(settings.claudeDir, "sessions", `${block.agent_pid}.json`), "utf8"));
    id = meta.sessionId || "";
    launch = meta.cwd || "";
  } catch {
    return "";
  }
  if (!/^[\w-]+$/.test(id)) return "";
  const projects = join(settings.claudeDir, "projects");
  let file = launch ? join(projects, launch.replace(/[^a-zA-Z0-9]/g, "-"), `${id}.jsonl`) : "";
  if (!file || !fs.existsSync(file)) {
    file = "";
    try {
      // Look the ID up in all project folders.
      for (const dir of fs.readdirSync(projects)) {
        const f = join(projects, dir, `${id}.jsonl`);
        if (fs.existsSync(f)) {
          file = f;
          break;
        }
      }
    } catch {
      return "";
    }
  }
  if (!file) return "";

  let fd;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString("utf8").split("\n");
    if (len < size) lines.shift(); // the first line is not complete
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"cwd"')) continue;
      try {
        const cwd = JSON.parse(lines[i]).cwd;
        // Do not use a worktree that was removed.
        if (typeof cwd === "string" && cwd && fs.existsSync(cwd)) return cwd;
      } catch {
        // A line that Claude Code still writes. Try the line before it.
      }
    }
  } catch {
    // A transcript that the script cannot read: use the folder from Rex.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return "";
}

// "owner/name" of a GitHub remote, in lowercase, from each URL form:
// git@github.com:owner/name.git, https://github.com/owner/name, ssh://...
function remoteRepo(url) {
  const m = /[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : "";
}

// The branch of the checkout in `dir` under its two names: its own name, and
// the name it was pushed as, which is the name the PR knows (the branch
// `worktree/fix-x` pushed as `feat/fix-x`). Also the repositories of its
// remotes. HEAD is detached during a rebase, which is when an agent fixes the
// conflicts of a PR, but git records the branch of the rebase, so that one
// counts.
async function checkout(dir) {
  const [head, config] = await Promise.all([
    output("git", ["-C", dir, "rev-parse", "--absolute-git-dir", "--abbrev-ref", "HEAD"]),
    output("git", ["-C", dir, "config", "--get-regexp", "^(remote\\..*\\.url|branch\\..*\\.merge)$"]),
  ]);
  const [gitDir = "", ref = ""] = head.trim().split(/\r?\n/);
  let branch = ref === "HEAD" ? "" : ref;
  for (const f of ref === "HEAD" ? ["rebase-merge/head-name", "rebase-apply/head-name"] : []) {
    try {
      const name = readFileSync(join(gitDir, f), "utf8").trim();
      if (name.startsWith("refs/heads/")) branch = name.slice("refs/heads/".length);
    } catch {
      // Not this kind of rebase, or no rebase.
    }
  }
  const repos = [];
  const branches = branch ? [branch] : [];
  for (const line of config.split(/\r?\n/)) {
    const [key = "", value = ""] = line.trim().split(/\s+/);
    if (/^remote\..*\.url$/.test(key)) repos.push(remoteRepo(value));
    else if (branch && key === `branch.${branch}.merge` && value.startsWith("refs/heads/")) {
      branches.push(value.slice("refs/heads/".length));
    }
  }
  return { branches, repos: repos.filter(Boolean) };
}

// Every terminal pane of every session, with its tab and session.
function panesOf(snap) {
  const panes = [];
  for (const s of snap.sessions || []) {
    for (const w of s.windows || []) {
      for (const b of w.blocks || []) {
        if (!b.terminal) continue;
        panes.push({
          ...b,
          session_id: s.session_id,
          window_id: w.window_id,
          focused: w.focused_block_id === b.block_id,
          // A pane on another host has a folder that is not on this machine.
          remote: !!(snap.host_id && b.host_id && b.host_id !== snap.host_id),
        });
      }
    }
  }
  return panes;
}

// `panes` with what the checkout of each one has: { pane, branches, repos }.
// The list itself has none. Panes in one checkout share one look at it.
function withCheckouts(panes) {
  const looks = new Map();
  return Promise.all(
    panes.map(async (pane) => {
      const dir = pane.block_id !== settings.ownPane && !pane.remote && (claudeCwd(pane) || pane.cwd);
      if (!dir) return { pane, branches: [], repos: [] };
      if (!looks.has(dir)) looks.set(dir, checkout(dir));
      return { pane, ...(await looks.get(dir)) };
    }),
  );
}

// Whether the checkout of a pane works on `pr`: it has the branch of the PR,
// in a clone of the repository of the PR or of the fork that has the branch.
function worksOn({ branches, repos }, pr) {
  if (!pr?.branch || !branches.includes(pr.branch)) return false;
  const wanted = [pr.repo, pr.headRepo].filter(Boolean).map((r) => r.toLowerCase());
  return repos.some((r) => wanted.includes(r));
}

// The session of the list in `snap`, as the Rex port finds it, or null.
async function ownSessionIn(snap) {
  const id = await rex.ownSession();
  return (snap.sessions || []).find((s) => s.session_id === id) || null;
}

// The tab that works on `pr`, as { session_id, window_id }, or null when no
// tab does, or when you are in it already. A session is a workspace of its
// own, so a tab of the session of the list wins over a tab of another
// session. In one session, a tab where an agent has the branch wins over a
// tab where only a shell has it. Then the first tab wins.
async function tabFor(pr) {
  if (!pr?.branch) return null;
  const snap = await rex.snapshot();
  const mine = await ownSessionIn(snap);
  const matches = (await withCheckouts(panesOf(snap))).filter((l) => worksOn(l, pr)).map((l) => l.pane);
  if (mine && matches.some((p) => p.window_id === mine.active_window_id)) return null;
  const rank = (p) => (p.session_id === mine?.session_id ? 0 : 2) + (p.agent ? 0 : 1);
  const best = matches.sort((a, b) => rank(a) - rank(b))[0];
  return best ? { session_id: best.session_id, window_id: best.window_id } : null;
}

// The PR of the list in pane state `s` that the tab `windowId` works on
// (without an ID, the tab you are in), or null. The selected PR stays when
// the tab works on it, as it does when you went there with a click.
// Otherwise the PR of the focused pane comes first, then the PR of an agent,
// then the PR of any pane.
async function prOfTab(windowId, s = ui) {
  const snap = await rex.snapshot();
  const id = windowId || (await ownSessionIn(snap))?.active_window_id;
  const looks = await withCheckouts(panesOf(snap).filter((p) => p.window_id === id));
  const prs = s.items;
  const selected = prs[s.selected];
  if (looks.some((l) => worksOn(l, selected))) return selected;
  const rank = (l) => (l.pane.focused ? 0 : l.pane.agent ? 1 : 2);
  for (const l of looks.sort((a, b) => rank(a) - rank(b))) {
    const pr = prs.find((p) => worksOn(l, p));
    if (pr) return pr;
  }
  return null;
}

// Select the PR of the tab that you went to, if it has one. Only the latest
// lookup acts, and none acts after you moved the selection yourself during
// the lookup.
let tabSync = 0;

async function selectTabPr(windowId, s = ui) {
  const sync = ++tabSync;
  const before = s.selectedUrl;
  const pr = await prOfTab(windowId, s);
  if (!pr || sync !== tabSync || s.selectedUrl !== before) return;
  // By URL: a refresh during the lookup gives new PR objects, and a PR the
  // list no longer shows leaves the selection where it is.
  selectUrl(pr.url, s);
  draw();
}

// Go to the tab that works on `pr`, if a tab does. The lookup takes some git
// calls, and only the latest one acts. So when you click down the list, you
// go to the tab of the PR where you stopped.
let tabLookup = 0;

async function goToTab(pr) {
  const lookup = ++tabLookup;
  const tab = await tabFor(pr);
  if (!tab || lookup !== tabLookup) return;
  await rex.showTab(tab);
}

// Note the width of the list in the store, when the resizes stop.
let widthTimer = null;

function noteWidth() {
  clearTimeout(widthTimer);
  widthTimer = setTimeout(() => rex.noteWidth(), 500);
}

// ---------------------------------------------------------------------------
// Agent messages
//
// With notify_agents on, the list tells the agents that work on your PRs
// what happened to them: it types one line, the fact and the PR's URL, into
// each agent pane of its own session whose checkout works on the PR, and
// presses Enter. Only an idle agent whose pane you are not in is told (see
// agentIdle). The line holds no PR title, so a title cannot slip
// instructions to an agent.
// ---------------------------------------------------------------------------

const MESSAGE_FROM = "[command-center]";

// Tell the agents what changed in the PRs that the search of pane state `s`
// found, when notify_agents is on. Off, the notifier forgets them, so turning
// it on starts from a baseline. No-Rex has no panes: nobody is told.
// → a promise that ends when the messages went out.
function tellAgents(s) {
  if (!s.cfg.notify_agents) return s.notifier?.reset();
  s.notifier ??= agentNotifier({
    panes: agentPanes,
    look: (pane) => rex.look(pane),
    tell: (pane, text) => rex.tell(pane, text),
    say: (line) => flash(line, s),
    changed: () => draw(),
  });
  return s.notifier.refresh([...s.prs, ...(s.unlisted || [])]);
}

// The status or the program of the pane { session_id, block_id } changed:
// a message that waits for its agent may go out, or be dropped, now.
function onPaneChanged(pane, s = ui) {
  return s.notifier?.paneChanged(pane);
}

// The agent panes of the list's session, with their checkouts. Only agents:
// a shell's checkout is not looked at.
async function agentPanes() {
  const snap = await rex.snapshot();
  const mine = await ownSessionIn(snap);
  if (!mine) return [];
  return withCheckouts(panesOf({ ...snap, sessions: [mine] }).filter((p) => p.agent));
}

// A message waits this long for its agent to be idle, then it is dropped: a
// message that arrives late says something stale, and an agent that reports
// no status (Codex without a hook) is never idle.
const PENDING_MS = 30 * 60000;

// The notifier compares each refresh of your PRs (the `query` section) with
// the one before it, and tells the agents what changed. A message for an
// agent that is not idle, or whose pane you are in, waits for it: a pending
// message.
//
//   refresh(prs)   takes the PRs of a refresh; → a promise that ends when
//                  their messages went out or wait. The first refresh, and
//                  the first after reset(), only records where the PRs are.
//                  It also tries the pending messages again.
//   retry()        tries the pending messages again; → a promise that ends
//                  when that is done
//   paneChanged(pane)  tries the pending messages of the pane { session_id,
//                  block_id } again, with no snapshot: its status or its
//                  program changed
//   pending(url)   → whether a message for the PR with `url` waits
//   reset()        forgets the PRs and the pending messages: notify_agents
//                  turned off
//
// `panes()` → the agent panes of the list's session with their checkouts,
// as [{ pane, branches, repos }] (see withCheckouts). `look(pane)` → that
// pane { session_id, block_id } as the snapshot has it, looked at now, null
// when it is gone, or undefined when Rex cannot say. `tell(pane, text)`
// types the line through the Rex port, → whether it did. `say(line)` puts a
// line on the message line, and `changed()` says that a PR's pending mark
// may have changed. The notifier asks Rex nothing itself.
function agentNotifier({ panes, look, tell, say, changed = () => {}, timers = globalThis }) {
  // What each PR was at its last refresh, by URL: { open, conflict }.
  // `conflict` is undefined while GitHub has not calculated it. null until
  // the first refresh. A PR that a refresh does not find keeps what it was.
  let seen = null;
  // The pending messages, oldest first: { pane, pid, m, timer }. `pid` is
  // the program in front of the pane when the message was queued: another
  // one there means that the agent exited.
  let queue = [];
  // Rounds of sending go one at a time, in order.
  let sending = Promise.resolve();
  const inTurn = (fn) => (sending = sending.then(fn).catch(() => {}));

  // What `pr` is now: a conflict counts only once GitHub has calculated it.
  // So a conflict is told again only after a refresh that knew it cleared.
  function stateOf(pr, was) {
    const known = hasConflicts(pr) || pr.mergeable !== "UNKNOWN";
    return { open: pr.state === "OPEN", conflict: known ? hasConflicts(pr) : was?.conflict };
  }

  // What changed for `pr` since the last refresh (`was`, now `is`): a
  // message, or null.
  function change(pr, was, is) {
    const name = `PR ${pr.repo}#${pr.number}`;
    if (was?.open && pr.state === "MERGED") return { pr, what: "merged", text: `${MESSAGE_FROM} ${name} was merged. ${pr.url}` };
    if (is.open && is.conflict && was?.conflict === false) {
      return { pr, what: "has merge conflicts", text: `${MESSAGE_FROM} ${name} has merge conflicts with ${pr.base}. ${pr.url}` };
    }
    return null;
  }

  const samePane = (a, b) => a.session_id === b.session_id && a.block_id === b.block_id;
  const about = (m) => `${m.pr.repo}#${m.pr.number} ${m.what}`;

  // Take `entry` off the queue: its PR's row may lose the pending mark.
  function unqueue(entry) {
    queue = queue.filter((e) => e !== entry);
    timers.clearTimeout(entry.timer);
    changed();
  }

  function drop(entry, why) {
    if (!queue.includes(entry)) return;
    unqueue(entry);
    say(`Dropped a message for ${about(entry.m)}: ${why}`);
  }

  // Queue each message for each agent pane that works on its PR.
  async function enqueue(messages) {
    const looks = await panes();
    for (const m of messages) {
      for (const { pane } of looks.filter((l) => l.pane.agent && worksOn(l, m.pr))) {
        const to = { session_id: pane.session_id, block_id: pane.block_id };
        const entry = { pane: to, pid: pane.pid, m };
        entry.timer = timers.setTimeout(() => drop(entry, `its agent was not idle for ${PENDING_MS / 60000} minutes`), PENDING_MS);
        queue.push(entry);
      }
    }
    changed();
  }

  // Try the pending messages of each pane (or only of `only`): a pane that
  // is gone, or whose agent exited, loses them; an idle agent, looked at
  // right now, gets the oldest one. It gets the next one when it is idle
  // again: after an Enter it works.
  async function deliver(only) {
    const told = new Map();
    // The oldest message of each pane.
    const heads = [];
    for (const e of queue) if (!heads.some((h) => samePane(h.pane, e.pane)) && (!only || samePane(only, e.pane))) heads.push(e);
    for (const entry of heads) {
      const fresh = await look(entry.pane);
      if (fresh === undefined || !queue.includes(entry)) continue;
      const ofPane = queue.filter((e) => samePane(e.pane, entry.pane));
      if (fresh === null) ofPane.forEach((e) => drop(e, "its pane closed"));
      else if (!fresh.agent || fresh.pid !== entry.pid) ofPane.forEach((e) => drop(e, "its agent exited"));
      else if (fresh.idle) {
        unqueue(entry);
        if (await tell(entry.pane, entry.m.text)) told.set(about(entry.m), (told.get(about(entry.m)) || 0) + 1);
      }
    }
    const said = [...told].map(([what, n]) => `Told ${n} agent${n === 1 ? "" : "s"}: ${what}`);
    if (said.length) say(said.join(". "));
  }

  return {
    refresh(prs) {
      const first = !seen;
      seen ??= new Map();
      const messages = [];
      for (const pr of prs) {
        if (pr.section !== "mine" || !pr.url) continue;
        const was = seen.get(pr.url);
        const is = stateOf(pr, was);
        const m = !first && change(pr, was, is);
        if (m) messages.push(m);
        seen.set(pr.url, is);
      }
      if (messages.length) inTurn(() => enqueue(messages));
      return queue.length || messages.length ? inTurn(() => deliver()) : sending;
    },
    retry() {
      return queue.length ? inTurn(() => deliver()) : sending;
    },
    paneChanged(pane) {
      return queue.some((e) => samePane(e.pane, pane)) ? inTurn(() => deliver(pane)) : sending;
    },
    pending: (url) => queue.some((e) => e.m.pr.url === url),
    reset() {
      seen = null;
      for (const e of queue) timers.clearTimeout(e.timer);
      if (queue.length) changed();
      queue = [];
    },
  };
}

// ---------------------------------------------------------------------------
// The pane
//
// The pane draws and answers keys through its current view (ui.view). The
// pane keeps what every view shares: the selection, scrolling, the question
// or message on the bottom line, the help panel, refreshing on a timer, and
// following you between tabs. A view is an object with these parts, each
// given the pane state `s`:
//
//   name                 its key in the store (view.json) and in s.loads
//   header(s)            { title, count, note } for the top line
//   rows(lines, s, w)    the visible lines of the list, styled, `w` wide
//   empty(s, w)          the lines in place of the list when it has none
//   detail(item)         the details of the selected item ("" for none)
//   spans(item, detail)  optional: the parts of the detail ({ from, to,
//                        paint }) in a style of their own (see paintLines);
//                        the rest is dim
//   hint(s)              the keys on the bottom line
//   help(s)              { keys, mouse, tables } for the help panel: its own
//                        keys and mouse actions, and tables of [title, rows]
//   keys                 { key: (s) => … } for the keys the pane leaves to it
//   escape(s)            optional: Esc in the list. True when the view used
//                        it (to clear a filter); else Esc closes the list
//   open(item)           ⏎, o and a double-click
//   click(item)          a click on an item, after it is selected
//   start(s)             when the pane starts, before the first load
//   show(s)              it became the view on screen: when the pane starts
//                        and on `i`. It loads what it shows when that is
//                        older than refresh_seconds (refreshIfStale(s))
//   load(s)              fetch the view's data into `s`; rejects on failure
//   fetchedAt(s)         optional: when the data that it shows was fetched,
//                        0 for none. It says how old the data is, in the
//                        header and to refreshIfStale(). Without it, the
//                        view's last load (loadOf)
//   error(s)             optional: why the last load of the data that it
//                        shows failed, "" when it did not. Without it, the
//                        error of the view's last load (loadOf)
//   ready(s)             after its first load that worked
//   tab(s, windowId)     you went to another tab, while it is on screen
//   layout(s, now)       { items, lines, selected, selectedUrl,
//                        nextExpiryAt }: the items in the order of the
//                        list, the lines that show them (a line with an
//                        `index` shows items[index]), the selection, and
//                        when an item leaves the list (0 for never)
//
// Items have a `url`, which keeps the selection on its item.
//
// Each view loads on its own: s.loads[name] says whether its data loaded,
// is loading or failed, and when it last loaded (see loadOf). The timer
// refreshes only the view on screen, and `r` always loads. `i` and a tab
// switch load what the view shows only when it is older than
// refresh_seconds, and otherwise show it as it is (see refreshIfStale).
// ---------------------------------------------------------------------------

const ui = {
  cfg: DEFAULTS,
  // The current view: what the pane shows and how its keys answer.
  view: null,
  // The load status of each view, by its name: see loadOf().
  loads: {},
  // The selection and scrolling of the view that is not on screen, by its
  // name, so that `i` twice comes back to the same place.
  places: {},
  // The PR view's data: the PRs of the searches, and how many they found
  // beyond the 50 of each search.
  prs: [],
  hidden: 0,
  // The merged PRs that the search found only for agent messages: see
  // unlistedMerged().
  unlisted: [],
  // The issues view's data: the cache of each repository that it loaded, by
  // its name in tabRepos: { group, fetchedAt }, `group` the port's group of
  // the repository, or null when it has issues off or is not on GitHub.
  // Kept while the list runs: see tabIssues().
  issueCache: {},
  // The issues view's filters of each set of tab repositories, by their
  // JSON: see issueFilter(). Kept while the list runs, not saved.
  issueFilters: {},
  // Why the last load of the issues of each set of tab repositories failed,
  // by their JSON, while it did not load since: see issueView.error().
  issueErrors: {},
  // A text field on the bottom line that takes every key, while it is open:
  // see openField().
  field: null,
  // A picker over the list that takes every key, while it is open: see
  // openPicker().
  picker: null,
  // A question that waits for an answer: { prompt, choices, danger }.
  confirm: null,
  // Counts the keys and clicks, so a question that waited for GitHub knows
  // whether you did something else meanwhile.
  input: 0,
  // Your choice of `F`: true follows you, false stays in the tab, and null,
  // before you first press `F`, leaves it to the config. See following().
  follow: null,
  // The PR view's scope: "all", or "repo": only the PRs of the repositories
  // of the tab you are in.
  scope: "all",
  // The repositories of the tab you are in, in lower case. null until the
  // list has looked. `tabMoved` says that you went to another tab after
  // they were looked up, so they may be another tab's.
  tabRepos: null,
  tabMoved: false,
  // The clock, in milliseconds: when data was fetched and how old it is.
  now: () => Date.now(),
  // The help panel (`h`) is open, scrolled this many lines down.
  help: false,
  helpScroll: 0,
  // The selectable items of the view, in the order of the list, and the
  // lines that show them: a line with an `index` shows items[index].
  items: [],
  lines: [],
  selected: 0,
  selectedUrl: "",
  scroll: 0,
  flash: "",
  flashTimer: null,
  refreshTimer: null,
  // Lays the list out again when the next item (a merged PR) leaves it.
  expiryTimer: null,
  // Tells your agents what happened to their PRs: see tellAgents().
  notifier: null,
};

// Resolves once the Rex port can tell where the list is: see runPane().
let rexReady = Promise.resolve();

// ---------------------------------------------------------------------------
// The PR view
//
// What the pane shows of your pull requests, and the keys that act on them.
// Each part takes the pane state `s`; "The pane" above says what a view is.
// ---------------------------------------------------------------------------

const prView = {
  name: "prs",
  header(s) {
    // Each search returns its first 50 PRs. Say so when it found more, so a
    // short list is not read as all of your work.
    const { loaded } = loadOf(s, prView);
    const more = loaded && s.hidden ? ` +${s.hidden} more` : "";
    return {
      title: "Pull requests",
      count: loaded ? ` ${s.items.length}${more}` : "",
      note: scopeLabel(s.scope, s.tabRepos),
    };
  },
  detail: detailLine,
  keys: {
    m: () => startAction("merge"),
    M: () => startAction("admin"),
    a: () => startAction("approve"),
    f: () => toggleScope(),
    i: (s) => switchView(s),
  },
  open: (pr) => openInBrowser(pr, github.open),
  click: (pr) => goToTab(pr),
  // The scope you chose last time. In "repo" scope, look up the
  // repositories of the tab once Rex can tell.
  start(s) {
    s.scope = store.recall("scope", "all") === "repo" ? "repo" : "all";
    if (s.scope === "repo") rexReady.then(() => syncTabRepos());
  },
  show: (s) => refreshIfStale(s),
  async load(s) {
    ({ prs: s.prs, hidden: s.hidden, unlisted: s.unlisted = [] } = await github.search(s.cfg));
    // The list does not wait for the messages.
    tellAgents(s);
  },
  // The list starts on the PR of the tab you are in.
  ready(s) {
    rexReady.then(() => selectTabPr(undefined, s));
  },
  // In "repo" scope, show the PRs of the new tab first, then select the PR
  // of the tab. Nothing when you went to another tab meanwhile: the lookup
  // of that tab selects its PR.
  async tab(s, windowId) {
    if (s.scope === "repo" && !(await syncTabRepos(windowId, s))) return;
    return selectTabPr(windowId, s);
  },
  layout(s, now) {
    const v = listView(s.prs, { cfg: s.cfg, scope: s.scope, tabRepos: s.tabRepos, now, selectedUrl: s.selectedUrl, selected: s.selected });
    return { items: v.ordered, lines: v.lines, selected: v.selected, selectedUrl: v.selectedUrl, nextExpiryAt: v.nextExpiryAt };
  },
  hint: (s) => `h help  ↑↓ move  ⏎ open  m merge  M admin  a approve  f ${s.scope === "repo" ? "all" : "this repo"}  i issues  r refresh  q quit`,
  rows: (lines, s, w) => bodyLines(lines, columns(s.items, w, (url) => !!s.notifier?.pending(url)), w, s.selected),
  empty(s, w) {
    const { loaded, error } = loadOf(s, prView);
    if (!loaded && !error) return [`  ${dim("Loading pull requests…")}`];
    if (!loaded) return [`  ${red(fit(error, w - 2))}`, `  ${dim("r to retry")}`];
    if (s.prs.length) return [`  No pull requests in ${fit(scopeLabel(s.scope, s.tabRepos), w - 21)}`, `  ${dim("f shows all")}`];
    return [`  No pull requests match`, `  ${dim(fit(s.cfg.query, w - 2))}`];
  },
  help: (s) => ({
    keys: PR_HELP_KEYS,
    mouse: PR_HELP_MOUSE,
    tables: [
      ["Marks", helpMarks(s)],
      ["Now", helpNow(s)],
    ],
  }),
};

// ---------------------------------------------------------------------------
// The issues view
//
// The open issues of the repositories of the tab you are in, read-only. It
// keeps the tab's repositories current itself: it looks them up when it
// shows and on each tab switch. Their issues come from the cache of each
// repository (s.issueCache) at once, and load again when they are older
// than refresh_seconds, or not in the cache. While some repository of the
// tab is not in the cache, it shows that it loads; it never shows the issues
// of another tab.
// ---------------------------------------------------------------------------

const issueView = {
  name: "issues",
  header(s) {
    const groups = tabIssues(s);
    // Each repository gives its newest 100 open issues. Say how many more
    // it has, so a full list is not read as all of them.
    const more = groups ? groups.reduce((n, g) => n + Math.max(0, g.total - g.issues.length), 0) : 0;
    const { search, labels } = knownRepos(s) ? issueFilter(s) : { search: "", labels: [] };
    const repos = reposLabel(groups?.length ? groups.map((g) => g.repo) : knownRepos(s) || []);
    const shown = !!groups;
    return {
      title: "Issues",
      count: shown ? ` ${s.items.length}${more ? ` +${more} more` : ""}` : "",
      note: [repos, labels.join(", "), search && `"${search}"`].filter(Boolean).join(" · "),
    };
  },
  detail: issueDetail,
  // The labels end the detail line.
  spans: (issue, detail) => labelSpans(issue.labels, detail.length - labelNames(issue).length),
  keys: {
    i: (s) => switchView(s),
    "/": (s) => searchIssues(s),
    l: (s) => pickLabels(s),
  },
  // Esc clears the search first, and closes the list only when there is none.
  escape(s) {
    const filter = issueFilter(s);
    if (!filter.search) return false;
    filter.search = "";
    refilter(s);
    return true;
  },
  open: (issue) => openInBrowser(issue, github.openIssue),
  // A click only selects: an issue has no tab.
  click() {},
  start() {},
  show: (s) => rexReady.then(() => issuesOfTab(s)),
  // Load the issues of the tab's repositories into the cache, each with the
  // time it was fetched. Nothing while they are not known: the repositories
  // in tabRepos may be the last tab's. An `r` then stays asked, and the
  // lookup loads them when it ends (see issuesOfTab).
  async load(s) {
    const repos = knownRepos(s);
    if (!repos) return;
    loadOf(s, issueView).asked = false;
    if (!repos.length) return;
    const key = JSON.stringify(repos);
    s.issueErrors ??= {};
    let groups;
    try {
      groups = await github.issues(repos);
    } catch (err) {
      s.issueErrors[key] = err.message;
      throw err;
    }
    delete s.issueErrors[key];
    const fetchedAt = nowOf(s);
    s.issueCache ??= {};
    for (const repo of repos) s.issueCache[repo] = { group: groups.find((g) => g.asked === repo) || null, fetchedAt };
  },
  // The oldest of the tab's repositories in the cache, or 0 while one is
  // missing, or when the tab has none.
  fetchedAt(s) {
    const repos = knownRepos(s);
    if (!repos?.length || !tabIssues(s)) return 0;
    return Math.min(...repos.map((repo) => s.issueCache[repo].fetchedAt));
  },
  // Each set of tab repositories has its own: a tab shows no error of
  // another tab's load. None while the repositories are not known.
  error(s) {
    const repos = knownRepos(s);
    return (repos && s.issueErrors?.[JSON.stringify(repos)]) || "";
  },
  ready() {},
  tab: (s, windowId) => issuesOfTab(s, windowId),
  // The label filter keeps only the labels that the repositories have, so a
  // label that the next repo does not have is dropped.
  layout(s) {
    const cached = tabIssues(s);
    const groups = cached || [];
    const filter = issueFilter(s);
    if (cached) {
      const known = new Set(labelCounts(groups).map((l) => l.name));
      filter.labels = filter.labels.filter((name) => known.has(name));
    }
    const { search, labels } = filter;
    return { ...issueLayout(groups, { search, labels, selectedUrl: s.selectedUrl, selected: s.selected }), nextExpiryAt: 0 };
  },
  hint: () => "h help  ↑↓ move  ⏎ open  / search  l labels  i PRs  r refresh  q quit",
  rows: (lines, s, w) => issueRows(lines, issueColumns(s.items, w), w, s.selected),
  empty(s, w) {
    if (!knownRepos(s)) return [`  ${dim("Finding the repo of this tab…")}`];
    if (!s.tabRepos.length) return [`  No repo in this tab · ${dim("i back to PRs")}`];
    const { loading } = loadOf(s, issueView);
    const error = issueView.error(s);
    const groups = tabIssues(s);
    if (!groups) {
      if (loading || !error) return [`  ${dim("Loading issues…")}`];
      return [`  ${red(fit(error, w - 2))}`, `  ${dim("r to retry")}`];
    }
    if (!groups.length) {
      return [`  No issues on GitHub for ${fit(reposLabel(s.tabRepos), w - 26)}`, `  ${dim(fit("issues are turned off, or the repo is not on GitHub", w - 2))}`];
    }
    const { search, labels } = issueFilter(s);
    if ((search || labels.length) && groups.some((g) => g.issues.length)) {
      const what = [search && `"${search}"`, labels.join(", ")].filter(Boolean).join(" · ");
      const how = [search && "Esc clears the search", labels.length && "l changes the labels"].filter(Boolean).join(" · ");
      return [`  ${fit(`No issues match ${what}`, w - 2)}`, `  ${dim(fit(how, w - 2))}`];
    }
    return [`  No open issues in ${fit(reposLabel(groups.map((g) => g.repo)), w - 20)}`];
  },
  help: (s) => ({
    keys: ISSUE_HELP_KEYS,
    mouse: ISSUE_HELP_MOUSE,
    tables: [["Now", issueHelpNow(s)]],
  }),
};

// The views, in the order that `i` goes through them.
const VIEWS = [prView, issueView];

ui.view = prView;

// The repositories of the tab you are in, or null while they are not known:
// before the first lookup, and after you went to another tab until the
// lookup of that tab ends.
function knownRepos(s) {
  return s.tabMoved ? null : s.tabRepos;
}

// The groups of issues of the tab's repositories, from the cache, in the
// order of the tab: those with issues on. null while the repositories are
// not known, or one of them is not in the cache.
function tabIssues(s) {
  const repos = knownRepos(s);
  if (!repos || !repos.every((repo) => s.issueCache?.[repo])) return null;
  return repos.map((repo) => s.issueCache[repo].group).filter(Boolean);
}

// The filters of the issues view for the repositories `repos` of a tab:
// { search, labels }. Each set of tab repositories has its own, so a tab you
// come back to shows the filters you left it with.
function issueFilter(s, repos = s.tabRepos) {
  s.issueFilters ??= {};
  return (s.issueFilters[JSON.stringify(repos || [])] ??= { search: "", labels: [] });
}

// Lay the list out again for a filter that changed. The selection stays on
// its issue while the issue still shows, and goes to the first one when not.
function refilter(s) {
  const url = s.selectedUrl;
  relayout(s);
  if (s.items.length && s.selectedUrl !== url) select(0, s);
}

// `/`: the search field, with the search of the tab's repositories in it.
// The list filters on every key.
function searchIssues(s) {
  const filter = issueFilter(s);
  openField(s, {
    prompt: "/",
    hint: "⏎ keep  Esc clear",
    text: filter.search,
    change(text) {
      filter.search = text;
      refilter(s);
    },
  });
}

// `l`: the label picker, with the labels of the tab's repositories and the
// label filter on. ⏎ applies what you chose.
function pickLabels(s) {
  const filter = issueFilter(s);
  openPicker(s, {
    title: "Labels",
    options: labelCounts(tabIssues(s) || []),
    on: filter.labels,
    empty: "No labels in this repo",
    apply(labels) {
      filter.labels = labels;
      refilter(s);
    },
  });
}

// The repositories, as the header says them: the first, and how many more.
function reposLabel(repos) {
  if (!repos.length) return "";
  return repos.length > 1 ? `${repos[0]} +${repos.length - 1}` : repos[0];
}

// Look up the repositories of a tab, then, if the issues view is still on
// screen, show their issues from the cache, and load them when they are
// older than refresh_seconds or not in it, or when you pressed `r` during
// the lookup. Nothing when you went to another tab meanwhile: the lookup of
// that tab does it.
async function issuesOfTab(s, windowId) {
  const latest = await syncTabRepos(windowId, s);
  if (!latest || s.view !== issueView) return;
  return loadOf(s, issueView).asked ? refresh(s) : refreshIfStale(s);
}

// The time on the clock of pane state `s`, in milliseconds.
function nowOf(s) {
  return s.now ? s.now() : Date.now();
}

// The load status of `view` in pane state `s`: whether its data loaded,
// is loading, or failed with `error`, and when it last loaded. `again` asks
// for another load when the one that runs ends. `asked` says that you
// pressed `r`: the issues view cannot load while it looks up the tab's
// repositories, so it loads when the lookup ends while `asked` is set, and
// clears it when it loads.
function loadOf(s, view = s.view) {
  s.loads ??= {};
  s.loads[view.name] ??= { loaded: false, loading: false, error: "", fetchedAt: 0, again: false, asked: false };
  return s.loads[view.name];
}

// `i`: show the next view, where you left it, and load it. The pane opens
// in the view you showed last.
function switchView(s = ui) {
  const next = VIEWS[(VIEWS.indexOf(s.view) + 1) % VIEWS.length];
  s.places ??= {};
  s.places[s.view.name] = { selected: s.selected, selectedUrl: s.selectedUrl, scroll: s.scroll };
  ({ selected: s.selected = 0, selectedUrl: s.selectedUrl = "", scroll: s.scroll = 0 } = s.places[next.name] || {});
  s.view = next;
  store.remember("view", next.name);
  relayout(s);
  flash(next === issueView ? "Showing issues" : "Showing pull requests", s);
  return next.show(s);
}

// ⏎, o and a double-click: show `item` in the browser with `send`, one of
// the port's open methods.
function openInBrowser(item, send) {
  flash(`Opening #${item.number} in your browser…`);
  send(item).catch((err) => flash(err.notSent ? err.message : `Could not open #${item.number}: ${err.message}`));
}

function select(index, s = ui) {
  const { items } = s;
  if (!items.length) return;
  s.selected = Math.max(0, Math.min(items.length - 1, index));
  s.selectedUrl = items[s.selected].url;
}

function flash(message, s = ui) {
  s.flash = message;
  clearTimeout(s.flashTimer);
  s.flashTimer = setTimeout(() => {
    s.flash = "";
    draw();
  }, 3000);
  draw();
}

// Select the PR with `url`, if the list shows it.
function selectUrl(url, s = ui) {
  const at = s.items.findIndex((pr) => pr.url === url);
  if (at >= 0) select(at, s);
}

// Lay the list out again with the view's layout, and lay it out again when
// the view says that an item leaves the list (a merged PR).
function relayout(s = ui) {
  const now = Date.now();
  const layout = s.view.layout(s, now);
  ({ items: s.items, lines: s.lines, selected: s.selected, selectedUrl: s.selectedUrl } = layout);
  clearTimeout(s.expiryTimer);
  if (layout.nextExpiryAt) {
    s.expiryTimer = setTimeout(() => {
      relayout(s);
      draw();
    }, layout.nextExpiryAt - now + 50);
  }
}

// Load `view` (the view on screen), and set the timer that loads the view on
// screen next. A refresh asked for while one of the same view runs runs when
// it ends, so the list shows what a merge changed. A load that ends after
// you went to the other view sets no timer: that view's own load does.
async function refresh(s = ui, view = s.view) {
  const load = loadOf(s, view);
  if (load.loading) {
    load.again = true;
    return;
  }
  load.again = false;
  if (view === s.view) clearTimeout(s.refreshTimer);
  const first = !load.loaded;
  s.cfg = loadConfig();
  load.loading = true;
  draw();
  try {
    await view.load(s);
    load.error = "";
    load.loaded = true;
    load.fetchedAt = nowOf(s);
  } catch (err) {
    // Keep the last list: a short network problem must not empty the list.
    load.error = err.message;
  }
  load.loading = false;
  relayout(s);
  draw();
  if (first && load.loaded) view.ready(s);
  if (load.again) return refresh(s, view);
  if (view !== s.view) return;
  // When the data on screen is another than this load's (the issues of a
  // tab you went to meanwhile), it gets old on its own time.
  setRefreshTimer(s, staleIn(s) || s.cfg.refresh_seconds * 1000);
}

// Show the view on screen as it is when its data is younger than
// refresh_seconds, and set the timer to load it when it gets older. Load it
// now when it is older, or has none.
function refreshIfStale(s = ui) {
  const wait = staleIn(s);
  if (!wait) return refresh(s);
  setRefreshTimer(s, wait);
}

function setRefreshTimer(s, ms) {
  clearTimeout(s.refreshTimer);
  s.refreshTimer = setTimeout(() => refresh(s), ms);
}

// When the data that the view on screen shows was fetched (see the view's
// fetchedAt), 0 for none.
function fetchedAtOf(s) {
  return s.view.fetchedAt ? s.view.fetchedAt(s) : loadOf(s).fetchedAt;
}

// The milliseconds until the data on screen is older than refresh_seconds:
// 0 when it is, or when there is none.
function staleIn(s) {
  const fetchedAt = fetchedAtOf(s);
  return fetchedAt ? Math.max(0, fetchedAt + s.cfg.refresh_seconds * 1000 - nowOf(s)) : 0;
}

// What the header adds while the list follows you.
const FOLLOW_MARK = " · following";

// The top line: the view's title, count and note, and whether the list
// follows you, on the left; on the right whether the data is loading, failed
// or how old it is.
function header(w, s = ui) {
  const { title, count, note } = s.view.header(s);
  const mark = rex.canFollow && following(s) ? FOLLOW_MARK : "";
  const left = ` ${title}${count}${note ? ` · ${note}` : ""}${mark}`;
  const load = loadOf(s);
  const error = s.view.error ? s.view.error(s) : load.error;
  const fetchedAt = fetchedAtOf(s);
  let status = "";
  let paint = dim;
  if (load.loading) {
    status = "refreshing…";
    paint = yellow;
  } else if (error) {
    status = `⚠ ${error}`;
    paint = red;
  } else if (rex.off) {
    // The list works without the bridge, but does not follow you or find
    // the tab of a PR. Say so, and why.
    status = `⚠ Rex features off: ${rex.off}`;
    paint = yellow;
  } else if (fetchedAt) {
    status = `updated ${clock(fetchedAt)}`;
  }
  status = fit(status, w - width(left) - 2);
  const gap = " ".repeat(Math.max(1, w - width(left) - width(status)));
  return ` ${bold(title)}${dim(count)}${note ? dim(` · ${note}`) : ""}${dim(mark)}${gap}${paint(status)}`;
}

// Whether `line` shows an item, which you can select.
function isRow(line) {
  return Number.isInteger(line?.index);
}

// Keep the selected item on the screen, and the headings above it with it
// when it is the first item under them.
function scrollTo(selLine, height, s) {
  const heading = (line) => line && !isRow(line) && line.kind !== "gap";
  let top = selLine;
  while (top > 0 && heading(s.lines[top - 1])) top -= 1;
  if (top < s.scroll) s.scroll = top;
  if (selLine >= s.scroll + height) s.scroll = selLine - height + 1;
  s.scroll = Math.max(0, Math.min(s.scroll, s.lines.length - height));
}

// The lines of the list, `height` of them at most: the picker, the help
// panel, the view's rows, or what the view says when it has none.
function body(w, height, s = ui) {
  if (s.picker) return pickerLines(w, height, s);
  if (s.help) {
    const lines = helpLines(w, s);
    s.helpScroll = Math.max(0, Math.min(s.helpScroll, lines.length - height));
    return lines.slice(s.helpScroll, s.helpScroll + height);
  }
  if (!s.lines.length) return s.view.empty(s, w);
  const selLine = s.lines.findIndex((l) => isRow(l) && l.index === s.selected);
  scrollTo(selLine, height, s);
  return s.view.rows(s.lines.slice(s.scroll, s.scroll + height), s, w);
}

// ---------------------------------------------------------------------------
// Picker
//
// A list of options over the list, the way the help panel shows, to turn
// some of them on: [x] for on, with a count beside each. It takes every key
// while it is open.
// ---------------------------------------------------------------------------

// `options` are [{ name, count, color }], where a colour draws the name as a
// label (see stylesOf); `on` the names on at first; `empty` what
// it says with no options. ⏎ calls `apply(names)` with the names on, in the
// order of `options`.
function openPicker(s, { title, options, on = [], empty, apply }) {
  s.picker = { title, options, on: [...on], empty, apply, at: 0, scroll: 0 };
}

// The picker, `height` lines at most: its title, then the options around
// the selected one.
function pickerLines(w, height, s) {
  const p = s.picker;
  const lines = [` ${bold(p.title.toUpperCase())}`];
  if (!p.options.length) return [...lines, `  ${dim(p.empty)}`];
  const rows = Math.max(1, height - 1);
  if (p.at < p.scroll) p.scroll = p.at;
  if (p.at >= p.scroll + rows) p.scroll = p.at - rows + 1;
  p.scroll = Math.max(0, Math.min(p.scroll, p.options.length - rows));
  const countWidth = Math.max(...p.options.map((o) => String(o.count).length));
  // At least 0: the narrowest pane leaves no room for the names.
  const nameWidth = Math.max(0, Math.min(Math.max(...p.options.map((o) => width(o.name))), w - 10 - countWidth));
  p.options.slice(p.scroll, p.scroll + rows).forEach((o, i) => {
    const mark = p.on.includes(o.name) ? "[x]" : "[ ]";
    const name = fit(o.name, nameWidth);
    const painted = paintLines([name], o.name, [{ from: 0, to: o.name.length, paint: (text) => label(text, o.color) }], (text) => text)[0];
    const row = `  ${mark} ${painted}${" ".repeat(nameWidth - width(name))}  ${String(o.count).padStart(countWidth)}`;
    lines.push(p.scroll + i === p.at ? inverse(row) : row);
  });
  return lines;
}

// A key while the picker is open: the moves and the wheel move, space turns
// the selected option on or off, ⏎ applies, Esc closes it as it was. Other
// keys do nothing.
function pickerKey(key, s) {
  const p = s.picker;
  const page = Math.max(1, listHeight(s) - 2);
  const wheel = wheelOf(key);
  if (typeof key === "object" && !wheel) return;
  const step = { up: -1, k: -1, down: 1, j: 1, pageup: -page, pagedown: page, home: -Infinity, g: -Infinity, end: Infinity, G: Infinity }[wheel || key];
  if (step) {
    p.at = Math.max(0, Math.min(p.options.length - 1, p.at + step));
  } else if (key === " " && p.options.length) {
    const { name } = p.options[p.at];
    p.on = p.on.includes(name) ? p.on.filter((n) => n !== name) : [...p.on, name];
  } else if (key === "\r") {
    s.picker = null;
    p.apply(p.options.map((o) => o.name).filter((name) => p.on.includes(name)));
  } else if (key === "esc") {
    s.picker = null;
  }
}

// ---------------------------------------------------------------------------
// Help
//
// `h` or `?` shows every key, mouse action and mark in place of the list,
// and what the list does now. The marks come from the tables that draw
// them, so the help cannot show a mark that the list does not use.
// ---------------------------------------------------------------------------

// The keys and the mouse of every view. The view's own keys go between the
// moves and the rest.
const HELP_MOVE_KEYS = [
  ["↑ ↓  k j", "Move the selection"],
  ["PgUp PgDn", "Move one page"],
  ["g G  Home End", "Go to the top or the bottom"],
];

const HELP_PANE_KEYS = [
  ["r", "Refresh now"],
  ["F", "Follow you from tab to tab, or stay in this tab"],
  ["h  ?", "Show or hide this help"],
  ["q  Esc", "Close the list"],
];

const HELP_PANE_MOUSE = [["Wheel", "Move the selection"]];

const PR_HELP_KEYS = [
  ["⏎  o", "Open the selected PR in your browser"],
  ["m", "Merge the selected PR: s squash, c merge commit, r rebase"],
  ["M", "Merge as admin, past the branch rules, when GitHub lets you"],
  ["a", "Approve the selected PR (asks y). Only PRs by other people"],
  ["f", "Show only the PRs of the repo of this tab, or all PRs"],
  ["i", "Show the open issues of the repo of this tab"],
];

const PR_HELP_MOUSE = [
  ["Click", "Select a PR, and go to the tab that works on it"],
  ["Double-click", "Open the PR in your browser"],
];

const ISSUE_HELP_KEYS = [
  ["⏎  o", "Open the selected issue in your browser"],
  ["/", "Search the titles and numbers of the loaded issues: ⏎ keeps, Esc clears"],
  ["l", "Filter by labels: space turns one on or off, ⏎ applies; an issue needs all"],
  ["Esc", "Clear the search, if there is one (else close the list)"],
  ["i", "Show your pull requests"],
];

const ISSUE_HELP_MOUSE = [
  ["Click", "Select an issue"],
  ["Double-click", "Open the issue in your browser"],
];

// What the issues view does now.
function issueHelpNow(s) {
  const repos = s.tabRepos?.length ? reposLabel(s.tabRepos) : "";
  return [
    ["Shows", repos ? `the open issues of ${repos} (i for PRs)` : "no repo in this tab (i for PRs)"],
    ["Loads", "the newest 100 open issues of each repo, newest first"],
    ["Refresh", `every ${s.cfg.refresh_seconds} seconds, and on i or a tab switch when older`],
    followHelp(s),
    ["Config", settings.configPath.replace(settings.home, "~")],
  ];
}

function helpMarks(s) {
  return [
    [REVIEW_MARKS.APPROVED, "Approved"],
    [REVIEW_MARKS.CHANGES_REQUESTED, "A reviewer requested changes"],
    [CI_MARKS.pass, "The checks passed"],
    [CI_MARKS.fail, "A check failed"],
    [CI_MARKS.pending, "Checks still run"],
    [CONFLICT_MARK, "Merge conflicts (in place of the checks)"],
    [COMMENTS_MARK, "Review threads that nobody resolved"],
    [MERGED_MARK, `Merged in the last ${s.cfg.merged_minutes} minutes`],
    ...(s.cfg.notify_agents ? [[PENDING_MARK, "A message waits for an agent on the PR to be idle"]] : []),
    ["dim", "A draft PR"],
  ];
}

// Whether the list follows you now, for the help of either view.
function followHelp(s) {
  if (!rex.canFollow) return ["Follow", "off: following needs Rex"];
  return ["Follow", following(s) ? "moves to the tab you go to (F stays)" : "stays in its tab (F follows)"];
}

// What the list does now, from the configuration and the scope.
function helpNow(s) {
  const cfg = s.cfg;
  return [
    ["Shows", s.scope === "repo" ? `the PRs of ${scopeLabel("repo", s.tabRepos)} (f for all)` : "all PRs (f for this repo)"],
    ["Your PRs", cfg.query],
    ["Reviews", cfg.review_query || "off (review_query = \"\")"],
    ["Merge", `${cfg.merge_method} is offered first`],
    ["Refresh", `every ${cfg.refresh_seconds} seconds`],
    followHelp(s),
    ["Agents", cfg.notify_agents ? "idle agents on a PR's branch hear of merges and conflicts" : "off (notify_agents = true turns it on)"],
    ["Config", settings.configPath.replace(settings.home, "~")],
  ];
}

// The lines of the help panel, `w` cells wide: the keys and the mouse of the
// pane with those of the view, then the view's own tables.
function helpLines(w, s = ui) {
  const lines = [];
  const table = (title, rows) => {
    if (lines.length) lines.push("");
    lines.push(` ${bold(title.toUpperCase())}`);
    const keyWidth = Math.max(...rows.map(([k]) => width(k)));
    for (const [k, text] of rows) {
      const room = w - 4 - keyWidth;
      lines.push(`  ${pad(k, keyWidth)}  ${room > 0 ? dim(fit(text, room)) : ""}`);
    }
  };
  const help = s.view.help(s);
  table("Keys", [...HELP_MOVE_KEYS, ...help.keys, ...HELP_PANE_KEYS]);
  table("Mouse", [...help.mouse, ...HELP_PANE_MOUSE]);
  for (const [title, rows] of help.tables) table(title, rows);
  return lines;
}
// The screen row (from 1, as mouse reports count) of the first list line:
// below the header and the blank line under it.
const BODY_ROW = 3;
// The most lines that the details of the selected PR, and a question or a
// message, take under the list. Each takes only the lines it needs; the
// hint is always one line.
const DETAIL_LINES = 2;
const MESSAGE_LINES = 3;

// One cell less than the full width: a line that fills the last column
// wraps in a terminal that gives an emoji another width than this script.
function screenWidth() {
  return Math.max(10, (process.stdout.columns || 80) - 1);
}

// The lines under the list, styled: the view's details of the selected
// item, then the question, the message or the hint.
function footer(w, s = ui) {
  const room = w - 1;
  const item = s.lines.length ? s.items[s.selected] : null;
  const detail = s.view.detail(item);
  const spans = item && s.view.spans ? s.view.spans(item, detail) : [];
  const lines = paintLines(wrap(detail, room, DETAIL_LINES, " · "), detail, spans, dim).map((l) => ` ${l}`);
  if (s.confirm) {
    const paint = s.confirm.danger ? red : yellow;
    lines.push(...wrap(s.confirm.prompt, room, MESSAGE_LINES, " · ").map((l) => ` ${paint(l)}`));
  } else if (s.field) {
    lines.push(` ${fieldLine(s.field, room)}`);
  } else if (s.flash) {
    lines.push(...wrap(s.flash, room, MESSAGE_LINES).map((l) => ` ${dim(l)}`));
  } else {
    const hint = s.picker ? "↑↓ move  space on/off  ⏎ apply  Esc cancel" : s.help ? "↑↓ scroll  any other key closes the help" : s.view.hint(s);
    lines.push(` ${dim(fit(hint, room))}`);
  }
  return lines;
}

// The text field: its prompt, the end of its text that fits, a cursor, and
// its keys when they fit too.
function fieldLine({ prompt, text, hint }, room) {
  const keys = `  ${hint}`;
  const space = room - width(prompt) - 1; // the cursor takes a cell
  const showKeys = width(text) + width(keys) <= space;
  let shown = text;
  while (width(shown) > Math.max(0, space)) shown = [...shown].slice(1).join("");
  return `${prompt}${shown}${inverse(" ")}${showKeys ? dim(keys) : ""}`;
}

// How many rows the list has now: the screen without the header, the blank
// line under it and the footer. At least one.
function listHeight(s = ui, footerLines = footer(screenWidth(), s).length) {
  return Math.max(1, (process.stdout.rows || 24) - 2 - footerLines);
}

function draw() {
  if (!process.stdout.isTTY) return;
  const w = screenWidth();
  const bottom = footer(w);
  const height = listHeight(ui, bottom.length);
  const lines = [header(w), "", ...body(w, height)]; // the list starts on BODY_ROW
  while (lines.length < height + 2) lines.push("");
  lines.length = height + 2;
  lines.push(...bottom);
  process.stdout.write(`\x1b[H${lines.map((l) => `${l}\x1b[K`).join("\r\n")}\x1b[J`);
}

function openSelected(s = ui) {
  const item = s.items[s.selected];
  if (item) s.view.open(item);
}

// ---------------------------------------------------------------------------
// This repo or all
//
// `f` switches between all PRs and the PRs of the repositories of the tab
// you are in: the repositories of the remotes of each checkout in the tab.
// When you go to another tab, the list looks again. A tab with no checkout
// shows all PRs, and the header says so. The list remembers the choice in
// the store.
// ---------------------------------------------------------------------------

// The PRs that the list shows. In "repo" scope, a PR counts when its
// repository, or the fork with its branch, is one of `repos` (lower case).
// When `repos` is empty or not known yet, all PRs count.
function inScope(prs, scope, repos) {
  if (scope !== "repo" || !repos?.length) return prs;
  return prs.filter((pr) => [pr.repo, pr.headRepo].some((r) => r && repos.includes(r.toLowerCase())));
}

// What the header says about the scope. "" for all PRs.
function scopeLabel(scope, repos) {
  if (scope !== "repo") return "";
  if (!repos) return "finding the repo of this tab…";
  if (!repos.length) return "no repo in this tab, showing all";
  return repos.length > 1 ? `${repos[0]} +${repos.length - 1}` : repos[0];
}

// The repositories of the checkouts in tab `windowId` (without an ID, the
// tab you are in), in lower case, those of the focused pane first. [] when
// no pane of the tab is in a git checkout.
async function reposOfTab(windowId) {
  if (rex.tabRepos) return rex.tabRepos;
  const snap = await rex.snapshot();
  const id = windowId || (await ownSessionIn(snap))?.active_window_id;
  const looks = await withCheckouts(panesOf(snap).filter((p) => p.window_id === id));
  looks.sort((a, b) => Number(b.pane.focused) - Number(a.pane.focused));
  return [...new Set(looks.flatMap((l) => l.repos))];
}

// Look up the repositories of a tab and lay the list out for them. Only the
// latest lookup acts, so a fast walk through the tabs ends on the last one.
// Resolves to whether this lookup was the latest.
let repoSync = 0;

async function syncTabRepos(windowId, s = ui) {
  const sync = ++repoSync;
  const repos = await reposOfTab(windowId);
  if (sync !== repoSync) return false;
  s.tabRepos = repos;
  s.tabMoved = false;
  relayout(s);
  draw();
  return true;
}

// A tab switch: the view decides what it means for the list. The tab's
// repositories may be the last tab's until a lookup of this one ends, so the
// list lays out without the issues of the last tab; and a lookup that runs
// is of the last tab: it no longer acts.
function onTab(windowId, s = ui) {
  // You may have left the pane of an agent that a message waits for.
  s.notifier?.retry();
  s.tabMoved = true;
  repoSync += 1;
  relayout(s);
  return s.view.tab(s, windowId);
}

// Whether the list follows you now: your choice of `F`, else the config's
// `follow`. The config is read again on each refresh, so a choice of `F` must
// win, or the next refresh would undo it.
function following(s = ui) {
  return s.follow ?? s.cfg.follow;
}

// The choice of `F` that you made last time, if any.
function startFollowing(s = ui) {
  const choice = store.recall("follow", null);
  s.follow = typeof choice === "boolean" ? choice : null;
}

// `F`, in any view. Turned on, the list goes to the tab you are in now;
// turned off, it stays where it is. Without the bridge, nothing follows.
function toggleFollow(s = ui) {
  if (!rex.canFollow) return flash("Following needs Rex", s);
  s.follow = !following(s);
  store.remember("follow", s.follow);
  rex.followChanged();
  const said = s.follow ? "Following on: the list moves to the tab you go to" : "Following off: the list stays in this tab";
  flash(said, s);
}

async function toggleScope() {
  ui.scope = ui.scope === "repo" ? "all" : "repo";
  store.remember("scope", ui.scope);
  if (ui.scope === "all") {
    relayout();
    return flash("Showing all PRs");
  }
  ui.tabRepos = null;
  relayout();
  draw();
  await syncTabRepos();
  flash(ui.tabRepos?.length ? `Showing the PRs of ${scopeLabel("repo", ui.tabRepos)}` : "No repo in this tab: showing all PRs");
}

// ---------------------------------------------------------------------------
// Actions
//
// `m` merges the selected PR, `M` merges it as admin and `a` approves it,
// through the GitHub port, as you. Each asks first: the hint line shows the
// keys that answer, and any other key cancels. `m` asks for the merge
// method: `s` squash, `c` merge commit, `r` rebase, only the ones the
// repository allows. Merge commit is not `m`, so that `m` pressed twice
// cancels and does not merge. `a` asks for `y`.
//
// question() decides what a key may do to a PR and what it asks; perform()
// sends the answer to GitHub. Neither touches the screen, so the tests go
// through them. The list refuses what it knows GitHub would refuse (a
// draft, merge conflicts, your own PR, a ruleset you cannot bypass), and
// GitHub decides the rest: a required review or check that is missing makes
// the merge fail, and the hint line shows why.
// ---------------------------------------------------------------------------

// The key and the words of each merge method, in the order GitHub shows them.
const METHOD_CHOICES = {
  merge: { key: "c", label: "merge commit" },
  squash: { key: "s", label: "squash" },
  rebase: { key: "r", label: "rebase" },
};

// The merge methods that `m` offers for `pr`: the ones its repository
// allows, with `preferred` (merge_method) first. A PR that does not say
// which methods its repository allows (an old search result, demo data)
// offers all three, and GitHub refuses a method that is off.
function mergeChoices(pr, preferred) {
  const allowed = pr.methods?.length ? pr.methods : MERGE_METHODS;
  const order = [preferred, ...Object.keys(METHOD_CHOICES)];
  return [...new Set(order)]
    .filter((method) => allowed.includes(method))
    .map((method) => ({ method, ...METHOD_CHOICES[method] }));
}

// The merge states in which a PR merges without going past any rule.
const READY_STATES = ["CLEAN", "HAS_HOOKS"];

// Whether `pr` has merge conflicts. GitHub can report them in either field
// first, so the keys, the marks and the detail line all ask this.
function hasConflicts(pr) {
  return pr.mergeable === "CONFLICTING" || pr.mergeState === "DIRTY";
}

// Why no key can act on `pr` because it is not open, or "".
function notOpen(pr) {
  return pr.state === "OPEN" ? "" : `#${pr.number} is ${String(pr.state || "closed").toLowerCase()}`;
}

// Why `m` and `M` cannot merge `pr`, or "" when they can try.
function mergeRefusal(pr) {
  if (notOpen(pr)) return notOpen(pr);
  if (pr.draft) return `#${pr.number} is a draft: mark it ready for review first`;
  if (hasConflicts(pr)) return `#${pr.number} has merge conflicts`;
  return "";
}

// Why `a` cannot approve `pr`, or "" when it can try.
function approveRefusal(pr) {
  if (notOpen(pr)) return notOpen(pr);
  if (!pr.byOther) return `#${pr.number} is your own PR: GitHub does not let you approve it`;
  return "";
}

// The rule types that do not stop a merge: a ruleset with only these (no
// deletion, no force push, no creation) need not be bypassed.
const HARMLESS_RULES = new Set(["deletion", "non_fast_forward", "creation"]);
// The values of a ruleset's current_user_can_bypass that let you merge a PR
// past it. "never" does not.
const BYPASSES = new Set(["always", "pull_requests_only", "exempt"]);

// Whether you can merge past the rules of the base branch, from what GitHub
// said: `canAdmin` (classic branch protection), the rules of the branch
// ([{ type, ruleset_id }]) and their rulesets ([{ id, name,
// current_user_can_bypass }]). { ok: true, past } names the rulesets the
// merge goes past; { ok: false, reason } says why it cannot.
//
// viewerCanMergeAsAdmin covers only classic branch protection. GitHub says
// false for a PR that only rulesets block, also when you are on their
// bypass list. So the rulesets decide when they block, and canAdmin decides
// when nothing but classic protection does.
function bypassVerdict({ canAdmin = false, rules = [], rulesets = [], base = "the base branch" }) {
  const stopping = new Set(rules.filter((r) => !HARMLESS_RULES.has(r.type)).map((r) => r.ruleset_id));
  const blockers = rulesets.filter((rs) => stopping.has(rs.id));
  const stuck = blockers.filter((rs) => !BYPASSES.has(rs.current_user_can_bypass));
  if (stuck.length) return { ok: false, reason: `you cannot bypass ${stuck.map((rs) => rs.name).join(", ")} on ${base}` };
  if (blockers.length) return { ok: true, past: blockers.map((rs) => rs.name) };
  if (canAdmin) return { ok: true, past: [] };
  return { ok: false, reason: `GitHub does not let you merge past the rules of ${base}` };
}

// The REST path of the rules that apply to `base` in `repo`. The slashes of
// a branch name stay.
function rulesPath(repo, base) {
  return `repos/${repo}/rules/branches/${base.split("/").map(encodeURIComponent).join("/")}?per_page=100`;
}

// What a key asks before it acts on `pr`. `kind` is "merge" (`m`), "admin"
// (`M`) or "approve" (`a`). Resolves { message } with why the key cannot act,
// or { prompt, danger, answers }: `answers` maps each key that answers to an
// action for perform(), and `danger` shows the question in red. Only
// "admin" asks GitHub, for the rules of the base branch: it asks which
// rulesets block the merge and whether you can bypass each, and does not
// offer what a plain `m` can do. Never rejects.
async function question(kind, pr, { cfg, github }) {
  if (kind === "approve") {
    const refusal = approveRefusal(pr);
    if (refusal) return { message: refusal };
    return {
      prompt: `Approve #${pr.number} of ${pr.repo} by @${pr.author}? y approves, any other key cancels`,
      danger: false,
      answers: { y: { kind: "approve", doing: "Approving", done: "Approved", verb: "approve" } },
    };
  }
  const refusal = mergeRefusal(pr);
  if (refusal) return { message: refusal };
  const admin = kind === "admin";
  let what = `Merge #${pr.number} of ${pr.repo}`;
  // What an admin merge goes past comes after the keys, so that a narrow
  // pane cuts the explanation, not the keys.
  let after = "";
  if (admin) {
    if (READY_STATES.includes(pr.mergeState)) return { message: `#${pr.number} is ready to merge: m merges it without admin` };
    let verdict;
    try {
      const { rules, rulesets } = await github.branchRules(pr.repo, pr.base);
      verdict = bypassVerdict({ canAdmin: pr.canAdmin, rules, rulesets, base: pr.base });
    } catch (err) {
      return { message: `Could not read the rules of ${pr.base} in ${pr.repo}: ${err.message}` };
    }
    if (!verdict.ok) return { message: `Cannot merge #${pr.number} as admin: ${verdict.reason}` };
    const past = verdict.past.length ? `${verdict.past.join(", ")} on ${pr.base}` : `the rules of ${pr.base}`;
    what = `ADMIN MERGE #${pr.number} of ${pr.repo}`;
    after = ` · goes past ${past}`;
  }
  const choices = mergeChoices(pr, cfg.merge_method);
  const as = admin ? " as admin" : "";
  const answers = Object.fromEntries(
    choices.map((c) => [
      c.key,
      { kind: "merge", method: c.method, admin, doing: `Merging (${c.label}${as})`, done: `Merged (${c.label}${as})`, verb: "merge" },
    ]),
  );
  const keys = choices.map((c) => `${c.key} ${c.label}`).join(" · ");
  return { prompt: `${what}: ${keys} · any other key cancels${after}`, danger: admin, answers };
}

// Send `action`, an answer of question(), to GitHub. Resolves { ok, message }
// with the words for the hint line. Never rejects.
async function perform(action, pr, github) {
  try {
    if (action.kind === "approve") await github.approve(pr);
    else await github.merge(pr, action.method, { admin: action.admin });
  } catch (err) {
    return { ok: false, message: err.notSent ? err.message : `Could not ${action.verb} #${pr.number}: ${err.message}` };
  }
  return { ok: true, message: `${action.done} #${pr.number}` };
}

// The screen side of the actions.

// `choices` maps each key that answers to what it does.
// `danger` shows the question in red.
function ask(prompt, choices, danger = false) {
  clearTimeout(ui.flashTimer);
  ui.flash = "";
  ui.confirm = { prompt, choices, danger };
}

// A key that acts on the selected PR: show its question, or why it cannot
// act. The question of `M` waits for GitHub. If you press another key
// meanwhile, the question is out of date and does not show. If a refresh
// lands meanwhile, the question is asked again with the PR as it is now,
// so it cannot offer to merge a PR that merged in between.
async function startAction(kind) {
  let pr = ui.items[ui.selected];
  if (!pr) return;
  const input = ui.input;
  const checking = `Checking whether you can bypass the rules of ${pr.base}…`;
  if (kind === "admin") flash(checking);
  let q = await question(kind, pr, { cfg: ui.cfg, github });
  const now = ui.items.find((p) => p.url === pr.url);
  if (now && now !== pr) {
    // The rules of the branch are cached, so this does not wait again.
    pr = now;
    q = await question(kind, pr, { cfg: ui.cfg, github });
  }
  if (ui.input !== input) {
    if (ui.flash === checking) {
      clearTimeout(ui.flashTimer);
      ui.flash = "";
      draw();
    }
    return;
  }
  if (!now) return flash(`#${pr.number} is no longer in the list`);
  if (q.message) return flash(q.message);
  const choices = Object.fromEntries(Object.entries(q.answers).map(([key, action]) => [key, () => runAction(action, pr)]));
  ask(q.prompt, choices, q.danger);
  draw();
}

async function runAction(action, pr) {
  flash(`${action.doing} #${pr.number}…`);
  const { ok, message } = await perform(action, pr, github);
  flash(message);
  if (ok) refresh();
}

// Escape sequences for the keys that the list uses. A mouse report becomes
// an object. Another sequence that starts with ESC is skipped, and a lone ESC
// is the Escape key.
const SEQUENCES = [
  ["\x1b[A", "up"],
  ["\x1bOA", "up"],
  ["\x1b[B", "down"],
  ["\x1bOB", "down"],
  ["\x1b[5~", "pageup"],
  ["\x1b[6~", "pagedown"],
  ["\x1b[H", "home"],
  ["\x1bOH", "home"],
  ["\x1b[1~", "home"],
  ["\x1b[F", "end"],
  ["\x1bOF", "end"],
  ["\x1b[4~", "end"],
];

function* keys(data) {
  let i = 0;
  while (i < data.length) {
    const hit = SEQUENCES.find(([seq]) => data.startsWith(seq, i));
    if (hit) {
      yield hit[1];
      i += hit[0].length;
      continue;
    }
    // SGR mouse report: ESC [ < button ; column ; row, then M (press) or m
    // (release).
    const mouse = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(data.slice(i));
    if (mouse) {
      yield { button: Number(mouse[1]), row: Number(mouse[3]), press: mouse[4] === "M" };
      i += mouse[0].length;
      continue;
    }
    if (data[i] === "\x1b") {
      const unknown = /^\x1b(?:\[[0-9;?<=>]*[ -/]*[@-~]|O.)/.exec(data.slice(i));
      yield unknown ? "" : "esc";
      i += unknown ? unknown[0].length : 1;
      continue;
    }
    yield data[i];
    i += 1;
  }
}

// Mouse reports have no click count, so a double-click is two presses on the
// same PR in this time.
const DOUBLE_CLICK_MS = 400;
let lastClick = { index: -1, at: 0 };

// A left click on an item selects it, and the view does what a click does
// (the PR view takes you to the tab of the PR). A double-click opens it. The
// wheel moves the selection, and the list scrolls with it. Clicks in other
// places, other buttons, releases and drags do nothing.
function onMouse({ button, row, press }, s = ui) {
  if (!press || button & 32) return; // 32: motion
  if (button & 64) return select(s.selected + ((button & 3) === 0 ? -1 : 1), s); // 64: wheel
  if ((button & 3) !== 0 || row < BODY_ROW) return; // 0: left button
  // A click under the list, on the details or the hint, selects nothing.
  if (row >= BODY_ROW + listHeight(s)) return;
  const line = s.lines[s.scroll + row - BODY_ROW];
  if (!isRow(line)) return;
  select(line.index, s);
  const now = Date.now();
  const double = lastClick.index === line.index && now - lastClick.at < DOUBLE_CLICK_MS;
  // A third click starts again, and does not open the item a second time.
  lastClick = double ? { index: -1, at: 0 } : { index: line.index, at: now };
  if (double) openSelected(s);
  else s.view.click(s.items[line.index]);
}

// "up" or "down" for a turn of the mouse wheel, else "".
function wheelOf(key) {
  return typeof key === "object" && key.button & 64 ? ((key.button & 3) === 0 ? "up" : "down") : "";
}

// A text field on the bottom line: `change(text)` hears each edit. It takes
// every key while it is open, so `q`, `j` or `i` type themselves.
function openField(s, { prompt, hint, text = "", change }) {
  s.field = { prompt, hint, text, change };
}

// A key while the field is open: a character types, Backspace deletes, ⏎
// closes the field and keeps the text, and Esc clears the text and closes
// it. The mouse and the other keys do nothing.
function fieldKey(key, s) {
  const field = s.field;
  if (typeof key !== "string") return;
  if (key === "\r") {
    s.field = null;
    return;
  }
  if (key === "esc") {
    s.field = null;
    field.text = "";
  } else if (key === "\x7f" || key === "\b") {
    field.text = [...field.text].slice(0, -1).join("");
  } else if (key.length === 1 && key >= " ") {
    field.text += key;
  } else {
    return;
  }
  field.change(field.text);
}

// A key while the help is open: the arrows, the pages and the wheel scroll
// it, and any other key or a click closes it. So `q` and Esc close the help,
// not the list.
function helpKey(key, s = ui) {
  const page = Math.max(1, listHeight(s) - 1);
  const wheel = wheelOf(key);
  if (typeof key === "object" && !wheel && (!key.press || key.button & 32)) return; // a release or a motion
  const step = { up: -1, k: -1, down: 1, j: 1, pageup: -page, pagedown: page }[wheel || key];
  if (step) {
    s.helpScroll = Math.max(0, s.helpScroll + step);
    return;
  }
  s.help = false;
}

// A key or a mouse report. The pane answers a question, the help, the mouse,
// the moves, opening, refreshing, following, the help key and quitting; the
// view's own keys (view.keys) answer the rest.
function onKey(key, quit, s = ui) {
  if (key === "\x03") return quit(); // Ctrl-C, also during a question
  // A key or a click makes a question that is still on its way out of date.
  if (typeof key === "string" || key.press) s.input += 1;
  if (s.confirm) {
    // A mouse release, a motion or the wheel is not an answer.
    if (typeof key === "object" && (!key.press || key.button & 96)) return;
    const { choices } = s.confirm;
    s.confirm = null;
    const answer = typeof key === "string" ? key.toLowerCase() : "";
    const choice = Object.hasOwn(choices, answer) && choices[answer];
    if (choice) return choice();
    return flash("Cancelled", s);
  }
  if (s.field) return fieldKey(key, s);
  if (s.picker) return pickerKey(key, s);
  if (s.help) return helpKey(key, s);
  if (typeof key === "object") return onMouse(key, s);
  const page = Math.max(1, listHeight(s) - 1);
  switch (key) {
    case "esc":
      if (s.view.escape?.(s)) return;
      return quit();
    case "q":
    case "\x03": // Ctrl-C
      return quit();
    case "up":
    case "k":
      return select(s.selected - 1, s);
    case "down":
    case "j":
      return select(s.selected + 1, s);
    case "pageup":
      return select(s.selected - page, s);
    case "pagedown":
      return select(s.selected + page, s);
    case "home":
    case "g":
      return select(0, s);
    case "end":
    case "G":
      return select(Infinity, s);
    case "\r":
    case "o":
      return openSelected(s);
    case "r":
      loadOf(s).asked = true;
      return refresh(s);
    case "h":
    case "?":
      s.help = true;
      s.helpScroll = 0;
      return;
    case "F":
      return toggleFollow(s);
  }
  const own = Object.hasOwn(s.view.keys, key) && s.view.keys[key];
  if (own) return own(s);
}

function runPane() {
  const { stdin, stdout } = process;
  let done = false;
  // When the list exits, Rex closes its pane.
  const quit = () => {
    if (done) return;
    done = true;
    stdout.write("\x1b[?1000l\x1b[?1006l\x1b[?25h\x1b[?1049l");
    if (stdin.isTTY) stdin.setRawMode(false);
    process.exit(0);
  };

  // The title of the terminal. Rex shows it in the pane header.
  stdout.write(`\x1b]2;${TITLE}\x07`);
  // Alternate screen, cursor hidden: the scrollback of the shell comes back
  // when the list quits. Mouse clicks and the wheel in SGR form.
  stdout.write("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h");
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.on("data", (data) => {
    for (const key of keys(data)) onKey(key, quit);
    if (!done) draw();
  });
  stdout.on("resize", () => {
    draw();
    noteWidth();
  });
  for (const sig of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(sig, () => quit());
  // The ages and the "updated" clock get old between refreshes.
  setInterval(draw, 30000).unref();

  // Following, and the tab you go to, come through the Rex port. The list
  // knows which tab it is in once the bridge runs.
  rexReady = rex.start();
  process.on("exit", () => rex.stop());
  startFollowing(ui);
  for (const view of VIEWS) view.start(ui);
  ui.view = VIEWS.find((v) => v.name === store.recall("view", prView.name)) || prView;
  ui.view.show(ui);
  noteWidth();
}

// ---------------------------------------------------------------------------
// --open: open the list, or focus it if it is open
// ---------------------------------------------------------------------------

// The Rex port of --open, over a bridge that lives as long as the command:
// no list runs yet to keep one. It has no pane of its own and does not
// follow. → "" when the list opened or got the focus, else why not.
async function openList(s, { store, pane, start = startBridge(s) }) {
  const port = rexPort({ bridge: bridgeConnection({ start }), ownPane: "", store, follow: () => false });
  await port.start();
  try {
    return await port.open(s.openBeside, pane);
  } finally {
    port.stop();
  }
}

async function main() {
  if (settings.mode === "open") {
    const why = await openList(settings, {
      store,
      pane: {
        // The full path of node: the PATH of the Rex server can be short.
        command: [process.execPath, __filename],
        cwd: settings.home,
        // The new pane does not get the environment of this command.
        env: settings.paneEnv,
      },
    });
    if (why) process.stderr.write(`command-center: ${why}\n`);
    process.exit(why ? 1 : 0);
  }
  if (settings.mode === "once" || !process.stdin.isTTY || !process.stdout.isTTY) {
    process.exit(await printOnce(loadConfig()));
  }
  runPane();
}

if (require.main === module) {
  useSettings(settingsOf(process.env, process.argv.slice(2), { tty: process.stdout.isTTY }));
  main();
} else {
  // A test gets the settings of an empty environment: no Rex, no demo, no
  // colour. It passes its own settings to what it tests.
  useSettings(settingsOf({}));
  module.exports = {
    settingsOf,
    useSettings,
    storeIn,
    stylesOf,
    parseToml,
    makeConfig,
    searchQuery,
    mergedQuery,
    listView,
    issueLayout,
    filterIssues,
    labelCounts,
    issueDetail,
    rulesPath,
    question,
    perform,
    reviewQuery,
    githubCli,
    githubDemo,
    usePorts,
    onTab,
    detailLine,
    scopeLabel,
    helpLines,
    header,
    startFollowing,
    body,
    footer,
    onKey,
    relayout,
    prView,
    issueView,
    switchView,
    refresh,
    ciState,
    prMarks,
    toPr,
    remoteRepo,
    worksOn,
    rightEdge,
    splitRatio,
    blocksOf,
    bridgeConnection,
    rexPort,
    noRex,
    agentIdle,
    agentNotifier,
    onPaneChanged,
    rexFor,
    openList,
    panesOf,
    tabFor,
    prOfTab,
    reposOfTab,
    fit,
    wrap,
    width,
    keys,
  };
}
