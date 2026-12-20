// Tests for command-center.js. They need neither Rex nor GitHub: GitHub is
// reached through the github port, and the tests give it a fake `gh`. Rex is
// reached through the Rex port, and the tests give it an in-memory bridge, or
// a JS peer on a real socket in place of lib/bridge.lua.
// Run them with: node --test test/

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const cc = require("../command-center.js");
// A real response of the search, recorded once, with made-up names.
const recorded = require("./fixtures/search-response.json");

// A fake `gh` for the GitHub CLI adapter. `reply(args)` gives what gh
// prints; `calls` records each argv.
function fakeGh(reply = () => ({})) {
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    return { error: null, stdout: "", stderr: "", ...reply(args) };
  };
  return { run, calls };
}

const failed = (stderr) => ({ error: Object.assign(new Error("exit 1"), { code: 1 }), stderr });

// A search through the CLI adapter, with `data` as GitHub's answer.
function searchOf(data, cfg = {}) {
  const gh = fakeGh(() => ({ stdout: JSON.stringify({ data }) }));
  return cc.githubCli({ run: gh.run }).search(cc.makeConfig(cfg));
}

test("search reads a recorded GitHub response: sections, merged PRs and repo settings", async () => {
  const gh = fakeGh(() => ({ stdout: JSON.stringify(recorded) }));
  const now = Date.parse("2026-12-14T18:50:00Z");
  const { prs, hidden } = await cc.githubCli({ run: gh.run }).search(cc.makeConfig({}), now);
  assert.deepEqual(
    prs.map((p) => [p.number, p.section]),
    [
      [947, "review"],
      [873, "review"],
      // Open and merged PRs together, the most recently updated first.
      [802, "mine"],
      [946, "mine"],
      [945, "mine"],
      [652, "mine"],
      [875, "mine"],
      [801, "mine"],
    ],
  );
  const merged = prs.find((p) => p.number === 652);
  assert.equal(merged.state, "MERGED");
  assert.equal(merged.mergedAt, Date.parse("2026-12-14T18:46:08Z"));
  const open = prs.find((p) => p.number === 802);
  assert.deepEqual(open.methods, ["squash", "merge"]);
  assert.equal(open.mergeState, "BLOCKED");
  assert.equal(open.byOther, false);
  assert.equal(prs.find((p) => p.number === 873).byOther, true);
  // 12 open, 118 merged and 2 review requests found, 3 + 3 + 2 returned.
  assert.equal(hidden, 9 + 115);
  // One gh call, with the three searches as variables.
  assert.equal(gh.calls.length, 1);
  const vars = Object.fromEntries(gh.calls[0].filter((a) => /^\w+=/.test(a)).map((a) => [a.split("=")[0], a.slice(a.indexOf("=") + 1)]));
  assert.equal(vars.q, "is:pr is:open author:@me archived:false sort:updated-desc");
  assert.equal(vars.merged, "is:pr author:@me archived:false is:merged merged:>=2026-12-14T18:45:00Z sort:updated-desc");
  assert.equal(vars.withMerged, "true");
  assert.match(vars.query, /mergeCommitAllowed/);
});

test("search fails with what gh or GitHub says", async () => {
  const gh = fakeGh(() => failed("HTTP 401: Bad credentials\nmore"));
  await assert.rejects(cc.githubCli({ run: gh.run }).search(cc.makeConfig({})), /HTTP 401: Bad credentials$/);
  const graphql = fakeGh(() => ({ stdout: JSON.stringify({ errors: [{ message: "Field 'x' doesn't exist" }] }) }));
  await assert.rejects(cc.githubCli({ run: graphql.run }).search(cc.makeConfig({})), /Field 'x' doesn't exist/);
});

test("merge and approve run gh as you, and fail with what gh says", async () => {
  const pr = { number: 7, url: "https://github.com/acme/web/pull/7" };
  const gh = fakeGh();
  const github = cc.githubCli({ run: gh.run });
  await github.merge(pr, "squash");
  await github.merge(pr, "rebase", { admin: true });
  await github.approve(pr);
  assert.deepEqual(gh.calls, [
    ["pr", "merge", pr.url, "--squash"],
    ["pr", "merge", pr.url, "--rebase", "--admin"],
    ["pr", "review", pr.url, "--approve"],
  ]);
  const refusing = fakeGh(() => failed("GraphQL: Pull request is not mergeable"));
  await assert.rejects(cc.githubCli({ run: refusing.run }).merge(pr, "squash"), /Pull request is not mergeable/);
});

test("branchRules reads the rules of a branch and the rulesets that can block a merge, once per repo and branch", async () => {
  const rules = [
    { type: "deletion", ruleset_id: 1 },
    { type: "non_fast_forward", ruleset_id: 1 },
    { type: "pull_request", ruleset_id: 2 },
    { type: "required_status_checks", ruleset_id: 2 },
  ];
  const gh = fakeGh(([, path]) => {
    if (path.includes("/rules/branches/")) return { stdout: JSON.stringify(rules) };
    const id = Number(path.split("/").pop());
    // Ruleset 1 only stops deletion and force pushes: it must not be needed.
    if (id === 1) return failed("HTTP 404: Not Found");
    return { stdout: JSON.stringify({ id, name: `rs${id}`, current_user_can_bypass: "never" }) };
  });
  const github = cc.githubCli({ run: gh.run });
  const got = await github.branchRules("acme/web", "release/v1");
  assert.deepEqual(got.rules, rules);
  assert.deepEqual(got.rulesets.map((r) => r.name), ["rs2"]);
  assert.deepEqual(gh.calls.map((c) => c[1]), [
    "repos/acme/web/rules/branches/release/v1?per_page=100",
    "repos/acme/web/rulesets/2",
  ]);
  await github.branchRules("acme/web", "release/v1");
  assert.equal(gh.calls.length, 2);
});

test("branchRules forgets a lookup that failed", async () => {
  let fail = true;
  const gh = fakeGh(() => (fail ? failed("HTTP 502") : { stdout: "[]" }));
  const github = cc.githubCli({ run: gh.run });
  await assert.rejects(github.branchRules("acme/web", "main"), /HTTP 502/);
  fail = false;
  assert.deepEqual(await github.branchRules("acme/web", "main"), { rules: [], rulesets: [] });
});

test("open shows the PR through Rex, and through gh when Rex cannot", async () => {
  const pr = { number: 7, url: "https://github.com/acme/web/pull/7" };
  const opened = [];
  const gh = fakeGh();
  await cc.githubCli({ run: gh.run, openUrl: async (url) => (opened.push(url), {}) }).open(pr);
  assert.deepEqual(opened, [pr.url]);
  assert.equal(gh.calls.length, 0);
  await cc.githubCli({ run: gh.run, openUrl: async () => ({ error: new Error("no client") }) }).open(pr);
  assert.deepEqual(gh.calls, [["pr", "view", pr.url, "--web"]]);
});

test("the demo adapter lists made-up PRs and sends nothing", async () => {
  const github = cc.githubDemo();
  const { prs, hidden } = await github.search(cc.makeConfig({}));
  assert.ok(prs.length > 5);
  assert.ok(prs.every((p) => p.repo.startsWith("acme/")));
  assert.equal(hidden, 0);
  for (const send of [() => github.merge(prs[0], "squash"), () => github.approve(prs[0]), () => github.open(prs[0])]) {
    await assert.rejects(send(), (err) => err.notSent === true && /Demo data: #\d+ is made up/.test(err.message));
  }
  assert.deepEqual(await github.branchRules("acme/api-server", "main"), { rules: [], rulesets: [] });
});

// The issues of the tab's repos: a fork with issues off, and its upstream.
const recordedIssues = require("./fixtures/issues-response.json");

test("issues asks for every tab repo in one GraphQL call, and skips a repo with issues off", async () => {
  const gh = fakeGh(() => ({ stdout: JSON.stringify(recordedIssues) }));
  const groups = await cc.githubCli({ run: gh.run }).issues(["me/api-server", "acme/api-server"]);
  assert.equal(gh.calls.length, 1);
  const args = gh.calls[0];
  assert.deepEqual(args.slice(0, 2), ["api", "graphql"]);
  const query = args.find((a) => a.startsWith("query="));
  assert.match(query, /r0: repository\(owner: \$o0, name: \$n0\)/);
  assert.match(query, /r1: repository\(owner: \$o1, name: \$n1\)/);
  assert.match(query, /hasIssuesEnabled/);
  assert.match(query, /issues\(first: 100, states: OPEN, orderBy: \{field: CREATED_AT, direction: DESC\}\)/);
  for (const v of ["o0=me", "n0=api-server", "o1=acme", "n1=api-server"]) assert.ok(args.includes(v), v);
  assert.deepEqual(
    groups.map((g) => [g.repo, g.total, g.issues.length]),
    [["Acme/api-server", 104, 3]],
  );
  assert.equal(groups[0].asked, "acme/api-server", "the tab's name of the repo, which GitHub writes in another case");
  assert.deepEqual(groups[0].labels, [
    { name: "bug", color: "d73a4a" },
    { name: "ui", color: "1d76db" },
    { name: "good first issue", color: "7057ff" },
    { name: "question", color: "" },
  ]);
  assert.deepEqual(groups[0].issues[0], {
    number: 512,
    title: "Login fails on Safari when cookies are blocked",
    url: "https://github.com/Acme/api-server/issues/512",
    repo: "Acme/api-server",
    createdAt: Date.parse("2026-12-14T10:00:00Z"),
    author: "maija",
    assignees: ["teemu"],
    comments: 4,
    labels: [
      { name: "bug", color: "d73a4a" },
      { name: "ui", color: "1d76db" },
    ],
  });
  // A deleted account is ghost, and a colour that is not hex is none.
  assert.equal(groups[0].issues[1].author, "ghost");
  assert.deepEqual(groups[0].issues[1].labels, [{ name: "question", color: "" }]);
  assert.deepEqual(groups[0].issues[2].assignees, ["maija", "olli"]);
});

test("issues skips a repo GitHub cannot find, and fails only when it finds none", async () => {
  const partial = {
    data: { r0: null, r1: recordedIssues.data.r1 },
    errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository with the name 'gitlab/thing'." }],
  };
  const some = fakeGh(() => ({ stdout: JSON.stringify(partial), ...failed("gh: Could not resolve") }));
  const groups = await cc.githubCli({ run: some.run }).issues(["gitlab/thing", "acme/api-server"]);
  assert.deepEqual(groups.map((g) => g.repo), ["Acme/api-server"]);
  const none = fakeGh(() => ({ stdout: JSON.stringify({ data: { r0: null }, errors: partial.errors }) }));
  await assert.rejects(cc.githubCli({ run: none.run }).issues(["gitlab/thing"]), /Could not resolve to a Repository/);
  const down = fakeGh(() => failed("error connecting to api.github.com"));
  await assert.rejects(cc.githubCli({ run: down.run }).issues(["acme/api-server"]), /error connecting/);
});

test("issues of no repo, or of names that are not owner/name, ask GitHub nothing", async () => {
  const gh = fakeGh();
  assert.deepEqual(await cc.githubCli({ run: gh.run }).issues([]), []);
  assert.deepEqual(await cc.githubCli({ run: gh.run }).issues(["not a repo"]), []);
  assert.equal(gh.calls.length, 0);
});

test("openIssue shows the issue through Rex, and through gh when Rex cannot", async () => {
  const issue = { number: 512, url: "https://github.com/acme/api/issues/512" };
  const opened = [];
  const gh = fakeGh();
  await cc.githubCli({ run: gh.run, openUrl: async (url) => (opened.push(url), {}) }).openIssue(issue);
  assert.deepEqual(opened, [issue.url]);
  assert.equal(gh.calls.length, 0);
  await cc.githubCli({ run: gh.run, openUrl: async () => ({ error: new Error("no client") }) }).openIssue(issue);
  assert.deepEqual(gh.calls, [["issue", "view", issue.url, "--web"]]);
});

test("the demo adapter lists made-up issues for the repos it is asked for, and opens none", async () => {
  const github = cc.githubDemo();
  const groups = await github.issues(["acme/api-server"]);
  assert.deepEqual(groups.map((g) => g.repo), ["acme/api-server"]);
  const [{ issues, total }] = groups;
  assert.ok(issues.length > 5);
  assert.ok(total > issues.length, "the demo shows +N more");
  assert.ok(issues.every((i, n) => n === 0 || issues[n - 1].createdAt >= i.createdAt), "newest first");
  assert.ok(issues.some((i) => i.labels.length && i.assignees.length && i.comments));
  assert.deepEqual(await github.issues([]), []);
  await assert.rejects(github.openIssue(issues[0]), (err) => err.notSent === true && /Demo data: #\d+ is made up/.test(err.message));
});

test("parseToml reads strings, numbers, bools and arrays on many lines", () => {
  const cfg = cc.parseToml(`
# a comment
query = "is:pr is:open # not a comment"
refresh_seconds = 60   # a comment after a value
show_drafts = false
exclude_repos = [
  "acme/website",  # one
  'acme/docs',
]
[section]
follow = true
`);
  assert.equal(cfg.query, "is:pr is:open # not a comment");
  assert.equal(cfg.refresh_seconds, 60);
  assert.equal(cfg.show_drafts, false);
  assert.deepEqual(cfg.exclude_repos, ["acme/website", "acme/docs"]);
  assert.equal(cfg.follow, true);
});

test("makeConfig gives defaults and a minimum refresh time", () => {
  const cfg = cc.makeConfig({ refresh_seconds: 5, query: "  ", exclude_repos: "x" });
  assert.equal(cfg.refresh_seconds, 30);
  assert.equal(cfg.query, "is:pr is:open author:@me archived:false");
  assert.deepEqual(cfg.exclude_repos, []);
  // The list stays in its tab unless the config says follow = true.
  assert.equal(cfg.follow, false);
  assert.equal(cc.makeConfig({ follow: true }).follow, true);
  assert.equal(cc.makeConfig({ follow: "yes" }).follow, false);
});

test("searchQuery adds excluded repos, drafts and the sort", () => {
  const q = cc.searchQuery(
    cc.makeConfig({ exclude_repos: ["acme/web", "bad name", "x/y repo:evil/z"], show_drafts: false }),
  );
  assert.equal(q, "is:pr is:open author:@me archived:false -repo:acme/web draft:false sort:updated-desc");
  assert.equal(cc.searchQuery(cc.makeConfig({ query: "is:pr sort:created-asc" })), "is:pr sort:created-asc");
});

test("makeConfig keeps merged_minutes = 0, and replaces a bad value", () => {
  assert.equal(cc.makeConfig({}).merged_minutes, 5);
  assert.equal(cc.makeConfig({ merged_minutes: 0 }).merged_minutes, 0);
  assert.equal(cc.makeConfig({ merged_minutes: 12 }).merged_minutes, 12);
  assert.equal(cc.makeConfig({ merged_minutes: -1 }).merged_minutes, 5);
  assert.equal(cc.makeConfig({ merged_minutes: "many" }).merged_minutes, 5);
});

test("makeConfig reads an old merged_hours, unless merged_minutes is set", () => {
  assert.equal(cc.makeConfig({ merged_hours: 3 }).merged_minutes, 180);
  assert.equal(cc.makeConfig({ merged_hours: 0 }).merged_minutes, 0);
  assert.equal(cc.makeConfig({ merged_hours: 3, merged_minutes: 10 }).merged_minutes, 10);
  assert.equal(cc.makeConfig({ merged_hours: 3 }).merged_hours, undefined);
});

test("mergedQuery replaces open with merged in the last merged_minutes", () => {
  const now = Date.parse("2026-12-10T12:00:00.000Z");
  const cfg = cc.makeConfig({ exclude_repos: ["acme/web"], show_drafts: false });
  assert.equal(
    cc.mergedQuery(cfg, now),
    "is:pr author:@me archived:false is:merged merged:>=2026-12-10T11:55:00Z -repo:acme/web draft:false sort:updated-desc",
  );
  assert.equal(
    cc.mergedQuery(cc.makeConfig({ query: "state:open is:pr reopened:x", merged_minutes: 60 }), now),
    "is:pr reopened:x is:merged merged:>=2026-12-10T11:00:00Z sort:updated-desc",
  );
  assert.equal(cc.mergedQuery(cc.makeConfig({ merged_minutes: 0 }), now), "");
});

// The list view of `prs`: `opts` are listView's, with a config and a clock.
const NOW = Date.parse("2026-12-10T12:00:00.000Z");
const MIN = 60000;
const view = (prs, opts = {}) => cc.listView(prs, { cfg: cc.makeConfig(opts.cfg || {}), now: NOW, ...opts });
const numbers = (list) => list.map((p) => p.number);
const pr = (number, extra = {}) => ({ number, url: `u${number}`, repo: "a/x", section: "mine", state: "OPEN", mergedAt: 0, ...extra });

test("listView drops a merged PR merged_minutes after it merged, and says when the next one goes", () => {
  const prs = [
    pr(1),
    pr(2, { state: "MERGED", mergedAt: NOW - 1 * MIN }),
    pr(3, { state: "MERGED", mergedAt: NOW - 6 * MIN }),
    pr(4, { state: "MERGED", mergedAt: 0 }),
    pr(5, { state: "MERGED", mergedAt: NOW - 4 * MIN }),
  ];
  const now = view(prs);
  assert.deepEqual(numbers(now.ordered), [1, 2, 4, 5]);
  assert.equal(now.nextExpiryAt, NOW + 1 * MIN);
  const later = view(prs, { now: NOW + 2 * MIN });
  assert.deepEqual(numbers(later.ordered), [1, 2, 4]);
  assert.equal(later.nextExpiryAt, NOW + 4 * MIN);
  assert.equal(view(prs, { now: NOW + 5 * MIN }).nextExpiryAt, 0);
  const off = view(prs, { cfg: { merged_minutes: 0 } });
  assert.deepEqual(numbers(off.ordered), [1, 2, 3, 4, 5]);
  assert.equal(off.nextExpiryAt, 0);
});

test("listView groups PRs by section and repo, in the order of the search", () => {
  const { groups, ordered } = view([pr(1, { repo: "a/x" }), pr(2, { repo: "b/y" }), pr(3, { repo: "a/x" })]);
  assert.deepEqual(
    groups.map((g) => [g.repo, numbers(g.prs)]),
    [
      ["a/x", [1, 3]],
      ["b/y", [2]],
    ],
  );
  assert.deepEqual(numbers(ordered), [1, 3, 2]);
  const sections = view([pr(1, { section: "review" }), pr(2)]).groups;
  assert.deepEqual(
    sections.map((g) => [g.section, g.repo, g.prs.length]),
    [
      ["review", "a/x", 1],
      ["mine", "a/x", 1],
    ],
  );
});

test("listView heads the sections only when review requests exist", () => {
  assert.deepEqual(
    view([pr(1), pr(2)]).lines.map((l) => l.kind),
    ["repo", "pr", "pr"],
  );
  const { lines } = view([pr(3, { section: "review", repo: "b/y" }), pr(1), pr(2), pr(4, { repo: "c/z" })]);
  assert.deepEqual(
    lines.map((l) => (l.kind === "section" ? `${l.title} ${l.count}` : l.kind)),
    ["Review requested 1", "repo", "pr", "gap", "Your pull requests 3", "repo", "pr", "pr", "gap", "repo", "pr"],
  );
  assert.deepEqual(
    lines.filter((l) => l.kind === "pr").map((l) => [l.pr.number, l.index]),
    [
      [3, 0],
      [1, 1],
      [2, 2],
      [4, 3],
    ],
  );
});

test("listView in repo scope keeps the PRs of the tab's repositories, or all", () => {
  const prs = [pr(1, { repo: "Acme/Web" }), pr(2, { repo: "acme/api" }), pr(3, { repo: "acme/api", headRepo: "me/web" })];
  const shown = (scope, tabRepos) => numbers(view(prs, { scope, tabRepos }).ordered);
  assert.deepEqual(shown("repo", ["acme/web"]), [1]);
  assert.deepEqual(shown("repo", ["me/web"]), [3]);
  assert.deepEqual(shown("repo", ["acme/web", "acme/api"]), [1, 2, 3]);
  assert.deepEqual(shown("repo", []), [1, 2, 3]);
  assert.deepEqual(shown("repo", null), [1, 2, 3]);
  assert.deepEqual(shown("all", ["acme/web"]), [1, 2, 3]);
});

test("listView keeps the selection on its PR, and on its place when the PR leaves", () => {
  const prs = [pr(1), pr(2, { state: "MERGED", mergedAt: NOW - 4 * MIN }), pr(3), pr(4)];
  // PR 3 is selected. PR 2 above it expires: the selection stays on PR 3.
  const before = view(prs, { selectedUrl: "u3", selected: 2 });
  assert.deepEqual([before.selected, before.selectedUrl], [2, "u3"]);
  const after = view(prs, { now: NOW + 2 * MIN, selectedUrl: "u3", selected: 2 });
  assert.deepEqual([after.selected, after.selectedUrl], [1, "u3"]);
  // The selected PR expires: the selection goes to the PR that takes its place.
  const gone = view(prs, { now: NOW + 2 * MIN, selectedUrl: "u2", selected: 1 });
  assert.deepEqual([gone.selected, gone.selectedUrl], [1, "u3"]);
  // ...or to the last PR, when it was the last.
  assert.deepEqual(view(prs, { selectedUrl: "gone", selected: 9 }).selectedUrl, "u4");
  // With nothing to show, the selection keeps its PR and its place, for
  // when PRs come back.
  const empty = view([], { selectedUrl: "u3", selected: 2 });
  assert.deepEqual([empty.selected, empty.selectedUrl, empty.lines], [2, "u3", []]);
  const back = view([pr(1), pr(2), pr(5), pr(6)], { selectedUrl: empty.selectedUrl, selected: empty.selected });
  assert.deepEqual([back.selected, back.selectedUrl], [2, "u5"]);
});

test("listView counts expiry only for the PRs it shows", () => {
  const prs = [pr(1, { repo: "a/x" }), pr(2, { repo: "b/y", state: "MERGED", mergedAt: NOW - 1 * MIN })];
  assert.equal(view(prs, { scope: "repo", tabRepos: ["a/x"] }).nextExpiryAt, 0);
  assert.equal(view(prs).nextExpiryAt, NOW + 4 * MIN);
});

// The issues view: issues of the tab's repos, grouped by repo.
const issue = (number, extra = {}) => ({
  number,
  title: `Issue ${number}`,
  url: `i${number}`,
  repo: "acme/api",
  createdAt: NOW - (1000 - number) * MIN,
  author: "maija",
  assignees: [],
  comments: 0,
  labels: [],
  ...extra,
});
const group = (repo, issues, extra = {}) => ({ repo, total: issues.length, labels: [], issues: issues.map((i) => ({ ...i, repo })), ...extra });

test("issueLayout groups the issues by repo in the tab's order, newest created first, and skips a repo with none", () => {
  const layout = cc.issueLayout([
    group("acme/api", [issue(3, { createdAt: NOW - 50 * MIN }), issue(9, { createdAt: NOW - MIN })]),
    group("acme/empty", []),
    group("acme/web", [issue(4)]),
  ]);
  assert.deepEqual(numbers(layout.items), [9, 3, 4]);
  assert.deepEqual(
    layout.lines.map((l) => (l.kind === "issue" ? [l.kind, l.issue.number, l.index] : [l.kind, l.repo, l.count])),
    [
      ["repo", "acme/api", 2],
      ["issue", 9, 0],
      ["issue", 3, 1],
      ["gap", undefined, undefined],
      ["repo", "acme/web", 1],
      ["issue", 4, 2],
    ],
  );
  assert.deepEqual(cc.issueLayout([group("acme/empty", [])]).lines, []);
});

const pick = (l) => [l.selected, l.selectedUrl];

test("issueLayout keeps the selection on its issue, and on its place when the issue leaves", () => {
  const groups = [group("acme/api", [issue(3), issue(2), issue(1)])];
  assert.deepEqual(pick(cc.issueLayout(groups, { selectedUrl: "i2", selected: 0 })), [1, "i2"]);
  assert.deepEqual(pick(cc.issueLayout([group("acme/api", [issue(3), issue(1)])], { selectedUrl: "i2", selected: 1 })), [1, "i1"]);
  assert.deepEqual(pick(cc.issueLayout([], { selectedUrl: "i2", selected: 1 })), [1, "i2"]);
});

test("an issue row is #number, title, labels and age; the labels go first when the pane is narrow", () => {
  const now = Date.now();
  const found = cc.issueLayout([
    group("acme/api", [
      issue(512, { title: "Login fails on Safari", createdAt: now - 3 * 24 * 60 * MIN, labels: [{ name: "bug", color: "d73a4a" }, { name: "ui", color: "" }] }),
      issue(98, { title: "Export", createdAt: now - 40 * 24 * 60 * MIN }),
    ]),
  ]);
  const s = { items: found.items, selected: 0 };
  const rows = (w) => cc.issueView.rows(found.lines, s, w);
  // Wide: the age shows, and the labels sit before it.
  assert.deepEqual(rows(70), [
    " acme/api 2",
    `  #512 Login fails on Safari${" ".repeat(28)}  bug, ui   3d`,
    `  #98  Export${" ".repeat(52)}  1mo`,
  ]);
  // Below 50 cells, no age.
  assert.equal(rows(40)[1], "  #512 Login fails on Safari     bug, ui");
  // Too narrow for the labels and the whole title: the labels go.
  assert.equal(rows(34)[1], "  #512 Login fails on Safari      ");
  // Narrower still: the title is cut.
  assert.equal(rows(20)[1], "  #512 Login fails… ");
  for (const w of [70, 40, 34, 20]) for (const row of rows(w).slice(1)) assert.equal(cc.width(row), w, `${w}: ${row}`);
});

test("filterIssues keeps the issues whose title has the search, in any case, or whose number starts with it", () => {
  const issues = [issue(512, { title: "Login fails on Safari" }), issue(509, { title: "Document the LOGIN limits" }), issue(98, { title: "Export 512 rows" })];
  const found = (search) => numbers(cc.filterIssues(issues, { search }));
  assert.deepEqual(found(""), [512, 509, 98]);
  assert.deepEqual(found("login"), [512, 509]);
  assert.deepEqual(found("  safari "), [512]);
  assert.deepEqual(found("512"), [512, 98]);
  assert.deepEqual(found("#512"), [512]);
  assert.deepEqual(found("#5"), [512, 509]);
  assert.deepEqual(found("50"), [509]);
  assert.deepEqual(found("nothing"), []);
});

const labelled = (...names) => names.map((name) => ({ name, color: "" }));

test("filterIssues keeps the issues that have every chosen label, with the search", () => {
  const issues = [issue(3, { labels: labelled("bug", "ui") }), issue(2, { labels: labelled("bug") }), issue(1, { title: "Login", labels: labelled("ui") })];
  const found = (filter) => numbers(cc.filterIssues(issues, filter));
  assert.deepEqual(found({ labels: [] }), [3, 2, 1]);
  assert.deepEqual(found({ labels: ["bug"] }), [3, 2]);
  assert.deepEqual(found({ labels: ["bug", "ui"] }), [3]);
  assert.deepEqual(found({ labels: ["ui"], search: "login" }), [1]);
  assert.deepEqual(found({ labels: ["docs"] }), []);
});

test("labelCounts lists the labels of the repos, each with how many loaded issues have it", () => {
  const groups = [
    group("me/api", [issue(3, { labels: labelled("bug", "ui") }), issue(2, { labels: labelled("bug") })], {
      labels: [{ name: "bug", color: "d73a4a" }, { name: "docs", color: "0075ca" }, { name: "ui", color: "" }],
    }),
    // A label of the second repo with the name of one of the first counts
    // as the same label; a label on an issue that the repo's 100 left out
    // still shows.
    group("acme/api", [issue(1, { labels: [{ name: "bug", color: "ee0701" }, { name: "rare", color: "aaaaaa" }] })], { labels: [{ name: "bug", color: "ee0701" }] }),
  ];
  assert.deepEqual(cc.labelCounts(groups), [
    { name: "bug", color: "d73a4a", count: 3 },
    { name: "docs", color: "0075ca", count: 0 },
    { name: "ui", color: "", count: 1 },
    { name: "rare", color: "aaaaaa", count: 1 },
  ]);
  assert.deepEqual(cc.labelCounts([]), []);
});

test("issueLayout shows only the issues that match the search, and drops a repo with none", () => {
  const layout = cc.issueLayout([group("acme/api", [issue(3, { title: "Login" }), issue(2)]), group("acme/web", [issue(4)])], { search: "login" });
  assert.deepEqual(numbers(layout.items), [3]);
  assert.deepEqual(layout.lines.map((l) => l.kind), ["repo", "issue"]);
  assert.equal(layout.lines[0].count, 1);
});

test("long labels are cut to the room the title leaves", () => {
  const labels = ["bug", "ui", "good first issue"].map((name) => ({ name, color: "" }));
  const found = cc.issueLayout([group("acme/api", [issue(512, { title: "Login fails on Safari", labels })])]);
  assert.equal(cc.issueView.rows(found.lines, { items: found.items, selected: 0 }, 45)[1], "  #512 Login fails on Safari   bug, ui, good…");
});

test("toPr reads when a PR merged", () => {
  assert.equal(cc.toPr({ number: 1, url: "u", state: "MERGED", mergedAt: "2026-12-10T12:00:00Z" }).mergedAt, Date.parse("2026-12-10T12:00:00Z"));
  assert.equal(cc.toPr({ number: 1, url: "u", state: "OPEN", mergedAt: null }).mergedAt, 0);
});

test("search shows each PR one time, newest first", async () => {
  const node = (number, updatedAt, state = "OPEN") => ({
    number,
    url: `https://github.com/acme/web/pull/${number}`,
    title: `PR ${number}`,
    state,
    updatedAt,
    repository: { nameWithOwner: "acme/web" },
  });
  const data = {
    open: { nodes: [node(3, "2026-12-10T10:00:00Z"), node(1, "2026-12-01T10:00:00Z"), null] },
    merged: { nodes: [node(2, "2026-12-10T11:00:00Z", "MERGED"), node(3, "2026-12-10T10:00:00Z")] },
  };
  const numbers = ({ prs }) => prs.map((p) => p.number);
  assert.deepEqual(numbers(await searchOf(data)), [2, 3, 1]);
  // A query with its own sort keeps the order: the open PRs, then the merged PRs.
  assert.deepEqual(numbers(await searchOf(data, { query: "is:pr sort:created-asc" })), [3, 1, 2]);
  assert.deepEqual(numbers(await searchOf({ open: { nodes: [node(5, "2026-12-01T00:00:00Z")] } })), [5]);
  assert.deepEqual(await searchOf({}), { prs: [], unlisted: [], hidden: 0 });
});

test("ciState: one failure fails, a running check is pending", () => {
  assert.equal(cc.ciState([]), "");
  assert.equal(cc.ciState(null), "");
  assert.equal(cc.ciState([{ status: "COMPLETED", conclusion: "SUCCESS" }, { state: "SUCCESS" }]), "pass");
  assert.equal(cc.ciState([{ status: "IN_PROGRESS" }, { status: "COMPLETED", conclusion: "SUCCESS" }]), "pending");
  assert.equal(cc.ciState([{ status: "IN_PROGRESS" }, { status: "COMPLETED", conclusion: "FAILURE" }]), "fail");
  assert.equal(cc.ciState([{ state: "PENDING" }]), "pending");
  assert.equal(cc.ciState([{ state: "ERROR" }]), "fail");
});

test("prMarks: conflicts win over CI, and merged shows only its mark", () => {
  const base = { state: "OPEN", review: "APPROVED", ci: "pass", mergeable: "MERGEABLE", comments: 2 };
  assert.deepEqual(cc.prMarks(base), { review: "📝", ci: "✅", comments: "💬" });
  assert.deepEqual(cc.prMarks({ ...base, mergeable: "CONFLICTING" }).ci, "🔀");
  assert.deepEqual(cc.prMarks({ ...base, state: "MERGED" }), { review: "", ci: "🟣", comments: "" });
  assert.deepEqual(cc.prMarks({ ...base, review: "CHANGES_REQUESTED", ci: "", comments: 0 }), {
    review: "✋",
    ci: "",
    comments: "",
  });
  assert.equal(cc.prMarks({ ...base, review: "REVIEW_REQUIRED" }).review, "");
});

test("toPr reads a search node, and removes control characters from text", () => {
  const pr = cc.toPr({
    number: 7,
    title: "fix:\x1b]0;evil\x07 the\nthing",
    url: "https://github.com/acme/web/pull/7",
    state: "OPEN",
    isDraft: true,
    mergeable: "MERGEABLE",
    reviewDecision: "APPROVED",
    updatedAt: "2026-12-01T10:00:00Z",
    repository: { nameWithOwner: "acme/web" },
    headRefName: "fix/thing",
    headRepository: { nameWithOwner: "me/web" },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ state: "SUCCESS" }] } } } }] },
    reviewThreads: { nodes: [{ isResolved: false }, { isResolved: true }] },
  });
  assert.equal(pr.title, "fix: ]0;evil the thing");
  assert.equal(pr.repo, "acme/web");
  assert.equal(pr.branch, "fix/thing");
  assert.equal(pr.headRepo, "me/web");
  assert.equal(pr.draft, true);
  assert.equal(pr.ci, "pass");
  assert.equal(pr.comments, 1);
  assert.equal(pr.updatedAt, Date.parse("2026-12-01T10:00:00Z"));
});

test("remoteRepo reads each URL form of a GitHub remote", () => {
  assert.equal(cc.remoteRepo("git@github.com:Acme/Web.git"), "acme/web");
  assert.equal(cc.remoteRepo("https://github.com/acme/web"), "acme/web");
  assert.equal(cc.remoteRepo("https://github.com/acme/web.git/"), "acme/web");
  assert.equal(cc.remoteRepo("ssh://git@github.com/acme/my.repo.git"), "acme/my.repo");
  assert.equal(cc.remoteRepo("nothing"), "");
});

test("worksOn needs the branch and a remote of the repo or of the fork", () => {
  const pr = { branch: "fix/x", repo: "Acme/Web", headRepo: "me/web" };
  assert.equal(cc.worksOn({ branches: ["fix/x"], repos: ["acme/web"] }, pr), true);
  assert.equal(cc.worksOn({ branches: ["wt/x", "fix/x"], repos: ["me/web"] }, pr), true);
  assert.equal(cc.worksOn({ branches: ["fix/x"], repos: ["other/web"] }, pr), false);
  assert.equal(cc.worksOn({ branches: ["main"], repos: ["acme/web"] }, pr), false);
  assert.equal(cc.worksOn({ branches: ["fix/x"], repos: ["acme/web"] }, null), false);
});

// A tab with a pane on the left and two panes on the right, one over the
// other, as session.view gives it.
const WINDOW = {
  window_id: "window:1",
  layers: [
    {
      kind: "tiled",
      blocks: [{ block_id: "a" }, { block_id: "b" }, { block_id: "c" }],
      layout: {
        rect: [0, 0, 1, 1],
        split: {
          before: { rect: [0, 0, 0.5, 1], block_id: "a" },
          after: {
            rect: [0.5, 0, 0.5, 1],
            split: {
              before: { rect: [0.5, 0, 0.5, 0.5], block_id: "b" },
              after: { rect: [0.5, 0.5, 0.5, 0.5], block_id: "c" },
            },
          },
        },
      },
    },
    { kind: "floating", blocks: [{ block_id: "f" }] },
  ],
};

test("rightEdge finds the top pane at the right edge, and can skip one", () => {
  assert.equal(cc.rightEdge(WINDOW), "b");
  assert.equal(cc.rightEdge(WINDOW, "b"), "c");
  assert.equal(cc.rightEdge({ layers: [{ kind: "tiled", layout: { rect: [0, 0, 1, 1], block_id: "z" } }] }), "z");
  assert.equal(cc.rightEdge(undefined), "");
});

test("blocksOf lists the blocks of all layers", () => {
  assert.deepEqual(cc.blocksOf(WINDOW), ["a", "b", "c", "f"]);
  assert.deepEqual(cc.blocksOf(null), []);
});

test("splitRatio keeps the width of the list, within limits", () => {
  assert.equal(cc.splitRatio(0, 100), 0.62);
  assert.equal(cc.splitRatio(40, 0), 0.62);
  assert.equal(cc.splitRatio(40, 160), 0.75);
  assert.equal(cc.splitRatio(10, 200), 0.8);
  assert.equal(cc.splitRatio(150, 160), 0.25);
});

test("panesOf lists terminal panes with their tab, and marks remote panes", () => {
  const panes = cc.panesOf({
    host_id: "h1",
    sessions: [
      {
        session_id: "s1",
        windows: [
          {
            window_id: "w1",
            focused_block_id: "b2",
            blocks: [
              { block_id: "b1", terminal: true, host_id: "h1", cwd: "/x" },
              { block_id: "b2", terminal: true, host_id: "h2", cwd: "/y" },
              { block_id: "b3", terminal: false },
            ],
          },
        ],
      },
    ],
  });
  assert.equal(panes.length, 2);
  assert.deepEqual(
    panes.map((p) => [p.block_id, p.session_id, p.window_id, p.focused, p.remote]),
    [
      ["b1", "s1", "w1", false, false],
      ["b2", "s1", "w1", true, true],
    ],
  );
});

test("width and fit count emoji as two cells", () => {
  assert.equal(cc.width("✅ ok"), 5);
  assert.equal(cc.width("é"), 1);
  assert.equal(cc.fit("hello world", 8), "hello w…");
  assert.equal(cc.fit("hello world", 7), "hello…");
  assert.equal(cc.fit("✅✅✅", 5), "✅✅…");
  assert.equal(cc.fit("short", 10), "short");
  assert.equal(cc.fit("x", 0), "");
});

test("wrap breaks at the separator, then at spaces, then anywhere", () => {
  const sep = " · ";
  assert.deepEqual(cc.wrap("short", 20, 3), ["short"]);
  assert.deepEqual(cc.wrap("", 20, 3), [""]);
  // Lines break between the parts, and the separator does not start or end a line.
  assert.deepEqual(cc.wrap("fix/login → main · +120 −30 · 4 files · @ann", 20, 3, sep), ["fix/login → main", "+120 −30 · 4 files", "@ann"]);
  // A part longer than a line breaks at its spaces.
  assert.deepEqual(cc.wrap("Merge #5 of acme/web: s squash · c merge", 20, 3, sep), ["Merge #5 of", "acme/web: s squash", "c merge"]);
  // A word longer than a line breaks anywhere, by cells.
  assert.deepEqual(cc.wrap("abcdefghij", 4, 3), ["abcd", "efgh", "ij"]);
  assert.deepEqual(cc.wrap("✅✅✅", 4, 3), ["✅✅", "✅"]);
  for (const line of cc.wrap("one two three four five six seven", 9, 9)) assert.ok(cc.width(line) <= 9, line);
});

test("wrap ends its last line with … when text is left over", () => {
  assert.deepEqual(cc.wrap("aaa bbb ccc ddd eee", 7, 2), ["aaa bbb", "ccc dd…"]);
  assert.deepEqual(cc.wrap("a b c d e f", 3, 2), ["a b", "c…"]);
  assert.deepEqual(cc.wrap("anything", 0, 3), []);
  assert.deepEqual(cc.wrap("anything", 10, 0), []);
});

test("keys reads arrows, mouse reports, Escape and plain keys", () => {
  const got = [...cc.keys("\x1b[Aj\x1b[<0;12;5M\x1b[<64;1;1M\x1b[99~\x1bq")];
  assert.deepEqual(got, [
    "up",
    "j",
    { button: 0, row: 5, press: true },
    { button: 64, row: 1, press: true },
    "",
    "esc",
    "q",
  ]);
});

test("makeConfig reads review_query and merge_method", () => {
  assert.equal(cc.makeConfig({}).review_query, "is:pr is:open review-requested:@me archived:false");
  assert.equal(cc.makeConfig({ review_query: "" }).review_query, "");
  assert.equal(cc.makeConfig({ review_query: 3 }).review_query, "is:pr is:open review-requested:@me archived:false");
  assert.equal(cc.makeConfig({}).merge_method, "squash");
  assert.equal(cc.makeConfig({ merge_method: "rebase" }).merge_method, "rebase");
  assert.equal(cc.makeConfig({ merge_method: "--admin" }).merge_method, "squash");
});

test("reviewQuery has the excluded repos and drafts of query, and is empty when off", () => {
  const cfg = cc.makeConfig({ exclude_repos: ["acme/web"], show_drafts: false });
  assert.equal(
    cc.reviewQuery(cfg),
    "is:pr is:open review-requested:@me archived:false -repo:acme/web draft:false sort:updated-desc",
  );
  assert.equal(cc.reviewQuery(cc.makeConfig({ review_query: "" })), "");
});

test("search puts review requests first, once, and marks PRs by other people", async () => {
  const node = (number, updatedAt, author) => ({
    number,
    url: `https://github.com/acme/web/pull/${number}`,
    title: `PR ${number}`,
    state: "OPEN",
    updatedAt,
    author: author === null ? null : { login: author },
    repository: { nameWithOwner: "acme/web" },
  });
  const data = {
    viewer: { login: "Me" },
    open: { nodes: [node(1, "2026-12-10T12:00:00Z", "me"), node(2, "2026-12-10T09:00:00Z", "ann")] },
    review: { nodes: [node(3, "2026-12-01T10:00:00Z", "bob"), node(2, "2026-12-10T09:00:00Z", "ann"), node(4, "2026-12-09T10:00:00Z", null)] },
  };
  const { prs } = await searchOf(data);
  assert.deepEqual(
    prs.map((p) => [p.number, p.section, p.author, p.byOther]),
    [
      [2, "review", "ann", true],
      [4, "review", "ghost", true],
      [3, "review", "bob", true],
      [1, "mine", "me", false],
    ],
  );
  // Without a viewer, no PR counts as someone else's.
  assert.equal((await searchOf({ open: data.open })).prs[1].byOther, false);
});

test("search counts what each search left out", async () => {
  const nodes = (n) => Array.from({ length: n }, () => ({}));
  assert.equal((await searchOf({ open: { issueCount: 73, nodes: nodes(50) }, review: { issueCount: 2, nodes: nodes(2) } })).hidden, 23);
  assert.equal((await searchOf({ open: { issueCount: 3, nodes: nodes(3) }, merged: { issueCount: 60, nodes: nodes(50) } })).hidden, 10);
});

test("toPr reads the details of a PR", () => {
  const pr = cc.toPr(
    {
      number: 9,
      title: "feat: x",
      url: "https://github.com/acme/web/pull/9",
      state: "OPEN",
      author: { login: "ann" },
      baseRefName: "main",
      additions: 12,
      deletions: 3,
      changedFiles: 2,
      labels: { nodes: [{ name: "bug" }, { name: "ui\x1b[31m" }] },
      mergeStateStatus: "BEHIND",
      repository: { nameWithOwner: "acme/web" },
      reviewThreads: { totalCount: 140, nodes: [{ isResolved: false }] },
    },
    "review",
  );
  assert.equal(pr.section, "review");
  assert.equal(pr.author, "ann");
  assert.equal(pr.base, "main");
  assert.deepEqual([pr.additions, pr.deletions, pr.files], [12, 3, 2]);
  assert.deepEqual(pr.labels, ["bug", "ui [31m"]);
  assert.equal(pr.mergeState, "BEHIND");
  assert.equal(pr.moreComments, true);
});

test("detailLine says branch, size, author, review, merge state and labels", () => {
  const pr = {
    state: "OPEN",
    branch: "fix/login",
    base: "main",
    additions: 120,
    deletions: 30,
    files: 4,
    author: "ann",
    review: "REVIEW_REQUIRED",
    mergeState: "BEHIND",
    comments: 2,
    moreComments: false,
    labels: ["bug", "ui"],
  };
  assert.equal(
    cc.detailLine(pr),
    "fix/login → main · +120 −30 · 4 files · @ann · review required · behind main · 2 unresolved threads · bug, ui",
  );
  assert.equal(
    cc.detailLine({ ...pr, review: "", mergeState: "CLEAN", comments: 1, moreComments: true, labels: [], files: 1 }),
    "fix/login → main · +120 −30 · 1 file · @ann · ready to merge · at least 1 unresolved threads",
  );
  assert.equal(cc.detailLine({ ...pr, state: "MERGED", labels: [] }), "fix/login → main · +120 −30 · 4 files · @ann · merged");
  assert.equal(cc.detailLine({ ...pr, draft: true, labels: [] }), "fix/login → main · +120 −30 · 4 files · @ann · draft");
  assert.equal(cc.detailLine(null), "");
  // The same conflict rule as m: CONFLICTING counts while the state is UNKNOWN.
  assert.match(cc.detailLine({ ...pr, mergeable: "CONFLICTING", mergeState: "UNKNOWN", labels: [] }), /· review required · merge conflicts ·/);
});

// A PR that GitHub blocks, by someone else, in a repo that allows all methods.
const blockedPr = {
  number: 5,
  repo: "acme/web",
  url: "https://github.com/acme/web/pull/5",
  base: "main",
  state: "OPEN",
  draft: false,
  mergeable: "MERGEABLE",
  mergeState: "BLOCKED",
  byOther: true,
  canAdmin: false,
  methods: [],
};

// A fake GitHub port: branchRules answers with `rules` and `rulesets`, and
// each action is recorded in `sent`.
function fakeGithub({ rules = [], rulesets = [], fail = null } = {}) {
  const sent = [];
  return {
    sent,
    branchRules: async () => (fail ? Promise.reject(new Error(fail)) : { rules, rulesets }),
    merge: async (pr, method, { admin = false } = {}) => {
      if (fail) throw new Error(fail);
      sent.push(["merge", pr.number, method, admin]);
    },
    approve: async (pr) => {
      if (fail) throw new Error(fail);
      sent.push(["approve", pr.number]);
    },
  };
}

const ask = (kind, pr, opts = {}) =>
  cc.question(kind, pr, { cfg: cc.makeConfig(opts.cfg || {}), github: opts.github || fakeGithub() });

test("m asks for the methods the repository allows, merge_method first", async () => {
  const q = await ask("merge", blockedPr);
  assert.equal(q.prompt, "Merge #5 of acme/web: s squash · c merge commit · r rebase · any other key cancels");
  assert.equal(q.danger, false);
  assert.deepEqual(Object.keys(q.answers), ["s", "c", "r"]);
  assert.deepEqual([q.answers.c.method, q.answers.c.admin], ["merge", false]);
  const keys = async (pr, cfg) => Object.keys((await ask("merge", pr, { cfg })).answers);
  assert.deepEqual(await keys(blockedPr, { merge_method: "rebase" }), ["r", "c", "s"]);
  assert.deepEqual(await keys({ ...blockedPr, methods: ["merge", "rebase"] }), ["c", "r"]);
});

test("m and M refuse what GitHub would refuse, and say why", async () => {
  const message = async (kind, pr) => (await ask(kind, pr)).message;
  for (const kind of ["merge", "admin"]) {
    assert.match(await message(kind, { ...blockedPr, draft: true }), /#5 is a draft/);
    assert.match(await message(kind, { ...blockedPr, state: "MERGED" }), /#5 is merged/);
    assert.match(await message(kind, { ...blockedPr, mergeable: "CONFLICTING" }), /#5 has merge conflicts/);
    // GitHub can say DIRTY before it says CONFLICTING: one rule for both.
    assert.match(await message(kind, { ...blockedPr, mergeable: "UNKNOWN", mergeState: "DIRTY" }), /#5 has merge conflicts/);
  }
  assert.match(await message("admin", { ...blockedPr, mergeState: "CLEAN" }), /#5 is ready to merge: m merges it without admin/);
});

test("a asks for y, and refuses your own PR or a closed one", async () => {
  const q = await ask("approve", blockedPr);
  assert.match(q.prompt, /^Approve #5 of acme\/web by @/);
  assert.deepEqual(Object.keys(q.answers), ["y"]);
  assert.match((await ask("approve", { ...blockedPr, byOther: false })).message, /your own PR/);
  assert.match((await ask("approve", { ...blockedPr, state: "CLOSED" })).message, /#5 is closed/);
});

test("M asks in red when you can bypass every ruleset that blocks the merge", async () => {
  // An org baseline (no force push, no deletion) and a PR gate (reviews and
  // checks), as GitHub lists them. viewerCanMergeAsAdmin is false for a PR
  // that only rulesets block, also for a bypass actor: the ruleset decides.
  const rules = [
    { type: "non_fast_forward", ruleset_id: 1 },
    { type: "deletion", ruleset_id: 1 },
    { type: "pull_request", ruleset_id: 2 },
    { type: "required_status_checks", ruleset_id: 2 },
  ];
  const baseline = { id: 1, name: "baseline", current_user_can_bypass: "never" };
  const gate = (bypass) => ({ id: 2, name: "pr-gate", current_user_can_bypass: bypass });
  const admin = (rulesets, pr = blockedPr) => ask("admin", pr, { github: fakeGithub({ rules, rulesets }) });

  const q = await admin([baseline, gate("pull_requests_only")]);
  assert.equal(q.danger, true);
  // The keys come first, so a narrow pane cuts the explanation, not the keys.
  assert.equal(q.prompt, "ADMIN MERGE #5 of acme/web: s squash · c merge commit · r rebase · any other key cancels · goes past pr-gate on main");
  assert.deepEqual([q.answers.s.method, q.answers.s.admin], ["squash", true]);
  assert.ok((await admin([gate("always")])).prompt);
  assert.equal((await admin([gate("never")], { ...blockedPr, canAdmin: true })).message, "Cannot merge #5 as admin: you cannot bypass pr-gate on main");
});

test("M falls back to classic branch protection, and says when it cannot read the rules", async () => {
  const none = fakeGithub();
  assert.match((await ask("admin", { ...blockedPr, canAdmin: true }, { github: none })).prompt, /past the rules of main/);
  assert.equal((await ask("admin", blockedPr, { github: none })).message, "Cannot merge #5 as admin: GitHub does not let you merge past the rules of main");
  const down = fakeGithub({ fail: "HTTP 502" });
  assert.equal((await ask("admin", blockedPr, { github: down })).message, "Could not read the rules of main in acme/web: HTTP 502");
});

test("perform sends the chosen answer to GitHub and says how it went", async () => {
  const github = fakeGithub();
  const q = await ask("merge", blockedPr);
  assert.equal(q.answers.s.doing, "Merging (squash)");
  assert.deepEqual(await cc.perform(q.answers.s, blockedPr, github), { ok: true, message: "Merged (squash) #5" });
  const y = (await ask("approve", blockedPr)).answers.y;
  assert.deepEqual(await cc.perform(y, blockedPr, github), { ok: true, message: "Approved #5" });
  assert.deepEqual(github.sent, [
    ["merge", 5, "squash", false],
    ["approve", 5],
  ]);
  const refused = await cc.perform(q.answers.s, blockedPr, fakeGithub({ fail: "Pull request is not mergeable" }));
  assert.deepEqual(refused, { ok: false, message: "Could not merge #5: Pull request is not mergeable" });
});

test("perform in demo mode says that nothing was sent", async () => {
  const q = await ask("merge", blockedPr);
  assert.deepEqual(await cc.perform(q.answers.s, blockedPr, cc.githubDemo()), {
    ok: false,
    message: "Demo data: #5 is made up, nothing was sent",
  });
});

test("toPr reads the merge methods and the admin merge of a PR", () => {
  const pr = cc.toPr({
    number: 1,
    url: "u",
    viewerCanMergeAsAdmin: true,
    repository: { nameWithOwner: "a/b", squashMergeAllowed: true, mergeCommitAllowed: false, rebaseMergeAllowed: true },
  });
  assert.deepEqual(pr.methods, ["squash", "rebase"]);
  assert.equal(pr.canAdmin, true);
  assert.deepEqual(cc.toPr({ number: 1, url: "u", repository: { nameWithOwner: "a/b" } }).methods, []);
  const all = { nameWithOwner: "a/b", squashMergeAllowed: true, mergeCommitAllowed: true, rebaseMergeAllowed: true };
  assert.deepEqual(cc.toPr({ number: 1, url: "u", repository: all }).methods, ["squash", "merge", "rebase"]);
  assert.deepEqual(
    cc.toPr({ number: 1, url: "u", repository: { ...all, squashMergeAllowed: false, rebaseMergeAllowed: false } }).methods,
    ["merge"],
  );
});

test("rulesPath keeps the slashes of a branch and encodes the rest", () => {
  assert.equal(cc.rulesPath("acme/web", "main"), "repos/acme/web/rules/branches/main?per_page=100");
  assert.equal(cc.rulesPath("acme/web", "release/v1#2"), "repos/acme/web/rules/branches/release/v1%232?per_page=100");
});

test("scopeLabel says which repo the list shows", () => {
  assert.equal(cc.scopeLabel("all", ["acme/web"]), "");
  assert.equal(cc.scopeLabel("repo", null), "finding the repo of this tab…");
  assert.equal(cc.scopeLabel("repo", []), "no repo in this tab, showing all");
  assert.equal(cc.scopeLabel("repo", ["acme/web"]), "acme/web");
  assert.equal(cc.scopeLabel("repo", ["me/web", "acme/web"]), "me/web +1");
});

test("helpLines lists every key, the marks and the configuration, within the width", () => {
  const lines = cc.helpLines(70);
  const text = lines.join("\n");
  for (const key of ["⏎  o", "m ", "M ", "a ", "f ", "r ", "h  ?", "q  Esc"]) assert.ok(text.includes(`  ${key}`), key);
  for (const mark of ["📝", "✋", "✅", "❌", "🟡", "🔀", "💬", "🟣"]) assert.ok(text.includes(mark), mark);
  assert.ok(text.includes("is:pr is:open author:@me archived:false"));
  for (const line of lines) assert.ok(cc.width(line) <= 70, line);
});

// The view seam: the pane draws and answers keys through its current view.
// A made-up second view shows that the shared parts take each part from it.
function fakeView(over = {}) {
  const calls = [];
  const view = {
    name: "things",
    header: () => ({ title: "Things", count: " 3 +1 more", note: "here" }),
    rows: (lines, s, w) => lines.map((l) => `row ${l.name} ${w}${l.index === s.selected ? " *" : ""}`),
    empty: () => ["nothing here"],
    detail: (item) => (item ? `about ${item.name}` : ""),
    hint: () => "x things",
    help: () => ({ keys: [["x", "Do a thing"]], mouse: [["Click", "Pick a thing"]], tables: [["Kinds", [["t", "A thing"]]]] }),
    keys: { x: (s) => calls.push(["x", s.selected]) },
    open: (item) => calls.push(["open", item.name]),
    click: (item) => calls.push(["click", item.name]),
    ...over,
  };
  return { view, calls };
}

// A pane state on `view`, with three things in one group. `load` is the
// view's load status.
function paneOf(view, { load = {}, ...over } = {}) {
  const items = ["a", "b", "c"].map((name) => ({ name, url: `u/${name}` }));
  return {
    view,
    cfg: cc.makeConfig({}),
    items,
    lines: [{ kind: "group", name: "g" }, ...items.map((item, index) => ({ kind: "thing", name: item.name, index }))],
    selected: 1,
    selectedUrl: "u/b",
    scroll: 0,
    loads: { [view.name]: { loaded: true, loading: false, error: "", fetchedAt: 0, again: false, ...load } },
    confirm: null,
    flash: "",
    help: false,
    helpScroll: 0,
    input: 0,
    ...over,
  };
}

test("the header takes its title, count and note from the view, and keeps the status", () => {
  const { view } = fakeView();
  assert.equal(cc.header(40, paneOf(view)), " Things 3 +1 more · here".padEnd(40));
  assert.match(cc.header(40, paneOf(view, { load: { loading: true } })), /^ Things 3 \+1 more · here +refreshing…$/);
  assert.equal(cc.header(20, paneOf(fakeView({ header: () => ({ title: "Things", count: "", note: "" }) }).view)), " Things".padEnd(20));
});

test("the body draws the visible lines with the view's rows, and its empty lines when there are none", () => {
  const { view } = fakeView();
  assert.deepEqual(cc.body(30, 10, paneOf(view)), ["row g 30", "row a 30", "row b 30 *", "row c 30"]);
  assert.deepEqual(cc.body(30, 10, paneOf(view, { items: [], lines: [] })), ["nothing here"]);
});

test("the body scrolls to the selected item, with the heading above the first one", () => {
  const { view } = fakeView();
  const s = paneOf(view, { selected: 2, selectedUrl: "u/c" });
  assert.deepEqual(cc.body(30, 2, s), ["row b 30", "row c 30 *"]);
  s.selected = 0;
  assert.deepEqual(cc.body(30, 2, s), ["row g 30", "row a 30 *"]);
});

test("the help panel takes the place of the view's rows", () => {
  const { view } = fakeView();
  const lines = cc.body(40, 50, paneOf(view, { help: true }));
  assert.ok(lines.some((l) => l.includes("Do a thing")));
  assert.ok(!lines.some((l) => l.startsWith("row ")));
});

test("the footer has the view's detail of the selected item, then its hint", () => {
  const { view } = fakeView();
  assert.deepEqual(cc.footer(40, paneOf(view)), [" about b", " x things"]);
  assert.deepEqual(cc.footer(40, paneOf(view, { items: [], lines: [] })), [" ", " x things"]);
});

test("the question, the message and the hint of the help are the pane's, not the view's", () => {
  const { view } = fakeView();
  const asking = { prompt: "Sure? y does it", choices: {}, danger: false };
  assert.deepEqual(cc.footer(40, paneOf(view, { confirm: asking })), [" about b", " Sure? y does it"]);
  assert.deepEqual(cc.footer(40, paneOf(view, { flash: "Done" })), [" about b", " Done"]);
  assert.deepEqual(cc.footer(60, paneOf(view, { help: true })), [" about b", " ↑↓ scroll  any other key closes the help"]);
});

test("a key the view binds goes to the view; one it does not bind does nothing", () => {
  const { view, calls } = fakeView();
  const s = paneOf(view);
  const quit = () => calls.push(["quit"]);
  cc.onKey("x", quit, s);
  cc.onKey("m", quit, s);
  cc.onKey("f", quit, s);
  assert.deepEqual(calls, [["x", 1]]);
  assert.equal(s.confirm, null);
  assert.equal(s.flash, "");
});

test("moving, opening, help and quitting are the pane's keys, for any view", () => {
  const { view, calls } = fakeView({ keys: { j: () => calls.push(["view j"]), q: () => calls.push(["view q"]) } });
  const s = paneOf(view);
  const quit = () => calls.push(["quit"]);
  cc.onKey("j", quit, s);
  assert.deepEqual([s.selected, s.selectedUrl], [2, "u/c"]);
  cc.onKey("g", quit, s);
  assert.deepEqual([s.selected, s.selectedUrl], [0, "u/a"]);
  cc.onKey("\r", quit, s);
  cc.onKey("h", quit, s);
  assert.equal(s.help, true);
  cc.onKey("x", quit, s);
  assert.equal(s.help, false);
  cc.onKey("q", quit, s);
  assert.deepEqual(calls, [["open", "a"], ["quit"]]);
});

// Following through `F`: settings in a temporary home, so the store writes
// there, and a Rex port that can follow and counts what `F` asks of it.
function followPane(t, rex = { ...cc.noRex(), canFollow: true }) {
  const dir = tempDir(t);
  cc.useSettings(cc.settingsOf({ HOME: dir }));
  t.after(() => cc.useSettings(cc.settingsOf({})));
  const asked = [];
  cc.usePorts({ rex: { ...rex, followChanged: async () => asked.push("followChanged") } });
  const stored = () => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, ".local/state/rex/command-center/follow.json"), "utf8"));
    } catch {
      return null;
    }
  };
  return { asked, stored };
}

const quitNot = () => assert.fail("quit");

test("F turns following on and off in any view, says so, remembers it, and asks the Rex port to place the list", (t) => {
  const { asked, stored } = followPane(t);
  const { view, calls } = fakeView({ keys: { F: () => calls.push(["view F"]) } });
  for (const s of [paneOf(view), issuePane()]) {
    t.after(() => clearTimeout(s.flashTimer));
    asked.length = 0;
    assert.doesNotMatch(cc.header(70, s), /following/);
    cc.onKey("F", quitNot, s);
    assert.match(s.flash, /^Following on/);
    assert.match(cc.header(70, s), / · following/);
    assert.deepEqual(stored(), { follow: true });
    cc.onKey("F", quitNot, s);
    assert.match(s.flash, /^Following off: the list stays in this tab/);
    assert.doesNotMatch(cc.header(70, s), /following/);
    assert.deepEqual(stored(), { follow: false });
    assert.deepEqual(asked, ["followChanged", "followChanged"]);
  }
  assert.deepEqual(calls, [], "F is the pane's key, not the view's");
});

test("the choice of F wins over the config's follow and survives a new list; without one, the config's follow applies", (t) => {
  followPane(t);
  const { view } = fakeView();
  const on = cc.makeConfig({ follow: true });
  // No choice yet: the config decides.
  const first = paneOf(view, { cfg: on });
  cc.startFollowing(first);
  assert.match(cc.header(70, first), / · following/);
  t.after(() => clearTimeout(first.flashTimer));
  cc.onKey("F", quitNot, first);
  assert.doesNotMatch(cc.header(70, first), /following/);
  // A new list, and a config read again: the choice stays.
  const next = paneOf(view, { cfg: on });
  cc.startFollowing(next);
  assert.doesNotMatch(cc.header(70, next), /following/);
  next.cfg = cc.makeConfig({ follow: true });
  assert.doesNotMatch(cc.header(70, next), /following/);
});

test("under no-Rex, F changes nothing and says that following needs Rex", (t) => {
  const { asked, stored } = followPane(t, cc.noRex());
  const { view } = fakeView();
  const s = paneOf(view, { cfg: cc.makeConfig({ follow: true }) });
  t.after(() => clearTimeout(s.flashTimer));
  cc.onKey("F", quitNot, s);
  assert.equal(s.flash, "Following needs Rex");
  assert.equal(stored(), null);
  assert.deepEqual(asked, []);
  assert.doesNotMatch(cc.header(70, s), /following/);
});

test("the help lists F and whether the list follows you now, in both views, within the width", (t) => {
  followPane(t);
  for (const view of [cc.prView, cc.issueView]) {
    const s = issuePane({ view });
    t.after(() => clearTimeout(s.flashTimer));
    const follow = () => cc.helpLines(50, s).find((l) => /^ {2}Follow /.test(l)) || "";
    assert.ok(cc.helpLines(50, s).some((l) => /^ {2}F {2,}\S/.test(l)), view.name);
    assert.match(follow(), /stays in its tab \(F follows/);
    cc.onKey("F", quitNot, s);
    assert.match(follow(), /moves to the tab you go to \(F/);
    for (const line of cc.helpLines(50, s)) assert.ok(cc.width(line) <= 50, line);
  }
});

test("under no-Rex the help says that following needs Rex", (t) => {
  followPane(t, cc.noRex());
  const s = issuePane({ view: cc.prView, cfg: cc.makeConfig({ follow: true }) });
  assert.match(cc.helpLines(70, s).find((l) => /^ {2}Follow /.test(l)), /off: following needs Rex/);
});

test("a click selects an item and hands it to the view; a double-click opens it", () => {
  const { view, calls } = fakeView();
  const s = paneOf(view);
  // The list starts on row 3: the heading, then a, b and c.
  const click = (row) => cc.onKey({ button: 0, row, press: true }, () => {}, s);
  click(3);
  assert.deepEqual(calls, []);
  click(6);
  assert.deepEqual([s.selected, s.selectedUrl], [2, "u/c"]);
  click(6);
  assert.deepEqual(calls, [["click", "c"], ["open", "c"]]);
});

test("the pane takes its items, lines and selection from the view's layout", () => {
  const z = { name: "z", url: "u/z" };
  const seen = [];
  const layout = (s) => {
    seen.push([s.selected, s.selectedUrl]);
    return { items: [z], lines: [{ kind: "thing", name: "z", index: 0 }], selected: 0, selectedUrl: "u/z", nextExpiryAt: 0 };
  };
  const s = paneOf(fakeView({ layout }).view);
  cc.relayout(s);
  assert.deepEqual(seen, [[1, "u/b"]]);
  assert.deepEqual([s.items, s.lines, s.selected, s.selectedUrl], [[z], [{ kind: "thing", name: "z", index: 0 }], 0, "u/z"]);
});

test("the PR view's header and hint are the list's as before", () => {
  const prs = [{ url: "u/1" }, { url: "u/2" }];
  const pane = (over) => paneOf(cc.prView, { items: prs, hidden: 0, scope: "all", tabRepos: null, ...over });
  assert.deepEqual(cc.prView.header(pane({})), { title: "Pull requests", count: " 2", note: "" });
  assert.deepEqual(cc.prView.header(pane({ hidden: 7, scope: "repo", tabRepos: ["acme/web"] })), { title: "Pull requests", count: " 2 +7 more", note: "acme/web" });
  assert.equal(cc.prView.header(pane({ load: { loaded: false } })).count, "");
  assert.equal(cc.prView.hint(pane({})), "h help  ↑↓ move  ⏎ open  m merge  M admin  a approve  f this repo  i issues  r refresh  q quit");
  assert.equal(cc.prView.hint(pane({ scope: "repo" })), "h help  ↑↓ move  ⏎ open  m merge  M admin  a approve  f all  i issues  r refresh  q quit");
  assert.deepEqual(Object.keys(cc.prView.keys).sort(), ["M", "a", "f", "i", "m"]);
});

// The issues view, in a pane state of its own. Its `issueGroups` are what
// GitHub has for the tab's repos: they come into the cache on loaded().
const githubHas = new WeakMap();
function issuePane({ issueGroups = [], ...over } = {}) {
  const s = {
    view: cc.issueView,
    cfg: cc.makeConfig({}),
    items: [],
    lines: [],
    selected: 0,
    selectedUrl: "",
    scroll: 0,
    loads: {},
    places: {},
    prs: [],
    hidden: 0,
    scope: "all",
    tabRepos: ["me/api", "acme/api"],
    issueCache: {},
    confirm: null,
    flash: "",
    help: false,
    helpScroll: 0,
    input: 0,
    ...over,
  };
  githubHas.set(s, issueGroups);
  return s;
}
// Put `groups` in the cache of `s` as the issues of its tab repos, fetched
// at `fetchedAt`: each repo gets its group, or none when it has none.
function cacheIssues(s, groups, fetchedAt = 0) {
  for (const repo of s.tabRepos) s.issueCache[repo] = { group: groups.find((g) => g.repo.toLowerCase() === repo) || null, fetchedAt };
}
const loaded = (s, status = {}) => {
  s.loads.issues = { loaded: true, loading: false, error: "", fetchedAt: 0, again: false, ...status };
  cacheIssues(s, githubHas.get(s));
  cc.relayout(s);
  return s;
};

test("the issues view's header counts the issues, says how many more there are, and names their repos", () => {
  const s = issuePane({ issueGroups: [group("acme/api", [issue(3), issue(2), issue(1)], { total: 104 })] });
  assert.deepEqual(cc.issueView.header(s), { title: "Issues", count: "", note: "me/api +1" });
  loaded(s);
  assert.deepEqual(cc.issueView.header(s), { title: "Issues", count: " 3 +101 more", note: "acme/api" });
  s.issueCache["acme/api"].group.total = 3;
  assert.equal(cc.issueView.header(s).count, " 3");
  assert.match(cc.header(60, s), /^ Issues 3 · acme\/api +$/);
});

test("the issues view says why it has no issues to show", () => {
  const empty = (s) => cc.issueView.empty(s, 60);
  assert.deepEqual(empty(issuePane({ tabRepos: null })), ["  Finding the repo of this tab…"]);
  assert.deepEqual(empty(issuePane({ tabRepos: [] })), ["  No repo in this tab · i back to PRs"]);
  assert.deepEqual(empty(issuePane()), ["  Loading issues…"]);
  assert.deepEqual(empty(issuePane({ issueErrors: { [JSON.stringify(["me/api", "acme/api"])]: "gh timed out" } })), ["  gh timed out", "  r to retry"]);
  assert.deepEqual(empty(loaded(issuePane())), ["  No issues on GitHub for me/api +1", "  issues are turned off, or the repo is not on GitHub"]);
  assert.deepEqual(empty(loaded(issuePane({ issueGroups: [group("acme/api", [])] }))), ["  No open issues in acme/api"]);
});

test("the issues view shows no issues of another tab's repos, and loads the tab's", () => {
  const s = loaded(issuePane({ issueGroups: [group("acme/api", [issue(1)])] }));
  assert.equal(s.items.length, 1);
  s.tabRepos = ["acme/web"];
  cc.relayout(s);
  assert.deepEqual(s.items, []);
  assert.deepEqual(cc.body(60, 10, s), ["  Loading issues…"]);
  assert.equal(cc.issueView.header(s).count, "");
});

test("issueDetail says number, author, assignees, comments and every label", () => {
  const labels = [{ name: "bug", color: "d73a4a" }, { name: "ui", color: "" }];
  assert.equal(cc.issueDetail(issue(512, { assignees: ["teemu"], comments: 4, labels })), "#512 · @maija · assigned @teemu · 4 comments · bug, ui");
  assert.equal(cc.issueDetail(issue(512, { assignees: ["teemu", "olli"], comments: 1 })), "#512 · @maija · assigned @teemu, @olli · 1 comment");
  assert.equal(cc.issueDetail(issue(512)), "#512 · @maija");
  assert.equal(cc.issueDetail(null), "");
});

test("the issues view's detail line wraps to a second line, and the list gets shorter for it", () => {
  const labels = ["bug", "ui", "good first issue", "needs design"].map((name) => ({ name, color: "" }));
  const s = loaded(issuePane({ issueGroups: [group("acme/api", [issue(512, { assignees: ["teemu", "olli"], comments: 12, labels })])] }));
  assert.deepEqual(cc.footer(40, s), [" #512 · @maija · assigned @teemu, @olli", " 12 comments · bug, ui, good first issu…", " h help  ↑↓ move  ⏎ open  / search  l l…"]);
  assert.deepEqual(cc.footer(100, s).length, 2);
});

test("the issues view's hint goes back to PRs, and m, M, a and f do nothing in it", () => {
  const s = loaded(issuePane({ issueGroups: [group("acme/api", [issue(2), issue(1)])] }));
  assert.equal(cc.issueView.hint(s), "h help  ↑↓ move  ⏎ open  / search  l labels  i PRs  r refresh  q quit");
  assert.deepEqual(Object.keys(cc.issueView.keys), ["i", "/", "l"]);
  const before = JSON.stringify(s);
  for (const key of ["m", "M", "a", "f"]) cc.onKey(key, () => assert.fail("quit"), s);
  assert.equal(JSON.stringify({ ...s, input: 0 }), JSON.stringify({ ...JSON.parse(before), input: 0 }));
  const help = cc.helpLines(70, s).join("\n");
  assert.ok(help.includes("Open the selected issue"));
  for (const key of ["m ", "M ", "a ", "f "]) assert.ok(!help.includes(`  ${key} `), key);
});

// The `/` search of the issues view: the field in the footer, and what it
// does to the list.
const searchPane = () =>
  loaded(
    issuePane({
      tabRepos: ["acme/api"],
      issueGroups: [group("acme/api", [issue(512, { title: "Login fails" }), issue(509, { title: "Docs" }), issue(507, { title: "Slow login" })])],
    }),
  );
const type = (s, text) => {
  for (const key of text) cc.onKey(key, () => assert.fail("quit"), s);
};

test("/ opens a search field in the footer that filters the issues on every key, and takes every key", () => {
  const s = searchPane();
  cc.onKey("/", () => assert.fail("quit"), s);
  assert.equal(cc.footer(60, s).at(-1), " /   ⏎ keep  Esc clear");
  type(s, "lo");
  assert.deepEqual(numbers(s.items), [512, 507]);
  type(s, "g");
  assert.equal(cc.footer(60, s).at(-1), " /log   ⏎ keep  Esc clear");
  // Keys the list binds go to the field while it is open.
  type(s, "qijh");
  assert.equal(s.view, cc.issueView);
  assert.equal(s.help, false);
  assert.deepEqual(s.items, []);
  for (let i = 0; i < 4; i += 1) cc.onKey("\x7f", () => assert.fail("quit"), s);
  assert.equal(cc.footer(60, s).at(-1), " /log   ⏎ keep  Esc clear");
  assert.deepEqual(numbers(s.items), [512, 507]);
  assert.match(cc.header(60, s), /^ Issues 2 · acme\/api · "log" /);
  // In a narrow pane, the field shows the end of the text, without its keys.
  type(s, "in fails");
  assert.equal(cc.footer(12, s).at(-1), " /gin fails ");
  assert.equal(cc.footer(11, s).at(-1), " /in fails ");
});

test("⏎ keeps the search, / edits it again, and Esc clears it, in the field or in the list", () => {
  const s = searchPane();
  const quits = [];
  const quit = () => quits.push("quit");
  type(s, "/log\r");
  assert.equal(cc.footer(80, s).at(-1), " h help  ↑↓ move  ⏎ open  / search  l labels  i PRs  r refresh  q quit");
  cc.onKey("j", quit, s);
  assert.equal(s.items[s.selected].number, 507, "the keys move through the list again");
  type(s, "/");
  assert.equal(cc.footer(60, s).at(-1), " /log   ⏎ keep  Esc clear");
  cc.onKey("esc", quit, s);
  assert.deepEqual(numbers(s.items), [512, 509, 507]);
  assert.match(cc.header(60, s), /^ Issues 3 · acme\/api +$/);
  type(s, "/docs\r");
  assert.deepEqual(numbers(s.items), [509]);
  cc.onKey("esc", quit, s);
  assert.deepEqual(numbers(s.items), [512, 509, 507]);
  assert.deepEqual(quits, []);
  cc.onKey("esc", quit, s);
  assert.deepEqual(quits, ["quit"], "Esc with no search closes the list");
});

test("the selection stays on its issue while it matches, and goes to the first match when it does not", () => {
  const s = searchPane();
  cc.onKey("G", () => {}, s);
  assert.equal(s.items[s.selected].number, 507);
  type(s, "/login");
  assert.equal(s.items[s.selected].number, 507);
  cc.onKey("esc", () => {}, s);
  type(s, "/docs\r");
  assert.equal(s.items[s.selected].number, 509);
  type(s, "/");
  cc.onKey("esc", () => {}, s);
  assert.equal(s.items[s.selected].number, 509);
});

test("when nothing matches the search, the list says so and that Esc clears it", () => {
  const s = searchPane();
  type(s, "/zzz\r");
  assert.deepEqual(cc.body(60, 10, s), ['  No issues match "zzz"', "  Esc clears the search"]);
});

test("each tab's repos keep their own search, and coming back restores it", () => {
  const s = searchPane();
  type(s, "/login\r");
  s.tabRepos = ["acme/web"];
  cacheIssues(s, [group("acme/web", [issue(4, { title: "Web" })])]);
  cc.relayout(s);
  assert.deepEqual(numbers(s.items), [4]);
  assert.doesNotMatch(cc.header(60, s), /"/);
  s.tabRepos = ["acme/api"];
  cc.relayout(s);
  assert.deepEqual(numbers(s.items), [512, 507]);
  assert.match(cc.header(60, s), /"login"/);
});

// The `l` label picker of the issues view.
const labelPane = () =>
  loaded(
    issuePane({
      tabRepos: ["acme/api"],
      issueGroups: [
        group("acme/api", [issue(512, { title: "Login fails", labels: labelled("bug", "ui") }), issue(509, { labels: labelled("docs") }), issue(507, { labels: labelled("bug") })], {
          labels: labelled("bug", "docs", "ui"),
        }),
      ],
    }),
  );
const press = (s, ...keys) => {
  for (const key of keys) cc.onKey(key, () => assert.fail("quit"), s);
};

test("l opens a picker of the labels with their counts over the list, and takes every key", () => {
  const s = labelPane();
  press(s, "l");
  assert.deepEqual(cc.body(40, 10, s), [" LABELS", "  [ ] bug   2", "  [ ] docs  1", "  [ ] ui    1"]);
  assert.equal(cc.footer(60, s).at(-1), " ↑↓ move  space on/off  ⏎ apply  Esc cancel");
  press(s, "j", "j", " ", "q", "i", "h", "/");
  assert.equal(s.view, cc.issueView);
  assert.deepEqual(cc.body(40, 10, s), [" LABELS", "  [ ] bug   2", "  [ ] docs  1", "  [x] ui    1"]);
  assert.deepEqual(numbers(s.items), [512, 509, 507], "the filter waits for ⏎");
});

test("the picker draws in the narrowest pane without throwing", () => {
  const s = labelPane();
  press(s, "l");
  for (const w of [10, 11, 12, 13]) {
    const lines = cc.body(w, 10, s);
    assert.equal(lines.length, 4, `width ${w}`);
  }
});

test("⏎ applies the labels, an issue must have all of them, and the header shows them", () => {
  const s = labelPane();
  press(s, "l", " ", "\r");
  assert.deepEqual(numbers(s.items), [512, 507]);
  assert.match(cc.header(60, s), /^ Issues 2 · acme\/api · bug +$/);
  press(s, "l", "end", " ", "\r");
  assert.deepEqual(numbers(s.items), [512]);
  assert.match(cc.header(60, s), /^ Issues 1 · acme\/api · bug, ui +$/);
  press(s, "/", "x", "\r");
  assert.match(cc.header(60, s), /^ Issues 0 · acme\/api · bug, ui · "x" +$/);
  assert.equal(cc.footer(70, s).at(-1), " h help  ↑↓ move  ⏎ open  / search  l labels  i PRs  r refresh  q quit");
});

test("Esc in the picker leaves the label filter as it was", () => {
  const s = labelPane();
  press(s, "l", " ", "\r", "l", " ", "j", " ", "esc");
  assert.deepEqual(numbers(s.items), [512, 507]);
  assert.match(cc.header(60, s), / · bug +$/);
  press(s, "l");
  assert.deepEqual(cc.body(40, 10, s).slice(1, 3), ["  [x] bug   2", "  [ ] docs  1"]);
});

test("when no issue has the labels, the list says so and that l changes them", () => {
  const s = labelPane();
  press(s, "l", " ", "j", " ", "\r");
  assert.deepEqual(cc.body(60, 10, s), ["  No issues match bug, docs", "  l changes the labels"]);
  press(s, "/", "x", "\r");
  assert.deepEqual(cc.body(60, 10, s), ['  No issues match "x" · bug, docs', "  Esc clears the search · l changes the labels"]);
});

test("the picker scrolls to its selection, and says when the repo has no labels", () => {
  const names = Array.from({ length: 12 }, (_, i) => `label-${String(i).padStart(2, "0")}`);
  const s = loaded(issuePane({ tabRepos: ["acme/api"], issueGroups: [group("acme/api", [issue(1)], { labels: labelled(...names) })] }));
  press(s, "l", "end");
  assert.deepEqual(cc.body(40, 4, s), [" LABELS", "  [ ] label-09  0", "  [ ] label-10  0", "  [ ] label-11  0"]);
  press(s, "home");
  assert.deepEqual(cc.body(40, 4, s), [" LABELS", "  [ ] label-00  0", "  [ ] label-01  0", "  [ ] label-02  0"]);
  const bare = loaded(issuePane({ tabRepos: ["acme/api"], issueGroups: [group("acme/api", [issue(1)])] }));
  press(bare, "l");
  assert.deepEqual(cc.body(40, 4, bare), [" LABELS", "  No labels in this repo"]);
  press(bare, "\r");
  assert.deepEqual(numbers(bare.items), [1]);
});

test("each tab's repos keep their own labels, and a label the repo does not have is dropped", async (t) => {
  cc.useSettings(cc.settingsOf({ HOME: tempDir(t), COMMAND_CENTER_DEMO: "1" }));
  t.after(() => cc.useSettings(cc.settingsOf({})));
  const s = labelPane();
  press(s, "l", " ", "\r");
  // Demo's tab: its repo has a bug label, but no label named ui.
  s.tabRepos = ["acme/api-server"];
  cc.relayout(s);
  assert.doesNotMatch(cc.header(60, s), /bug/);
  s.issueFilters[JSON.stringify(["acme/api-server"])].labels = ["bug", "gone"];
  await cc.issueView.load(s);
  cc.relayout(s);
  assert.match(cc.header(70, s), / · acme\/api-server · bug +updated /);
  assert.deepEqual(numbers(s.items), [512, 498, 488]);
});

test("i switches to the issues of the tab's repo and back, loads the view it shows, and remembers it", async (t) => {
  const dir = tempDir(t);
  cc.useSettings(cc.settingsOf({ HOME: dir, COMMAND_CENTER_DEMO: "1" }));
  t.after(() => cc.useSettings(cc.settingsOf({})));
  const s = issuePane({ view: cc.prView, tabRepos: null });
  t.after(() => [s.refreshTimer, s.flashTimer].forEach(clearTimeout));
  const quit = () => assert.fail("quit");
  await cc.onKey("i", quit, s);
  assert.equal(s.view, cc.issueView);
  assert.deepEqual(Object.keys(s.loads), ["issues"], "only the view on screen loads");
  assert.equal(s.flash, "Showing issues");
  assert.match(cc.header(70, s), /^ Issues 8 \+8 more · acme\/api-server /);
  const body = cc.body(70, 20, s);
  assert.equal(body[0], " acme/api-server 8");
  assert.match(body[1], /^ {2}#512 Login fails on Safari/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, ".local/state/rex/command-center/view.json"), "utf8")), { view: "issues" });
  cc.onKey("j", quit, s);
  await cc.onKey("i", quit, s);
  assert.equal(s.view, cc.prView);
  assert.equal(s.flash, "Showing pull requests");
  assert.ok(s.loads.prs.loaded);
  assert.equal(cc.prView.hint(s).includes("i issues"), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, ".local/state/rex/command-center/view.json"), "utf8")), { view: "prs" });
  await cc.onKey("i", quit, s);
  assert.equal(s.items[s.selected].number, 509, "back where you left it");
});

test("on a tab switch the issues view looks up the new tab's repos and shows their issues, with no key", async (t) => {
  cc.useSettings(cc.settingsOf({ HOME: tempDir(t), COMMAND_CENTER_DEMO: "1" }));
  t.after(() => cc.useSettings(cc.settingsOf({})));
  // A tab with no repo, then demo's tab with its made-up repo.
  const s = loaded(issuePane({ tabRepos: [] }));
  t.after(() => clearTimeout(s.refreshTimer));
  assert.deepEqual(cc.body(60, 10, s), ["  No repo in this tab · i back to PRs"]);
  await cc.issueView.tab(s, "w2");
  assert.deepEqual(s.tabRepos, ["acme/api-server"]);
  assert.equal(cc.body(60, 10, s)[0], " acme/api-server 8");
});

// The issues cache. Demo settings give a GitHub port that counts the
// repos each issues call asks for, and a Rex port whose tab repos are
// `tabs[tab]` of the tab you are in, so a test can walk through tabs.
function cachePane(t, { github = cc.githubDemo(), tabs = { w1: ["acme/api-server"] }, snapshot, ...over } = {}) {
  cc.useSettings(cc.settingsOf({ HOME: tempDir(t), COMMAND_CENTER_DEMO: "1" }));
  t.after(() => cc.useSettings(cc.settingsOf({})));
  const asked = [];
  const rex = { ...cc.noRex(), tab: "w1" };
  if (snapshot) rex.snapshot = async () => snapshot;
  Object.defineProperty(rex, "tabRepos", { get: () => tabs[rex.tab] });
  cc.usePorts({ github: { ...github, issues: (repos) => (asked.push(repos), github.issues(repos)) }, rex });
  const clock = { now: 1_000_000 };
  const s = issuePane({ tabRepos: null, now: () => clock.now, ...over });
  t.after(() => [s.refreshTimer, s.flashTimer, s.expiryTimer].forEach(clearTimeout));
  // You go to tab `tab`, and the list hears it.
  const go = (tab, repos) => {
    if (repos) tabs[tab] = repos;
    rex.tab = tab;
    return cc.onTab(tab, s);
  };
  return { s, asked, clock, go };
}

test("a tab whose issues loaded less than refresh_seconds ago shows them with no GitHub call, and older ones load again", async (t) => {
  const { s, asked, clock, go } = cachePane(t, { tabs: { w1: ["acme/api-server"], w2: ["acme/web"] } });
  await cc.issueView.show(s);
  await go("w2");
  assert.deepEqual(asked, [["acme/api-server"], ["acme/web"]]);
  clock.now += (s.cfg.refresh_seconds - 1) * 1000;
  await go("w1");
  assert.equal(asked.length, 2, "fresh: no call");
  assert.equal(cc.body(60, 10, s)[0], " acme/api-server 8");
  clock.now += 2000;
  await go("w2");
  assert.deepEqual(asked.at(-1), ["acme/web"], "stale: loads again");
  assert.equal(asked.length, 3);
});

// A GitHub port whose issues calls wait until the test answers them, in any
// order: `answer(i, groups)` ends call i (0 first), `fail(i, message)` fails it.
function heldGithub() {
  const held = [];
  const github = {
    ...cc.githubDemo(),
    issues: (repos) => new Promise((resolve, reject) => held.push({ repos, resolve, reject })),
  };
  const settle = () => new Promise((r) => setImmediate(r));
  // Call i, once the list has made it.
  const call = async (i) => {
    while (!held[i]) await settle();
    return held[i];
  };
  return {
    github,
    held,
    answer: async (i, groups) => ((await call(i)).resolve(groups), settle()),
    fail: async (i, message) => ((await call(i)).reject(new Error(message)), settle()),
  };
}
const answered = (repos, ...numbersOf) => repos.map((repo, i) => ({ ...group(repo, numbersOf[i].map((n) => issue(n))), asked: repo }));

test("older issues show at once while they load again, and the header says when the issues it shows were fetched", async (t) => {
  const gh = heldGithub();
  const { s, clock, go } = cachePane(t, { github: gh.github, tabs: { w1: ["acme/api"], w2: ["acme/web"] } });
  const at = (h, m) => new Date(2026, 11, 14, h, m).getTime();
  clock.now = at(9, 0);
  const shown = cc.issueView.show(s);
  await gh.answer(0, answered(["acme/api"], [2, 1]));
  await shown;
  clock.now = at(9, 1);
  const moved = go("w2");
  await gh.answer(1, answered(["acme/web"], [7]));
  await moved;
  assert.match(cc.header(60, s), /updated 09:01$/);
  await go("w1");
  assert.equal(gh.held.length, 2, "fresh: no call");
  assert.match(cc.header(60, s), /updated 09:00$/, "when the tab's issues were fetched");
  clock.now = at(9, 3);
  const back = go("w2");
  await new Promise((r) => setImmediate(r));
  assert.equal(gh.held.length, 3, "stale: loads again");
  assert.deepEqual(numbers(s.items), [7], "the cached issues show while it loads");
  assert.match(cc.header(60, s), /refreshing…$/);
  await gh.answer(2, answered(["acme/web"], [8, 7]));
  await back;
  assert.deepEqual(numbers(s.items), [8, 7]);
  assert.match(cc.header(60, s), /updated 09:03$/);
});

test("r loads the issues however fresh they are, and when it fails the cached issues stay under the error", async (t) => {
  const gh = heldGithub();
  const { s } = cachePane(t, { github: gh.github, tabs: { w1: ["acme/api"] } });
  const shown = cc.issueView.show(s);
  await gh.answer(0, answered(["acme/api"], [2, 1]));
  await shown;
  const again = cc.onKey("r", () => assert.fail("quit"), s);
  await gh.fail(1, "error connecting to api.github.com");
  await again;
  assert.equal(gh.held.length, 2);
  assert.deepEqual(numbers(s.items), [2, 1]);
  assert.match(cc.header(60, s), /⚠ error connecting/);
});

test("a failed load's error shows only on its tab: another tab with fresh issues has none, and back on the tab it stays over its issues", async (t) => {
  const gh = heldGithub();
  const { s, go } = cachePane(t, { github: gh.github, tabs: { w1: ["acme/api"], w2: ["acme/web"] } });
  const shown = cc.issueView.show(s);
  await gh.answer(0, answered(["acme/api"], [2, 1]));
  await shown;
  const moved = go("w2");
  await gh.answer(1, answered(["acme/web"], [7]));
  await moved;
  await go("w1");
  const again = cc.onKey("r", () => assert.fail("quit"), s);
  await gh.fail(2, "error connecting to api.github.com");
  await again;
  assert.match(cc.header(60, s), /⚠ error connecting/);
  await go("w2");
  assert.equal(gh.held.length, 3, "fresh: no call");
  assert.deepEqual(numbers(s.items), [7]);
  assert.doesNotMatch(cc.header(60, s), /⚠/, "not the error of w1");
  assert.match(cc.header(60, s), /updated \d\d:\d\d$/);
  await go("w1");
  assert.equal(gh.held.length, 3, "fresh: no call");
  assert.deepEqual(numbers(s.items), [2, 1], "the cached issues stay");
  assert.match(cc.header(60, s), /⚠ error connecting/);
});

test("a tab whose first load failed shows its error in place of the issues only while you are on it", async (t) => {
  const gh = heldGithub();
  const { s, go } = cachePane(t, { github: gh.github, tabs: { w1: ["acme/api"], w2: ["acme/web"] } });
  const shown = cc.issueView.show(s);
  await gh.answer(0, answered(["acme/api"], [2, 1]));
  await shown;
  const moved = go("w2");
  await gh.fail(1, "error connecting to api.github.com");
  await moved;
  assert.deepEqual(cc.body(60, 10, s), ["  error connecting to api.github.com", "  r to retry"]);
  await go("w1");
  assert.deepEqual(numbers(s.items), [2, 1]);
  assert.doesNotMatch(cc.header(60, s), /⚠/);
});

test("a fast walk through tabs ends on the last tab's issues, and the load of an earlier tab never shows", async (t) => {
  const gh = heldGithub();
  const { s, go } = cachePane(t, { github: gh.github, tabs: { w1: ["acme/api"], w2: ["acme/web"], w3: ["acme/docs"] } });
  const settle = () => new Promise((r) => setImmediate(r));
  const walk = [cc.issueView.show(s)];
  await settle();
  walk.push(go("w2"));
  await settle();
  walk.push(go("w3"));
  await settle();
  await gh.answer(0, answered(["acme/api"], [1]));
  assert.deepEqual(numbers(s.items), [], "not another tab's issues");
  assert.deepEqual(cc.body(60, 10, s), ["  Loading issues…"]);
  await gh.answer(1, answered(["acme/docs"], [3]));
  await Promise.all(walk);
  assert.deepEqual(gh.held.map((h) => h.repos), [["acme/api"], ["acme/docs"]], "the tab it passed is not loaded");
  assert.deepEqual(numbers(s.items), [3]);
  assert.match(cc.header(60, s), /^ Issues 1 · acme\/docs /);
});

// Tab repos that the Rex port finds only when the test says: `tabs[tab]` is a
// lookup that waits, and `find(tab, repos)` ends it.
function heldLookups(tabNames) {
  const tabs = {};
  const ends = {};
  for (const tab of tabNames) tabs[tab] = new Promise((r) => (ends[tab] = r));
  const find = (tab, repos) => (ends[tab](repos), new Promise((r) => setImmediate(r)));
  return { tabs, find };
}

test("a fast walk whose lookups end late, back to a tab loaded less than refresh_seconds ago, asks GitHub nothing", async (t) => {
  const lookups = heldLookups(["w2", "w3"]);
  const { s, asked, go } = cachePane(t, { tabs: { w1: ["acme/api-server"], ...lookups.tabs } });
  await cc.issueView.show(s);
  const walk = [go("w2"), go("w3")];
  await lookups.find("w2", ["acme/web"]);
  await lookups.find("w3", ["acme/api-server"]);
  await Promise.all(walk);
  assert.deepEqual(asked, [["acme/api-server"]], "fresh: no call");
  assert.equal(cc.body(60, 10, s)[0], " acme/api-server 8");
});

test("a fast walk whose lookups end late, to a tab not in the cache, loads only that tab's repos", async (t) => {
  const lookups = heldLookups(["w2", "w3"]);
  const { s, asked, go } = cachePane(t, { tabs: { w1: ["acme/api-server"], ...lookups.tabs } });
  await cc.issueView.show(s);
  const walk = [go("w2"), go("w3")];
  await lookups.find("w2", ["acme/web"]);
  await lookups.find("w3", ["acme/docs"]);
  await Promise.all(walk);
  assert.deepEqual(asked, [["acme/api-server"], ["acme/docs"]]);
  assert.equal(cc.issueView.header(s).note, "acme/docs");
});

test("an r pressed while the list looks up the tab's repos loads that tab's issues when the lookup ends, however fresh", async (t) => {
  const lookups = heldLookups(["w2"]);
  const { s, asked, go } = cachePane(t, { tabs: { w1: ["acme/api-server"], ...lookups.tabs } });
  await cc.issueView.show(s);
  const moved = go("w2");
  await cc.onKey("r", () => assert.fail("quit"), s);
  assert.deepEqual(asked, [["acme/api-server"]], "nothing of the last tab");
  await lookups.find("w2", ["acme/api-server"]);
  await moved;
  assert.deepEqual(asked, [["acme/api-server"], ["acme/api-server"]]);
});

test("an r pressed during a lookup that a later tab switch passes loads only the last tab's repos, once", async (t) => {
  const lookups = heldLookups(["w2", "w3"]);
  const { s, asked, go } = cachePane(t, { tabs: { w1: ["acme/api-server"], ...lookups.tabs } });
  await cc.issueView.show(s);
  const walk = [go("w2")];
  await cc.onKey("r", () => assert.fail("quit"), s);
  walk.push(go("w3"));
  await lookups.find("w2", ["acme/web"]);
  await lookups.find("w3", ["acme/api-server"]);
  await Promise.all(walk);
  assert.deepEqual(asked, [["acme/api-server"], ["acme/api-server"]]);
  await go("w1");
  assert.equal(asked.length, 2, "the r is used up: a fresh tab asks nothing");
});

test("the refresh timer, firing while the list looks up the repos of the tab you went to, loads nothing of the last tab", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const lookups = heldLookups(["w2"]);
  const { s, asked, clock, go } = cachePane(t, { tabs: { w1: ["acme/api-server"], ...lookups.tabs } });
  const period = s.cfg.refresh_seconds * 1000;
  await cc.issueView.show(s);
  const moved = go("w2");
  clock.now += period;
  t.mock.timers.tick(period);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(asked, [["acme/api-server"]], "not the last tab's repos");
  await lookups.find("w2", ["acme/web"]);
  await moved;
  assert.deepEqual(asked, [["acme/api-server"], ["acme/web"]]);
});

test("after a tab switch, in the PR view and then i or in the issues view, no issues of the last tab show while the list looks up the repos of this one", async (t) => {
  let lookedUp;
  const lookup = new Promise((r) => (lookedUp = r));
  const { s, go } = cachePane(t, { tabs: { w1: ["acme/api-server"], w2: lookup } });
  await cc.issueView.show(s);
  await cc.onKey("i", () => assert.fail("quit"), s);
  assert.equal(s.view, cc.prView);
  await go("w2");
  const shown = cc.onKey("i", () => assert.fail("quit"), s);
  assert.deepEqual(numbers(s.items), []);
  assert.deepEqual(cc.body(60, 10, s), ["  Finding the repo of this tab…"]);
  assert.doesNotMatch(cc.header(60, s), /acme\/api-server/);
  lookedUp(["acme/web"]);
  await shown;
  assert.equal(cc.issueView.header(s).note, "acme/web");
  assert.ok(s.items.length);
  // The same in the issues view: the next tab's lookup runs.
  let lookedUpNext;
  const next = new Promise((r) => (lookedUpNext = r));
  const moved = go("w3", next);
  assert.deepEqual(numbers(s.items), []);
  assert.deepEqual(cc.body(60, 10, s), ["  Finding the repo of this tab…"]);
  lookedUpNext(["acme/api-server"]);
  await moved;
  assert.equal(cc.body(60, 10, s)[0], " acme/api-server 8");
});

// The PR view over tabs w1, w2 and w3, each a pane in a git checkout of
// acme/web on branch fix/1, fix/2 or fix/3, and a PR of each branch. The
// tab repos come from `tabs`, as in cachePane. The list starts on PR 1.
function prTabsPane(t, { scope, tabs }) {
  const dir = tempDir(t);
  const git = (cwd, ...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, stdio: "ignore" });
  const windows = [1, 2, 3].map((n) => {
    const cwd = path.join(dir, `w${n}`);
    fs.mkdirSync(cwd);
    git(cwd, "init", "-q", "-b", `fix/${n}`);
    git(cwd, "remote", "add", "origin", "git@github.com:acme/web.git");
    git(cwd, "commit", "-q", "--allow-empty", "-m", "start");
    return { window_id: `w${n}`, focused_block_id: `b${n}`, blocks: [{ block_id: `b${n}`, terminal: true, cwd }] };
  });
  const snapshot = { sessions: [{ session_id: "s1", active_window_id: "w1", windows }] };
  const prs = [1, 2, 3].map((n) => pr(n, { repo: "acme/web", branch: `fix/${n}` }));
  const pane = cachePane(t, { tabs, snapshot, view: cc.prView, scope, tabRepos: ["acme/web"], prs });
  pane.s.loads.prs = { loaded: true, loading: false, error: "", fetchedAt: 0, again: false };
  cc.relayout(pane.s);
  return pane;
}

test("in repo scope, a fast walk whose lookups end out of order selects the PR of the tab it ends on", async (t) => {
  const lookups = heldLookups(["w2", "w3"]);
  const { s, go } = prTabsPane(t, { scope: "repo", tabs: { w1: ["acme/web"], ...lookups.tabs } });
  assert.equal(s.selectedUrl, "u1");
  const walk = [go("w2"), go("w3")];
  await lookups.find("w3", ["acme/web"]);
  await lookups.find("w2", ["acme/web"]);
  await Promise.all(walk);
  assert.equal(s.selectedUrl, "u3", "not the PR of w2, whose lookup ended last");
});

test("in all scope, a tab switch selects the PR of the tab", async (t) => {
  const { s, go } = prTabsPane(t, { scope: "all", tabs: { w1: ["acme/web"] } });
  await go("w2");
  assert.equal(s.selectedUrl, "u2");
  await go("w3");
  assert.equal(s.selectedUrl, "u3");
});

test("i back to the PRs searches again only when they are older than refresh_seconds, and the timer loads them when they get old", async (t) => {
  const demo = cc.githubDemo();
  const searches = [];
  const { s, clock } = cachePane(t, { view: cc.prView, github: { ...demo, search: (cfg) => (searches.push(cfg), demo.search(cfg)) } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const quit = () => assert.fail("quit");
  await cc.prView.show(s);
  assert.equal(searches.length, 1);
  await cc.onKey("i", quit, s);
  clock.now += 60 * 1000;
  await cc.onKey("i", quit, s);
  assert.equal(s.view, cc.prView);
  assert.equal(searches.length, 1, "fresh: no search");
  assert.ok(s.items.length, "the PRs show");
  clock.now += (s.cfg.refresh_seconds - 60) * 1000;
  t.mock.timers.tick((s.cfg.refresh_seconds - 60) * 1000);
  await new Promise((r) => setImmediate(r));
  assert.equal(searches.length, 2, "the timer loads them when they get old");
  clearTimeout(s.refreshTimer);
  clock.now += (s.cfg.refresh_seconds + 1) * 1000;
  await cc.onKey("i", quit, s);
  await cc.onKey("i", quit, s);
  assert.equal(searches.length, 3, "stale: searches again");
});

test("a tab with no repo asks GitHub nothing and has no updated time", async (t) => {
  const { s, asked } = cachePane(t, { tabs: { w1: [] } });
  await cc.issueView.show(s);
  assert.deepEqual(asked, []);
  assert.match(cc.header(60, s), /^ Issues 0 +$/);
});

test("the timer loads the issues on screen when they get old, also after a load of another tab ends", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const gh = heldGithub();
  const { s, clock, go } = cachePane(t, { github: gh.github, tabs: { w1: ["acme/api"], w2: ["acme/web"] } });
  const period = s.cfg.refresh_seconds * 1000;
  const shown = cc.issueView.show(s);
  await gh.answer(0, answered(["acme/api"], [1]));
  await shown;
  clock.now += period - 30000;
  const away = go("w2");
  await new Promise((r) => setImmediate(r));
  assert.equal(gh.held.length, 2, "w2 loads");
  await go("w1");
  assert.deepEqual(numbers(s.items), [1]);
  await gh.answer(1, answered(["acme/web"], [7]));
  await away;
  assert.equal(gh.held.length, 2);
  clock.now += 30000;
  t.mock.timers.tick(30000);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(gh.held.map((h) => h.repos), [["acme/api"], ["acme/web"], ["acme/api"]]);
});

test("the refresh timer loads only the view on screen", async (t) => {
  cc.useSettings(cc.settingsOf({ HOME: tempDir(t) }));
  t.after(() => cc.useSettings(cc.settingsOf({})));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const loads = [];
  const nothing = () => ({ items: [], lines: [], selected: 0, selectedUrl: "", nextExpiryAt: 0 });
  const named = (name) => fakeView({ name, load: async () => loads.push(name), ready() {}, layout: nothing }).view;
  const [a, b] = [named("a"), named("b")];
  const s = paneOf(a);
  s.loads = {};
  await cc.refresh(s);
  assert.deepEqual(loads, ["a"]);
  s.view = b;
  t.mock.timers.tick(s.cfg.refresh_seconds * 1000);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(loads, ["a", "b"]);
  clearTimeout(s.refreshTimer);
});

// Settings: what the list takes from its environment. A home folder in the
// environment, so that the paths do not depend on the machine.
const home = { HOME: "/home/ann" };

test("settings without overrides: rex on the PATH, no pane, no demo, the usual folders, no colour", () => {
  const s = cc.settingsOf(home);
  assert.equal(s.rex, "rex");
  assert.equal(s.ownPane, "");
  assert.equal(s.demo, false);
  assert.equal(s.home, "/home/ann");
  assert.equal(s.configPath, "/home/ann/.config/rex/command-center.toml");
  assert.equal(s.stateDir, "/home/ann/.local/state/rex/command-center");
  assert.equal(s.claudeDir, "/home/ann/.claude");
  assert.equal(s.color, false);
  assert.equal(s.columns, 0);
  assert.equal(s.mode, "run");
});

test("settings take each override from the environment", () => {
  const s = cc.settingsOf({
    ...home,
    REX_BIN: "/opt/rex/bin/rex",
    REX_BLOCK: "b-7",
    COMMAND_CENTER_DEMO: "1",
    XDG_CONFIG_HOME: "/xdg/config",
    XDG_STATE_HOME: "/xdg/state",
    CLAUDE_CONFIG_DIR: "/claude",
  });
  assert.equal(s.rex, "/opt/rex/bin/rex");
  assert.equal(s.ownPane, "b-7");
  assert.equal(s.demo, true);
  assert.equal(s.configPath, "/xdg/config/rex/command-center.toml");
  assert.equal(s.stateDir, "/xdg/state/rex/command-center");
  assert.equal(s.claudeDir, "/claude");
  assert.equal(cc.settingsOf({ ...home, COLUMNS: "132" }).columns, 132);
  // COMMAND_CENTER_CONFIG names the file, and wins over XDG_CONFIG_HOME.
  assert.equal(cc.settingsOf({ ...home, XDG_CONFIG_HOME: "/xdg/config", COMMAND_CENTER_CONFIG: "/etc/cc.toml" }).configPath, "/etc/cc.toml");
  // Only "1" turns demo mode on.
  assert.equal(cc.settingsOf({ ...home, COMMAND_CENTER_DEMO: "0" }).demo, false);
});

test("settings take the mode and the pane to open beside from the arguments", () => {
  assert.equal(cc.settingsOf(home, ["--open"]).mode, "open");
  assert.equal(cc.settingsOf(home, ["--once"]).mode, "once");
  // block=ID comes from an init.lua action; without it, the list opens beside
  // the pane where you ran the command.
  assert.equal(cc.settingsOf({ ...home, REX_BLOCK: "b-1" }, ["--open", "block=b-2"]).openBeside, "b-2");
  assert.equal(cc.settingsOf({ ...home, REX_BLOCK: "b-1" }, ["--open"]).openBeside, "b-1");
  assert.equal(cc.settingsOf(home, ["--open"]).openBeside, "");
});

test("a new pane gets the environment that makes the opened list use the folders of the shell", () => {
  // You set the folders in your shell only. The Rex server, whose
  // environment the new pane otherwise gets, has none of them, or others.
  const shell = cc.settingsOf(
    {
      ...home,
      REX_BIN: "/opt/rex/bin/rex",
      REX_BLOCK: "b-1",
      COMMAND_CENTER_DEMO: "1",
      XDG_CONFIG_HOME: "/xdg/config",
      XDG_STATE_HOME: "/xdg/state",
      CLAUDE_CONFIG_DIR: "/claude",
    },
    ["--open"],
  );
  for (const server of [home, { ...home, XDG_CONFIG_HOME: "/srv/config", XDG_STATE_HOME: "/srv/state", CLAUDE_CONFIG_DIR: "/srv/claude" }]) {
    // Rex sets REX_BLOCK in the new pane.
    const list = cc.settingsOf({ ...server, ...shell.paneEnv, REX_BLOCK: "b-9" });
    assert.equal(list.rex, "/opt/rex/bin/rex");
    assert.equal(list.demo, true);
    assert.equal(list.configPath, "/xdg/config/rex/command-center.toml");
    assert.equal(list.stateDir, "/xdg/state/rex/command-center");
    assert.equal(list.claudeDir, "/claude");
    assert.equal(list.mode, "run");
  }
  // Without overrides, the list resolves the usual folders, also when the
  // server has others.
  const plain = cc.settingsOf(home, ["--open"]);
  const list = cc.settingsOf({ ...home, XDG_STATE_HOME: "/srv/state", CLAUDE_CONFIG_DIR: "/srv/claude", ...plain.paneEnv });
  assert.equal(list.demo, false);
  assert.equal(list.configPath, "/home/ann/.config/rex/command-center.toml");
  assert.equal(list.stateDir, "/home/ann/.local/state/rex/command-center");
  assert.equal(list.claudeDir, "/home/ann/.claude");
  // The pane does not get its own pane from the shell.
  assert.equal(shell.paneEnv.REX_BLOCK, undefined);
});

// A new temporary folder, removed when test `t` ends.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-center-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the store remembers a value in a folder that it creates, and gives it back", (t) => {
  const dir = path.join(tempDir(t), "rex", "command-center");
  const store = cc.storeIn(dir);
  assert.equal(store.recall("width", 0), 0);
  store.remember("width", 72);
  store.remember("scope", "repo");
  assert.equal(store.recall("width", 0), 72);
  assert.equal(cc.storeIn(dir).recall("scope", "all"), "repo");
  // One JSON file for each value.
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "width.json"), "utf8")), { width: 72 });
});

test("the store falls back to the default on a bad file, and ignores a write that fails", (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "scope.json"), "{not json");
  fs.writeFileSync(path.join(dir, "width.json"), "{}");
  const store = cc.storeIn(dir);
  assert.equal(store.recall("scope", "all"), "all");
  assert.equal(store.recall("width", 0), 0);
  // The state folder cannot be made: a file has its name.
  const blocked = path.join(dir, "scope.json", "rex");
  assert.doesNotThrow(() => cc.storeIn(blocked).remember("scope", "repo"));
  assert.equal(cc.storeIn(blocked).recall("scope", "all"), "all");
});

test("colour is on in a terminal and off elsewhere, and reaches the styled text", () => {
  const on = cc.settingsOf(home, [], { tty: true });
  const off = cc.settingsOf(home, [], { tty: false });
  assert.equal(on.color, true);
  assert.equal(off.color, false);
  const lit = cc.stylesOf(on);
  assert.equal(lit.bold("Keys"), "\x1b[1mKeys\x1b[22m");
  assert.equal(lit.dim("draft"), "\x1b[2mdraft\x1b[22m");
  assert.equal(lit.red("ADMIN"), "\x1b[31mADMIN\x1b[39m");
  assert.equal(lit.yellow("Merge?"), "\x1b[33mMerge?\x1b[39m");
  assert.equal(lit.inverse("#5"), "\x1b[7m#5\x1b[27m");
  // Empty text gets no codes.
  assert.equal(lit.dim(""), "");
  const plain = cc.stylesOf(off);
  for (const name of ["bold", "dim", "red", "yellow", "inverse"]) assert.equal(plain[name]("Keys"), "Keys");
});

test("a label shows in its GitHub colour, with dark or light text to read on it, and dim without colour", () => {
  const lit = cc.stylesOf(cc.settingsOf(home, [], { tty: true }));
  // A dark red takes white text, a yellow black text.
  assert.equal(lit.label("bug", "d73a4a"), "\x1b[48;2;215;58;74m\x1b[38;2;255;255;255mbug\x1b[39;49m");
  assert.equal(lit.label("perf", "fbca04"), "\x1b[48;2;251;202;4m\x1b[38;2;0;0;0mperf\x1b[39;49m");
  // No colour, or one that is not six hex digits: dim text.
  assert.equal(lit.label("ui", ""), "\x1b[2mui\x1b[22m");
  assert.equal(lit.label("ui", "red"), "\x1b[2mui\x1b[22m");
  assert.equal(lit.label("", "d73a4a"), "");
  const plain = cc.stylesOf(cc.settingsOf(home, [], { tty: false }));
  assert.equal(plain.label("bug", "d73a4a"), "bug");
});

// Text as the terminal shows it, without its escape codes.
const unstyled = (str) => str.replace(/\x1b\[[0-9;]*m/g, "");
const BUG = "\x1b[48;2;215;58;74m\x1b[38;2;255;255;255m";
const GOOD = "\x1b[48;2;112;87;255m\x1b[38;2;255;255;255m";
const OFF = "\x1b[39;49m";

test("labels show in their colours in rows, the detail line and the picker, which fit as without colour", (t) => {
  cc.useSettings(cc.settingsOf({ HOME: "/home/ann" }, [], { tty: true }));
  t.after(() => cc.useSettings(cc.settingsOf({})));
  const labels = [{ name: "bug", color: "d73a4a" }, { name: "ui", color: "" }, { name: "good first issue", color: "7057ff" }];
  const s = loaded(issuePane({ tabRepos: ["acme/api"], issueGroups: [group("acme/api", [issue(512, { title: "Login fails on Safari", labels }), issue(98)], { labels })] }));
  // The row: each label in its colour, the cut one too, and the separators dim.
  const rows = cc.issueView.rows(s.lines, s, 45);
  assert.equal(unstyled(rows[1]), "  #512 Login fails on Safari   bug, ui, good…");
  assert.ok(rows[1].includes(`${BUG}bug${OFF}\x1b[2m, \x1b[22m\x1b[2mui\x1b[22m\x1b[2m, \x1b[22m${GOOD}good${OFF}\x1b[2m…\x1b[22m`), JSON.stringify(rows[1]));
  assert.ok(rows[1].startsWith("\x1b[7m"), "the selected row is reversed");
  for (const w of [70, 45, 40, 30]) for (const row of cc.issueView.rows(s.lines, s, w).slice(1)) assert.equal(cc.width(unstyled(row)), w);
  // The detail line: the labels in colour, on the line they wrap to too, and
  // the rest dim.
  const dimmed = (text) => `\x1b[2m${text}\x1b[22m`;
  s.items[0].comments = 12;
  assert.deepEqual(cc.footer(40, s).slice(0, 2), [
    ` ${dimmed("#512 · @maija · 12 comments")}`,
    ` ${BUG}bug${OFF}${dimmed(", ")}${dimmed("ui")}${dimmed(", ")}${GOOD}good first issue${OFF}`,
  ]);
  assert.equal(cc.footer(70, s)[0], ` ${dimmed("#512 · @maija · 12 comments · ")}${BUG}bug${OFF}${dimmed(", ")}${dimmed("ui")}${dimmed(", ")}${GOOD}good first issue${OFF}`);
  // Cut short: the cut label keeps its colour up to the "…".
  assert.equal(cc.footer(21, s)[1], ` ${dimmed("12 comments · ")}${BUG}bug${OFF}${dimmed(",")}${dimmed("…")}`);
  // The picker: each name in its colour, and the selected row reversed.
  cc.onKey("l", () => {}, s);
  const picker = cc.body(40, 10, s);
  assert.deepEqual(picker.slice(1).map(unstyled), ["  [ ] bug               1", "  [ ] ui                1", "  [ ] good first issue  1"]);
  assert.equal(picker[1], `\x1b[7m  [ ] ${BUG}bug${OFF}               1\x1b[27m`);
  assert.equal(picker[3], `  [ ] ${GOOD}good first issue${OFF}  1`);
});

// ---------------------------------------------------------------------------
// The bridge connection, over a real Unix socket. A JS peer stands in for
// `nc -U` and lib/bridge.lua: it connects to the socket, reads the requests
// and answers them as the test says.
// ---------------------------------------------------------------------------

const net = require("node:net");

// A clock that moves only when the test says, for the timeouts and the
// restart.
function fakeClock() {
  let now = 0;
  let next = 0;
  const due = new Map();
  return {
    setTimeout(fn, ms) {
      next += 1;
      due.set(next, { at: now + ms, fn });
      return next;
    },
    clearTimeout(id) {
      due.delete(id);
    },
    get pending() {
      return due.size;
    },
    tick(ms) {
      const end = now + ms;
      for (;;) {
        const [id, t] = [...due].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0] || [];
        if (!id) break;
        due.delete(id);
        now = t.at;
        t.fn();
      }
      now = end;
    },
  };
}

// Waits until `ready()` is true: socket I/O takes some turns of the event loop.
async function until(ready, what = "the condition") {
  for (let i = 0; i < 500; i++) {
    if (ready()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

// A `start` for the connection that starts a JS peer in place of the bridge.
// `answer(req, peer)` returns the reply line's object, or nothing to stay
// silent. `peers` lists each peer started, newest last.
function peerBridge(answer = (req) => ({ id: req.id, result: { echo: req } })) {
  const peers = [];
  const start = (sock) => {
    let exit;
    const peer = { sock, got: [], exited: new Promise((r) => (exit = r)) };
    peer.socket = net.connect(sock);
    let buf = "";
    peer.socket.setEncoding("utf8");
    peer.socket.on("data", (d) => {
      buf += d;
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        peer.got.push(msg);
        const reply = msg.id !== undefined && answer(msg, peer);
        if (reply) peer.send(reply);
      }
    });
    peer.send = (obj) => peer.socket.write(`${JSON.stringify(obj)}\n`);
    // The bridge dies: the socket closes, and the process ends.
    peer.die = () => {
      peer.socket.destroy();
      exit({ fail: "" });
    };
    // Like nc, it ends when it cannot connect: "close" comes next.
    peer.socket.on("error", () => {});
    peer.socket.on("close", () => exit({ fail: "" }));
    peers.push(peer);
    return { stop: peer.die, exited: peer.exited };
  };
  return { start, peers };
}

// A connection with a fake clock, opened, with its first peer connected.
async function openBridge(t, answer, options = {}) {
  const clock = fakeClock();
  const { start, peers } = peerBridge(answer);
  const bridge = cc.bridgeConnection({ start, timers: clock, ...options });
  t.after(() => bridge.close());
  // Open resolves once the bridge has connected.
  await bridge.open();
  assert.equal(bridge.up, true);
  return { bridge, clock, peers };
}

test("the bridge connection matches replies to requests by id, and passes events on", async (t) => {
  const held = [];
  const { bridge, peers } = await openBridge(t, (req) => {
    held.push(req);
    // Answer both, the second one first.
    if (held.length === 2) {
      peers[0].send({ id: held[1].id, result: { n: 2 } });
      peers[0].send({ id: held[0].id, result: { n: 1 } });
    }
  });
  const events = [];
  bridge.subscribe((ev) => events.push(ev));
  const [one, two] = await Promise.all([
    bridge.call("session.view", { session_id: "s1" }),
    bridge.blockCall("com.superlogical.terminal", "size", { session_id: "s1", block_id: "b1" }),
  ]);
  assert.deepEqual([one, two], [{ n: 1 }, { n: 2 }]);
  assert.deepEqual(
    held.map(({ id, ...rest }) => rest),
    [
      { method: "session.view", params: { session_id: "s1" } },
      { block: "com.superlogical.terminal", method: "size", params: { session_id: "s1", block_id: "b1" } },
    ],
  );
  peers[0].send({ type: "active_window_changed", session_id: "s1", window_id: "w2" });
  await until(() => events.length === 1, "the event");
  assert.deepEqual(events, [{ type: "active_window_changed", session_id: "s1", window_id: "w2" }]);
});

test("a request fails at once while the bridge is down, and after a few seconds without a reply", async (t) => {
  const closed = cc.bridgeConnection({ start: peerBridge().start, timers: fakeClock() });
  // Not open yet: no bridge, so no waiting.
  await assert.rejects(closed.call("session.list"), /bridge is not running/);

  const { bridge, clock } = await openBridge(t, () => null);
  let failed = null;
  bridge.call("session.list").catch((err) => (failed = err));
  await until(() => true);
  clock.tick(2999);
  await until(() => true);
  assert.equal(failed, null);
  clock.tick(1);
  await until(() => failed, "the timeout");
  assert.match(failed.message, /no answer from Rex/);
});

test("requests in flight fail when the bridge dies, and a late reply is ignored", async (t) => {
  const { bridge, peers } = await openBridge(t, () => null);
  const asked = bridge.call("session.view", { session_id: "s1" });
  await until(() => peers[0].got.some((m) => m.id !== undefined), "the request");
  peers[0].die();
  await assert.rejects(asked, /bridge stopped/);
  assert.equal(bridge.up, false);
  await assert.rejects(bridge.call("session.list"), /bridge is not running/);
});

test("the bridge starts again 5 seconds after it stops", async (t) => {
  const { bridge, clock, peers } = await openBridge(t);
  peers[0].die();
  await until(() => !bridge.up, "the bridge to stop");
  await until(() => true);
  clock.tick(4999);
  assert.equal(peers.length, 1);
  clock.tick(1);
  assert.equal(peers.length, 2);
  await until(() => bridge.up, "the new bridge");
  assert.equal((await bridge.call("session.list")).echo.method, "session.list");
  assert.equal(bridge.off, "");
});

test("a bridge that cannot run turns the Rex features off, says why, and is not started again", async (t) => {
  const clock = fakeClock();
  let starts = 0;
  // No nc with -U: the bridge ends without connecting, and says why.
  const start = () => {
    starts += 1;
    return { stop() {}, exited: Promise.resolve({ fail: "nc -U failed: nc: invalid option -- U" }) };
  };
  const changes = [];
  const bridge = cc.bridgeConnection({ start, timers: clock, onChange: () => changes.push(bridge.off) });
  t.after(() => bridge.close());
  // Open resolves once the bridge has failed.
  await bridge.open();
  assert.equal(bridge.off, "nc -U failed: nc: invalid option -- U");
  assert.deepEqual(changes, ["nc -U failed: nc: invalid option -- U"]);
  await assert.rejects(bridge.call("session.list"), /nc -U failed/);
  clock.tick(60000);
  assert.equal(starts, 1);
});

test("a bridge that fails after an earlier one connected starts again in 5 seconds, and the Rex features stay on", async (t) => {
  const clock = fakeClock();
  const { start: startPeer, peers } = peerBridge();
  let starts = 0;
  // The second bridge ends without connecting, and says why.
  const start = (sock) => {
    starts += 1;
    if (starts === 2) return { stop() {}, exited: Promise.resolve({ fail: "nc -U ended without connecting" }) };
    return startPeer(sock);
  };
  const changes = [];
  const bridge = cc.bridgeConnection({ start, timers: clock, onChange: () => changes.push(bridge.off) });
  t.after(() => bridge.close());
  await bridge.open();
  peers[0].die();
  await until(() => !bridge.up, "the bridge to stop");
  await until(() => true);
  clock.tick(5000);
  assert.equal(starts, 2);
  await until(() => clock.pending === 1, "the next restart");
  assert.equal(bridge.off, "");
  assert.deepEqual(changes, []);
  clock.tick(5000);
  assert.equal(starts, 3);
  await until(() => bridge.up, "the third bridge");
  assert.equal((await bridge.call("session.list")).echo.method, "session.list");
});

test("a bridge that starts again connects even after the socket file was deleted", async (t) => {
  const { bridge, clock, peers } = await openBridge(t);
  const sock = peers[0].sock;
  // The OS cleans its temp folder under a list that has run for days.
  fs.unlinkSync(sock);
  peers[0].die();
  await until(() => !bridge.up, "the bridge to stop");
  await until(() => true);
  clock.tick(5000);
  await until(() => bridge.up, "the new bridge");
  assert.equal(peers.at(-1).sock, sock);
  assert.ok(fs.statSync(sock).isSocket());
  assert.equal(fs.statSync(sock).mode & 0o077, 0);
  assert.equal((await bridge.call("session.list")).echo.method, "session.list");
  assert.equal(bridge.off, "");
});

test("the socket is in the OS temp folder, one per connection, and goes when the connection closes", async () => {
  const { start, peers } = peerBridge();
  const one = cc.bridgeConnection({ start, timers: fakeClock() });
  const two = cc.bridgeConnection({ start, timers: fakeClock() });
  await one.open();
  await two.open();
  await until(() => peers.length === 2);
  const [a, b] = peers.map((p) => p.sock);
  assert.notEqual(a, b);
  for (const sock of [a, b]) {
    assert.equal(path.dirname(sock), os.tmpdir().replace(/\/$/, ""));
    assert.ok(sock.length < 104, sock);
    assert.ok(fs.statSync(sock).isSocket());
    // Only you can connect to it.
    assert.equal(fs.statSync(sock).mode & 0o077, 0);
  }
  one.close();
  two.close();
  assert.equal(fs.existsSync(a), false);
  assert.equal(fs.existsSync(b), false);
});

// ---------------------------------------------------------------------------
// The Rex port, against an in-memory bridge. The bridge answers the raw Rex
// calls from a made-up layout, records what the port sent, in order, and
// emits Rex events.
// ---------------------------------------------------------------------------

// A tab as session.view gives it, from its panes as [id, x, y, w, h] in
// fractions of the tab. Each pane is a terminal with the label "shell",
// unless a sixth item gives other fields of its block.
function tabOf(window_id, panes, extra = {}) {
  const leaf = ([block_id, x, y, w, h]) => ({ block_id, rect: [x, y, w, h] });
  const chain = (rest) => (rest.length === 1 ? leaf(rest[0]) : { rect: [0, 0, 1, 1], split: { before: leaf(rest[0]), after: chain(rest.slice(1)) } });
  const block = ([block_id, , , , , fields]) => ({ block_id, label: "shell", creator_name: "com.superlogical.terminal", host_id: "h1", ...fields });
  return {
    window_id,
    focused_block_id: panes[0][0],
    layers: [{ kind: "tiled", blocks: panes.map(block), layout: chain(panes) }],
    ...extra,
  };
}

// Lua has one kind of table, so an empty array comes through the bridge as
// {}. The fake does the same, so that the port copes with it.
function asLua(value) {
  if (Array.isArray(value)) return value.length ? value.map(asLua) : {};
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, asLua(v)]));
  return value;
}

// The list is "me". Session s1 has three tabs: w1 with your pane a and the
// list, w2 with b on the left and c over d on the right, and w3 with e.
// Session s2 has one tab with z.
function layout() {
  return {
    s1: {
      active_window_id: "w1",
      windows: [
        tabOf("w1", [["a", 0, 0, 0.6, 1], ["me", 0.6, 0, 0.4, 1]], { focused_block_id: "me" }),
        tabOf("w2", [["b", 0, 0, 0.5, 1], ["c", 0.5, 0, 0.5, 0.5], ["d", 0.5, 0.5, 0.5, 0.5]], { focused_block_id: "d" }),
        tabOf("w3", [["e", 0, 0, 1, 1]]),
      ],
    },
    s2: { active_window_id: "w9", windows: [tabOf("w9", [["z", 0, 0, 1, 1]])] },
  };
}

// The calls that only read.
const READS = ["session.list", "session.view", "server.status", "client.list", "size", "process", "program_status", "title"];

// `panes` gives, by block ID, what a terminal's `process`, `program_status`
// and `title` answer; a pane it does not name runs a shell. `fails(name,
// params)` says which calls fail.
function memoryBridge({ sessions = layout(), sizes = {}, panes = {}, clients = [], host_id = "h1", fails = () => false } = {}) {
  const sent = [];
  const answer = (name, params) => {
    sent.push([name, params]);
    if (fails(name, params)) return Promise.reject(new Error(`${name} failed`));
    if (name === "session.list") return { sessions: Object.keys(sessions).map((session_id) => ({ session_id, label: sessions[session_id].label })) };
    if (name === "session.view") {
      const s = sessions[params.session_id];
      if (!s) return Promise.reject(new Error("no such session"));
      return { session_id: params.session_id, ...structuredClone(s) };
    }
    if (name === "server.status") return { host_id };
    if (name === "size") return sizes[params.block_id] || { columns: 80, desired: [] };
    if (name === "process") return panes[params.block_id]?.process || { foreground: { pid: 100, name: "zsh", argv0: "-zsh", cwd: "/home/ann" } };
    if (name === "program_status") return panes[params.block_id]?.program_status || { records: [] };
    if (name === "title") return { title: panes[params.block_id]?.title || "" };
    if (name === "client.list") return { clients };
    if (name === "session.new_split") return { block_id: "new" };
    return {};
  };
  const listeners = [];
  return {
    sessions,
    sent,
    // What the port changed: the calls without the reads.
    get changes() {
      return sent.filter(([name]) => !READS.includes(name));
    },
    call: async (method, params) => asLua(await answer(method, params)),
    blockCall: async (flavor, method, params) => {
      assert.equal(flavor, "com.superlogical.terminal");
      return asLua(await answer(method, params));
    },
    subscribe: (fn) => listeners.push(fn),
    emit: (ev) => Promise.all(listeners.map((fn) => fn(ev))),
    // You go to tab `window_id`: Rex makes it active, then says so.
    switchTo(session_id, window_id) {
      sessions[session_id].active_window_id = window_id;
      return this.emit({ type: "active_window_changed", session_id, window_id });
    },
    off: "",
  };
}

// A store that remembers in memory.
function memoryStore(values = {}) {
  return { recall: (name, fallback) => values[name] ?? fallback, remember: (name, value) => (values[name] = value), values };
}

function portOf(bridge, options = {}) {
  return cc.rexPort({ bridge, ownPane: "me", store: memoryStore({ width: 40 }), timers: fakeClock(), ...options });
}

test("on a tab switch the list moves to the right edge of the new tab at its width, and gives the focus back", async () => {
  const bridge = memoryBridge({ sizes: { c: { columns: 160, desired: [{}] } } });
  const tabs = [];
  portOf(bridge, { onTab: (id) => tabs.push(id) });
  bridge.sent.length = 0;
  // You go to w2: the list is still in w1.
  await bridge.switchTo("s1", "w2");
  assert.deepEqual(bridge.sent, [
    ["session.view", { session_id: "s1" }],
    // c is the top pane at the right edge of w2.
    ["size", { session_id: "s1", block_id: "c" }],
    ["session.move_block", { session_id: "s1", block_id: "me", anchor_block_id: "c", direction: "horizontal", side: "after", ratio: 0.75 }],
    // The list had the focus in w1, so d, the pane you used last in w2, gets it back.
    ["session.focus_block", { session_id: "s1", block_id: "d" }],
  ]);
  // Then the list selects the PR of the new tab.
  assert.deepEqual(tabs, ["w2"]);
});

test("the focus stays where it is when the list did not have it, and the default width is used when none is known", async () => {
  const bridge = memoryBridge();
  bridge.sessions.s1.windows[0].focused_block_id = "a";
  portOf(bridge, { store: memoryStore() });
  await bridge.switchTo("s1", "w2");
  assert.deepEqual(bridge.changes, [
    ["session.move_block", { session_id: "s1", block_id: "me", anchor_block_id: "c", direction: "horizontal", side: "after", ratio: 0.62 }],
  ]);
});

test("with follow off the list stays in its tab, and a config change applies without a restart", async () => {
  const bridge = memoryBridge();
  const cfg = { follow: false };
  const tabs = [];
  portOf(bridge, { follow: () => cfg.follow, onTab: (id) => tabs.push(id) });
  await bridge.switchTo("s1", "w2");
  assert.deepEqual(bridge.changes, []);
  // The tab switch still selects the PR of the tab.
  assert.deepEqual(tabs, ["w2"]);
  cfg.follow = true;
  await bridge.switchTo("s1", "w3");
  assert.deepEqual(
    bridge.changes.map(([name, p]) => [name, p.anchor_block_id || p.block_id]),
    [
      ["session.move_block", "e"],
      ["session.focus_block", "e"],
    ],
  );
});

test("turning following on moves the list into the tab you are in now; turning it off leaves it where it is", async () => {
  const bridge = memoryBridge();
  const cfg = { follow: false };
  const port = portOf(bridge, { follow: () => cfg.follow });
  // With following off, you go to w2 and the list stays in w1.
  await bridge.switchTo("s1", "w2");
  assert.deepEqual(bridge.changes, []);
  cfg.follow = true;
  await port.followChanged();
  assert.deepEqual(
    bridge.changes.map(([name, p]) => [name, p.anchor_block_id || p.block_id]),
    [
      ["session.move_block", "c"],
      ["session.focus_block", "d"],
    ],
  );
  // Off again, in w3: the list stays in w2.
  bridge.sent.length = 0;
  cfg.follow = false;
  await bridge.switchTo("s1", "w3");
  await port.followChanged();
  assert.deepEqual(bridge.changes, []);
  // In the tab of the list already, turning it on moves nothing.
  const here = memoryBridge();
  const on = portOf(here, { follow: () => true });
  await on.followChanged();
  assert.deepEqual(here.changes, []);
  assert.equal(on.canFollow, true);
});

test("only a port with a bridge that runs can follow", () => {
  assert.equal(portOf({ ...memoryBridge(), off: "nc cannot reach a socket" }).canFollow, false);
  assert.equal(cc.noRex().canFollow, false);
});

test("a tab switch in the tab of the list, or in a session without the list, moves nothing", async () => {
  const bridge = memoryBridge();
  const tabs = [];
  portOf(bridge, { onTab: (id) => tabs.push(id) });
  await bridge.switchTo("s1", "w1");
  await bridge.switchTo("s2", "w9");
  assert.deepEqual(bridge.changes, []);
  assert.deepEqual(tabs, ["w1", "w9"]);
});

// Four tabs, the list alone in w3, which you are in.
function aloneLayout() {
  return {
    s1: {
      active_window_id: "w3",
      windows: [tabOf("w1", [["a", 0, 0, 1, 1]]), tabOf("w2", [["b", 0, 0, 1, 1]]), tabOf("w3", [["me", 0, 0, 1, 1]]), tabOf("w4", [["f", 0, 0, 1, 1]])],
    },
  };
}

// Lets the port's queued work run: the in-memory bridge answers at once.
const settle = () => new Promise((r) => setImmediate(r));

test("when the list is left alone in a tab it takes you to the tab you were in before, after a burst of changes", async () => {
  const bridge = memoryBridge({ sessions: aloneLayout() });
  const clock = fakeClock();
  portOf(bridge, { timers: clock });
  // You were in w2, then w1, then w3, where your last pane exits.
  for (const w of ["w2", "w1", "w3"]) await bridge.switchTo("s1", w);
  bridge.sent.length = 0;
  for (let i = 0; i < 3; i++) await bridge.emit({ type: "session_view_changed", session_id: "s1" });
  clock.tick(199);
  await settle();
  assert.deepEqual(bridge.sent, []);
  clock.tick(1);
  await settle();
  // One look after the burst, and the most recent other tab.
  assert.deepEqual(bridge.sent, [
    ["session.view", { session_id: "s1" }],
    ["session.focus_window", { session_id: "s1", window_id: "w1" }],
  ]);
});

test("a lone list goes to the tab before it with no history, then to the one after, and waits a second before it leaves again", async () => {
  const clock = fakeClock();
  const bridge = memoryBridge({ sessions: aloneLayout() });
  portOf(bridge, { timers: clock });
  const leave = async () => {
    await bridge.emit({ type: "session_view_changed", session_id: "s1" });
    clock.tick(200);
    await settle();
    return bridge.changes.map(([, p]) => p.window_id);
  };
  assert.deepEqual(await leave(), ["w2"]);
  bridge.sent.length = 0;
  // Within the cooldown: nothing.
  assert.deepEqual(await leave(), []);
  bridge.sent.length = 0;
  clock.tick(1000);
  // The list is first: the tab after it.
  bridge.sessions.s1.windows.splice(2, 1);
  bridge.sessions.s1.windows.unshift(tabOf("w3", [["me", 0, 0, 1, 1]]));
  assert.deepEqual(await leave(), ["w1"]);
});

test("a list that shares its tab, is in a tab you are not in, or does not follow, stays", async () => {
  const clock = fakeClock();
  const cfg = { follow: true };
  const shared = memoryBridge();
  shared.sessions.s1.active_window_id = "w1";
  portOf(shared, { timers: clock });
  const elsewhere = memoryBridge({ sessions: aloneLayout() });
  elsewhere.sessions.s1.active_window_id = "w4";
  portOf(elsewhere, { timers: clock });
  const off = memoryBridge({ sessions: aloneLayout() });
  portOf(off, { timers: clock, follow: () => cfg.follow });
  cfg.follow = false;
  for (const b of [shared, elsewhere, off]) await b.emit({ type: "session_view_changed", session_id: "s1" });
  clock.tick(200);
  await settle();
  for (const b of [shared, elsewhere, off]) assert.deepEqual(b.changes, []);
});

test("the list's own session is the session with its pane, asked again each time", async () => {
  const bridge = memoryBridge();
  const port = portOf(bridge);
  assert.equal(await port.ownSession(), "s1");
  // Its tab moved to s2: the pane keeps its ID.
  const [w1] = bridge.sessions.s1.windows.splice(0, 1);
  bridge.sessions.s2.windows.push(w1);
  assert.equal(await port.ownSession(), "s2");
  bridge.sessions.s2.windows.pop();
  assert.equal(await port.ownSession(), "");
});

test("showing a tab of the list's session moves the list there first, then shows the tab", async () => {
  const bridge = memoryBridge({ sizes: { c: { columns: 160, desired: [{}] } } });
  const port = portOf(bridge);
  assert.equal(await port.showTab({ session_id: "s1", window_id: "w2" }), true);
  assert.deepEqual(bridge.changes, [
    ["session.move_block", { session_id: "s1", block_id: "me", anchor_block_id: "c", direction: "horizontal", side: "after", ratio: 0.75 }],
    ["session.focus_block", { session_id: "s1", block_id: "d" }],
    // The move can make the tab active already. This makes sure of it.
    ["session.focus_window", { session_id: "s1", window_id: "w2" }],
  ]);
  // With follow off, only the tab shows. A tab that is gone shows nothing.
  const still = memoryBridge();
  const stay = portOf(still, { follow: () => false });
  assert.equal(await stay.showTab({ session_id: "s1", window_id: "w2" }), true);
  assert.equal(await stay.showTab({ session_id: "s1", window_id: "w7" }), false);
  assert.deepEqual(still.changes, [["session.focus_window", { session_id: "s1", window_id: "w2" }]]);
});

test("showing a tab of another session asks the Rex app that shows the list's session, and nothing else", async () => {
  const app = (id, sessions, extra = {}) => ({ client_id: id, info: { kind: "app" }, connection_state: "connected", session_ids: sessions, ...extra });
  const clients = [
    { client_id: "cli", info: { kind: "cli" }, connection_state: "connected", session_ids: ["s1"] },
    app("lost", ["s1"], { connection_state: "lost" }),
    app("other", ["s2"]),
    app("mine", ["s1"]),
  ];
  const bridge = memoryBridge({ clients });
  const tab = { session_id: "s2", window_id: "w9" };
  assert.equal(await portOf(bridge).showTab(tab), true);
  assert.deepEqual(bridge.changes, [
    ["client.perform", { client_id: "mine", action: "session.select", args: { session_id: "s2", window_id: "w9" } }],
  ]);
  // No app shows the list: a change there could move the view of somebody else.
  const alone = memoryBridge({ clients: clients.slice(0, 3) });
  assert.equal(await portOf(alone).showTab(tab), false);
  assert.deepEqual(alone.changes, []);
});

test("the list notes its width only when it shares its tab, the tab is not zoomed, and an app shows it", async () => {
  const shown = { me: { columns: 72, desired: [{ client_id: "app" }] } };
  const cases = [
    // [what, sessions, sizes, remembered]
    ["shared and shown", layout(), shown, 72],
    ["not shown by an app", layout(), { me: { columns: 80, desired: [] } }, undefined],
    ["zoomed", (() => {
      const l = layout();
      l.s1.windows[0].zoomed_block_id = "me";
      return l;
    })(), shown, undefined],
    ["alone", aloneLayout(), shown, undefined],
  ];
  for (const [what, sessions, sizes, remembered] of cases) {
    const store = memoryStore();
    const bridge = memoryBridge({ sessions, sizes });
    await portOf(bridge, { store }).noteWidth();
    assert.equal(store.values.width, remembered, what);
  }
});

// The snapshot as JSON gives it: without the fields that Rex did not give.
const asJson = (value) => JSON.parse(JSON.stringify(value));

test("the snapshot has every session, tab and pane, with the folder, program, title, width and place of each terminal", async () => {
  const sessions = {
    s1: {
      label: "work",
      active_window_id: "w2",
      windows: [
        tabOf("w1", [["a", 0, 0, 0.5, 1], ["web", 0.5, 0, 0.5, 1, { label: "docs", creator_name: "com.example.web" }]], { label: "api", zoomed_block_id: "a" }),
        tabOf("w2", [["b", 0, 0, 1, 1]], { label: "" }),
      ],
    },
  };
  // A floating pane over the first tab.
  sessions.s1.windows[0].layers.push({ kind: "floating", blocks: [{ block_id: "f", label: "shell", creator_name: "com.superlogical.terminal", host_id: "h1" }] });
  const bridge = memoryBridge({
    sessions,
    sizes: { a: { columns: 120, desired: [] } },
    panes: { a: { process: { foreground: { pid: 7, name: "node", argv0: "node", cwd: "/src/api" } }, title: "npm test" } },
  });
  const snap = await portOf(bridge).snapshot();
  const shell = { cwd: "/home/ann", pid: 100, agent: "", idle: false, title: "", columns: 80 };
  assert.deepEqual(asJson(snap), {
    host_id: "h1",
    sessions: [
      {
        session_id: "s1",
        label: "work",
        active_window_id: "w2",
        windows: [
          {
            window_id: "w1",
            label: "api",
            number: 1,
            focused_block_id: "a",
            zoomed_block_id: "a",
            blocks: [
              { block_id: "a", label: "shell", layer: "tiled", rect: [0, 0, 0.5, 1], terminal: true, host_id: "h1", cwd: "/src/api", pid: 7, agent: "", idle: false, title: "npm test", columns: 120 },
              // Only a terminal has a folder and a program.
              { block_id: "web", label: "docs", layer: "tiled", rect: [0.5, 0, 0.5, 1], terminal: false, host_id: "h1" },
              // A floating pane has no place in the tiled layout.
              { block_id: "f", label: "shell", layer: "floating", terminal: true, host_id: "h1", ...shell },
            ],
          },
          {
            window_id: "w2",
            label: "",
            number: 2,
            focused_block_id: "b",
            blocks: [{ block_id: "b", label: "shell", layer: "tiled", rect: [0, 0, 1, 1], terminal: true, host_id: "h1", ...shell }],
          },
        ],
      },
    ],
  });
  // It only reads.
  assert.deepEqual(bridge.changes, []);
});

test("the agent of a pane comes from its newest Program Status record of an agent, or else from the name of its program", async () => {
  const record = (app, updated_at, pid, extra = {}) => ({ app, updated_at, owner: { pid }, ...extra });
  const shell = { pid: 100, name: "zsh", argv0: "-zsh", cwd: "/w" };
  // [what, process foreground, Program Status records, agent, agent_pid]
  const cases = [
    ["a record wins over the program name", { pid: 9, name: "codex", argv0: "codex" }, [record("claude-code", "2026-12-14T10:00:00Z", 7)], "claude", 7],
    [
      "the newest record wins",
      shell,
      [record("claude-code", "2026-12-14T10:00:00Z", 1), record("codex-cli", "2026-12-14T11:00:00Z", 2), record("gemini-cli", "2026-12-14T09:00:00Z", 3)],
      "codex",
      2,
    ],
    ["the app a record runs for counts", shell, [record("node", "2026-12-14T10:00:00Z", 4, { effective_app: "gemini-cli" })], "gemini", 4],
    ["a record of a program that is no agent does not count", shell, [record("npm", "2026-12-14T10:00:00Z", 5)], "", undefined],
    // Claude Code runs under the name of its version.
    ["the name it was started with", { pid: 11, name: "2.1.347", argv0: "/Users/ann/.local/bin/claude", invoked_path: "/Users/ann/.local/bin/claude" }, [], "claude", 11],
    ["a login shell's dash does not hide it", { pid: 12, name: "x", argv0: "-aider" }, [], "aider", 12],
    ["the path it was started from", { pid: 13, name: "x", argv0: "x", invoked_path: "/opt/bin/goose" }, [], "goose", 13],
    ["the name of the process", { pid: 14, name: "opencode", argv0: "/usr/bin/env" }, [], "opencode", 14],
    ["a shell is no agent", shell, [], "", undefined],
    ["a pane with no program in front is no agent", undefined, [], "", undefined],
  ];
  const panes = {};
  const ids = cases.map((_, i) => `p${i}`);
  cases.forEach(([, foreground, records], i) => (panes[ids[i]] = { process: { foreground }, program_status: { records } }));
  const sessions = { s1: { active_window_id: "w1", windows: [tabOf("w1", ids.map((id, i) => [id, i / ids.length, 0, 1 / ids.length, 1]))] } };
  const snap = await portOf(memoryBridge({ sessions, panes })).snapshot();
  const blocks = snap.sessions[0].windows[0].blocks;
  cases.forEach(([what, , , agent, pid], i) => assert.deepEqual([blocks[i].agent, blocks[i].agent_pid], [agent, pid], what));
});

test("a remote pane keeps the host of its block, so the tab lookups skip its folder", async () => {
  const sessions = { s1: { active_window_id: "w1", windows: [tabOf("w1", [["here", 0, 0, 0.5, 1], ["there", 0.5, 0, 0.5, 1, { host_id: "h2" }]])] } };
  const snap = await portOf(memoryBridge({ sessions, host_id: "h1" })).snapshot();
  assert.deepEqual(
    cc.panesOf(snap).map((p) => [p.block_id, p.remote]),
    [
      ["here", false],
      ["there", true],
    ],
  );
});

test("the snapshot leaves out a session it cannot read, and the fields of a call that fails", async () => {
  const bridge = memoryBridge({ fails: (name, params) => (name === "session.view" && params.session_id === "s2") || name === "process" });
  const snap = await portOf(bridge).snapshot();
  assert.deepEqual(
    snap.sessions.map((s) => s.session_id),
    ["s1"],
  );
  const a = snap.sessions[0].windows[0].blocks[0];
  assert.deepEqual([a.block_id, a.cwd, a.pid, a.agent, a.columns], ["a", "", undefined, "", 80]);
});

// --open, through the port. No list runs yet. Session s1 has w1 with a, and
// w2, the active tab, with b on the left and c over d on the right. Session
// s2 has w9 with z.
function openLayout() {
  return {
    s1: {
      active_window_id: "w2",
      windows: [tabOf("w1", [["a", 0, 0, 1, 1]]), tabOf("w2", [["b", 0, 0, 0.5, 1], ["c", 0.5, 0, 0.5, 0.5], ["d", 0.5, 0.5, 0.5, 0.5]], { focused_block_id: "d" })],
    },
    s2: { active_window_id: "w9", windows: [tabOf("w9", [["z", 0, 0, 1, 1]])] },
  };
}

// The pane that --open asks for: its command, folder and environment.
const LIST_PANE = { command: ["/usr/bin/node", "/cc/command-center.js"], cwd: "/home/ann", env: { COMMAND_CENTER_DEMO: "0" } };

// What --open sends to open the list beside `anchor`.
const newSplit = (session_id, anchor_id, ratio) => [
  "session.new_split",
  {
    session_id,
    anchor_id,
    direction: "horizontal",
    side: "after",
    ratio,
    focus: true,
    layout: { block: { flavor: "com.superlogical.terminal.shell", label: "Command Center", options: LIST_PANE } },
  },
];

test("open puts the list at the right edge of the tab of the pane you asked from, at its width or the default one", async () => {
  const bridge = memoryBridge({ sessions: openLayout(), sizes: { c: { columns: 160, desired: [{}] } } });
  // You asked from b: c is the top pane at the right edge of its tab.
  assert.equal(await portOf(bridge).open("b", LIST_PANE), "");
  assert.deepEqual(bridge.changes, [newSplit("s1", "c", 0.75)]);
  // A width that nobody gave yet.
  const fresh = memoryBridge({ sessions: openLayout(), sizes: { a: { columns: 160, desired: [{}] } } });
  assert.equal(await portOf(fresh, { store: memoryStore() }).open("a", LIST_PANE), "");
  assert.deepEqual(fresh.changes, [newSplit("s1", "a", 0.62)]);
});

test("open without a pane to open beside uses the focused pane of the active tab of the first session", async () => {
  const sizes = { c: { columns: 160, desired: [{}] } };
  const bridge = memoryBridge({ sessions: openLayout(), sizes });
  // d has the focus in w2, the active tab of s1. The list goes at the right edge of w2.
  assert.equal(await portOf(bridge).open("", LIST_PANE), "");
  assert.deepEqual(bridge.changes, [newSplit("s1", "c", 0.75)]);
  // A session that Rex cannot read does not hide the pane in another one.
  const second = memoryBridge({ sessions: openLayout(), fails: (name, p) => name === "session.view" && p.session_id === "s1" });
  assert.equal(await portOf(second).open("z", LIST_PANE), "");
  // z has 80 columns, and the list keeps its 40.
  assert.deepEqual(second.changes, [newSplit("s2", "z", 0.5)]);
});

// A pane with the label of the list. Its program tells a live list from a
// husk: Rex gives the script that node runs, never the full command line.
const LIST = { label: "Command Center" };
const liveList = { process: { foreground: { pid: 50, name: "node", argv0: "/usr/bin/node", script: "/home/ann/rex-command-center/command-center.js", cwd: "/home/ann" } } };
const husk = { process: { foreground: { pid: 60, name: "zsh", argv0: "-zsh", cwd: "/home/ann" } } };

test("open goes to the list when one runs in the session, and opens no second one", async () => {
  const sessions = openLayout();
  sessions.s1.windows[0] = tabOf("w1", [["a", 0, 0, 0.5, 1], ["cc", 0.5, 0, 0.5, 1, LIST]]);
  // A husk in the tab you are in does not count as the list.
  sessions.s1.windows[1] = tabOf("w2", [["b", 0, 0, 0.5, 1], ["h", 0.5, 0, 0.5, 1, LIST]]);
  const bridge = memoryBridge({ sessions, panes: { cc: liveList, h: husk } });
  assert.equal(await portOf(bridge).open("b", LIST_PANE), "");
  // Its tab becomes the active tab.
  assert.deepEqual(bridge.changes, [["session.focus_block", { session_id: "s1", block_id: "cc" }]]);
});

test("open closes the husks once the new list runs, and keeps them when Rex did not open it", async () => {
  const withHusks = () => {
    const sessions = openLayout();
    sessions.s1.windows[0] = tabOf("w1", [["a", 0, 0, 0.5, 1], ["h1", 0.5, 0, 0.5, 1, LIST]]);
    sessions.s1.windows.push(tabOf("w3", [["h2", 0, 0, 1, 1, LIST]]));
    return sessions;
  };
  const sizes = { c: { columns: 160, desired: [{}] } };
  const bridge = memoryBridge({ sessions: withHusks(), sizes, panes: { h1: husk, h2: husk } });
  assert.equal(await portOf(bridge).open("b", LIST_PANE), "");
  assert.deepEqual(bridge.changes, [
    newSplit("s1", "c", 0.75),
    ["block.close", { session_id: "s1", block_id: "h1" }],
    ["block.close", { session_id: "s1", block_id: "h2" }],
  ]);
  // Without a new list, a husk is all you have of it.
  const refused = memoryBridge({ sessions: withHusks(), sizes, panes: { h1: husk, h2: husk }, fails: (name) => name === "session.new_split" });
  assert.equal(await portOf(refused).open("b", LIST_PANE), "Rex did not open the list: session.new_split failed");
  assert.deepEqual(refused.changes, [newSplit("s1", "c", 0.75)]);
});

test("open fails cleanly, and says why, when it finds no pane or session, or Rex does not answer", async () => {
  const cases = [
    // [what, bridge, the pane you asked from, why]
    ["a pane that is gone", memoryBridge({ sessions: openLayout() }), "gone", "cannot find a Rex pane to open the list beside"],
    ["no session", memoryBridge({ sessions: {} }), "", "cannot find a Rex pane to open the list beside"],
    ["Rex does not answer", memoryBridge({ fails: () => true }), "b", "cannot reach Rex: session.list failed"],
    [
      "Rex does not go to the list",
      (() => {
        const sessions = openLayout();
        sessions.s1.windows[0] = tabOf("w1", [["cc", 0, 0, 1, 1, LIST]]);
        return memoryBridge({ sessions, panes: { cc: liveList }, fails: (name) => name === "session.focus_block" });
      })(),
      "b",
      "Rex did not go to the list: session.focus_block failed",
    ],
  ];
  for (const [what, bridge, beside, why] of cases) {
    assert.equal(await portOf(bridge).open(beside, LIST_PANE), why, what);
    assert.deepEqual(
      bridge.changes.filter(([name]) => name !== "session.focus_block"),
      [],
      what,
    );
  }
});

test("when Rex fails every call, the port does nothing, throws nothing, and still selects the PR of a tab", async () => {
  const bridge = memoryBridge({ fails: () => true });
  const store = memoryStore();
  const tabs = [];
  const port = portOf(bridge, { store, onTab: (id) => tabs.push(id) });
  assert.equal(await port.ownSession(), "");
  assert.equal(await port.showTab({ session_id: "s1", window_id: "w2" }), false);
  await port.noteWidth();
  assert.deepEqual(store.values, {});
  assert.deepEqual(await port.snapshot(), { sessions: [] });
  await bridge.switchTo("s1", "w2");
  assert.deepEqual(tabs, ["w2"]);
});

test("through a bridge that is down, the port answers at once", async () => {
  const bridge = cc.bridgeConnection({ start: peerBridge().start, timers: fakeClock() });
  const port = cc.rexPort({ bridge, ownPane: "me", store: memoryStore(), timers: fakeClock() });
  const t0 = Date.now();
  assert.equal(await port.showTab({ session_id: "s1", window_id: "w2" }), false);
  assert.equal(await port.ownSession(), "");
  assert.ok(Date.now() - t0 < 100);
});

test("a bridge that cannot run makes the port answer as no-Rex, and say why", async (t) => {
  const start = () => ({ stop() {}, exited: Promise.resolve({ fail: "cannot run nc: no such file" }) });
  let changed = 0;
  const port = cc.rexPort({
    bridge: cc.bridgeConnection({ start, timers: fakeClock(), onChange: () => (changed += 1) }),
    ownPane: "me",
    store: memoryStore(),
  });
  t.after(() => port.stop());
  await port.start();
  await until(() => port.off, "the bridge to fail");
  assert.equal(port.off, "cannot run nc: no such file");
  assert.equal(changed, 1);
  assert.deepEqual(await port.snapshot(), { sessions: [] });
});

test("no-Rex answers with no session, no tab, no width and no snapshot", async () => {
  const none = cc.noRex();
  await none.start();
  assert.equal(await none.ownSession(), "");
  assert.equal(await none.showTab({ session_id: "s1", window_id: "w2" }), false);
  assert.equal(await none.noteWidth(), undefined);
  assert.deepEqual(await none.snapshot(), { sessions: [] });
  assert.equal(none.off, "");
  assert.equal(none.tabRepos, undefined);
  none.stop();
});

test("with no-Rex the tab lookups find no tab and no repositories; demo's tab works on its made-up repository", async (t) => {
  // A test runs outside Rex, so the list has no-Rex.
  const pr = { number: 1, url: "u1", branch: "fix/x", repo: "acme/web" };
  assert.equal(await cc.tabFor(pr), null);
  assert.equal(await cc.prOfTab("w1"), null);
  assert.deepEqual(await cc.reposOfTab(), []);
  cc.useSettings(cc.settingsOf({ ...home, COMMAND_CENTER_DEMO: "1" }));
  t.after(() => cc.useSettings(cc.settingsOf({})));
  assert.equal(await cc.tabFor(pr), null);
  assert.deepEqual(await cc.reposOfTab(), ["acme/api-server"]);
});

test("demo mode and a list outside Rex get no-Rex, and start no bridge; a list in a Rex pane gets the bridge", async (t) => {
  const started = [];
  // A bridge that cannot run, so that start() does not wait for it.
  const start = (sock) => {
    started.push(sock);
    return { stop() {}, exited: Promise.resolve({ fail: "no nc here" }) };
  };
  const options = { store: memoryStore(), start };
  const demo = cc.rexFor(cc.settingsOf({ ...home, REX_BLOCK: "b-1", COMMAND_CENTER_DEMO: "1" }), options);
  const outside = cc.rexFor(cc.settingsOf(home), options);
  for (const port of [demo, outside]) {
    await port.start();
    assert.deepEqual(await port.snapshot(), { sessions: [] });
  }
  // Demo's made-up tab works on a made-up repository.
  assert.deepEqual(demo.tabRepos, ["acme/api-server"]);
  assert.equal(outside.tabRepos, undefined);
  assert.deepEqual(started, []);
  const inRex = cc.rexFor(cc.settingsOf({ ...home, REX_BLOCK: "b-1" }), options);
  t.after(() => inRex.stop());
  await inRex.start();
  assert.equal(started.length, 1);
  assert.equal(inRex.off, "no nc here");
});

// A `start` whose peer answers each request from the in-memory bridge `rex`.
function peerOf(rex) {
  return peerBridge((req, peer) => {
    const asked = req.block ? rex.blockCall(req.block, req.method, req.params) : rex.call(req.method, req.params);
    asked.then(
      (result) => peer.send({ id: req.id, result }),
      (err) => peer.send({ id: req.id, error: err.message }),
    );
  });
}

test("--open runs through a bridge of its own, which it closes when it is done", async () => {
  const rex = memoryBridge({ sessions: openLayout(), sizes: { c: { columns: 160, desired: [{}] } } });
  const { start, peers } = peerOf(rex);
  const s = cc.settingsOf({ ...home, REX_BLOCK: "b" }, ["--open"]);
  const why = await cc.openList(s, { store: memoryStore({ width: 40 }), pane: LIST_PANE, start });
  assert.equal(why, "");
  assert.deepEqual(rex.changes, [newSplit("s1", "c", 0.75)]);
  assert.equal(peers.length, 1);
  // The bridge and its socket are gone.
  await until(() => peers[0].socket.destroyed, "the bridge to close");
  assert.equal(fs.existsSync(peers[0].sock), false);
});

test("--open fails, and says why, when the bridge cannot run", async () => {
  const start = () => ({ stop() {}, exited: Promise.resolve({ fail: "cannot run nc: no such file" }) });
  const s = cc.settingsOf({ ...home, REX_BLOCK: "b" }, ["--open"]);
  const why = await cc.openList(s, { store: memoryStore(), pane: LIST_PANE, start });
  assert.equal(why, "cannot reach Rex: cannot run nc: no such file");
});

test("open does not wait for a bridge that neither connects nor ends", async (t) => {
  const clock = fakeClock();
  const bridge = cc.bridgeConnection({ start: () => ({ stop() {}, exited: new Promise(() => {}) }), timers: clock });
  t.after(() => bridge.close());
  let opened = false;
  bridge.open().then(() => (opened = true));
  await until(() => clock.pending === 1, "the wait");
  clock.tick(3000);
  await until(() => opened, "open");
  assert.equal(bridge.up, false);
});

// ---------------------------------------------------------------------------
// Agent messages
// ---------------------------------------------------------------------------

test("Antigravity counts as an agent, by its program agy and its Program Status app antigravity-cli", async () => {
  const panes = {
    p0: { process: { foreground: { pid: 21, name: "agy", argv0: "/Users/ann/.local/bin/agy" } } },
    p1: { process: { foreground: { pid: 100, name: "zsh", argv0: "-zsh" } }, program_status: { records: [{ app: "antigravity-cli", state: "idle", updated_at: "2026-12-20T10:00:00Z", owner: { pid: 22 } }] } },
  };
  const sessions = { s1: { active_window_id: "w1", windows: [tabOf("w1", [["p0", 0, 0, 0.5, 1], ["p1", 0.5, 0, 0.5, 1]])] } };
  const blocks = (await portOf(memoryBridge({ sessions, panes })).snapshot()).sessions[0].windows[0].blocks;
  assert.deepEqual(
    blocks.map((b) => [b.agent, b.agent_pid]),
    [
      ["agy", 21],
      ["agy", 22],
    ],
  );
});

test("an agent is idle when its root record says idle or done for the program in front, and you are not in its pane", () => {
  const fg = { pid: 7, name: "2.1.353", argv0: "/Users/ann/.local/bin/claude" };
  const root = (state, pid = 7, extra = {}) => ({ app: "claude-code", state, updated_at: "2026-12-20T10:00:00Z", owner: { pid, name: "2.1.353" }, ...extra });
  // [what, foreground, records, focused, idle]
  const cases = [
    ["idle", fg, [root("idle")], false, true],
    ["done", fg, [root("done")], false, true],
    ["working", fg, [root("working")], false, false],
    ["blocked on a question", fg, [root("blocked", 7, { kind: "question" })], false, false],
    ["blocked on a permission", fg, [root("blocked", 7, { kind: "permission" })], false, false],
    ["error", fg, [root("error")], false, false],
    ["no record", fg, [], false, false],
    ["only a child record: a subagent", fg, [{ ...root("idle"), id: "task-1" }], false, false],
    ["a record of another program in front: the agent exited", fg, [root("idle", 99)], false, false],
    ["a record with no owner", fg, [{ app: "claude-code", state: "idle", updated_at: "2026-12-20T10:00:00Z" }], false, false],
    ["no program in front", undefined, [root("idle")], false, false],
    ["a root record of a program that is no agent", fg, [root("idle", 7, { app: "cargo" })], false, false],
    ["the root idle while a subagent works counts the root", fg, [root("idle"), { ...root("working"), id: "task-1" }], false, true],
    ["you are in its pane", fg, [root("idle")], true, false],
  ];
  for (const [what, foreground, records, focused, idle] of cases) {
    assert.equal(cc.agentIdle({ foreground, status: { records }, focused }), idle, what);
  }
  // Lua sends an empty list as {}.
  assert.equal(cc.agentIdle({ foreground: fg, status: { records: {} }, focused: false }), false, "records as {}");
});

// An agent pane of the memory bridge: Claude Code with pid `pid`, whose root
// Program Status record says `state`.
const claudePane = (pid, state = "idle") => ({
  process: { foreground: { pid, name: "2.1.353", argv0: "/Users/ann/.local/bin/claude", cwd: "/w" } },
  program_status: { records: [{ app: "claude-code", state, updated_at: "2026-12-20T10:00:00Z", owner: { pid, name: "2.1.353" } }] },
});

test("the snapshot says which agents are idle; the pane you are in, the focused pane of the active tab, is not", async () => {
  // w1 is the active tab, and its focused pane is a. w2's focused pane is b.
  const sessions = {
    s1: {
      active_window_id: "w1",
      windows: [tabOf("w1", [["a", 0, 0, 0.5, 1], ["x", 0.5, 0, 0.5, 1]], { focused_block_id: "a" }), tabOf("w2", [["b", 0, 0, 0.5, 1], ["c", 0.5, 0, 0.5, 1]])],
    },
  };
  const panes = { a: claudePane(1), x: claudePane(2), b: claudePane(3), c: claudePane(4, "working") };
  const snap = await portOf(memoryBridge({ sessions, panes })).snapshot();
  const idle = Object.fromEntries(snap.sessions[0].windows.flatMap((w) => w.blocks).map((b) => [b.block_id, b.idle]));
  assert.deepEqual(idle, { a: false, x: true, b: true, c: false });
});

test("a look at one pane gives it as the snapshot does, now: not idle when you are in it, null when it or its session is gone, undefined when Rex cannot say", async () => {
  const sessions = {
    s1: { active_window_id: "w1", windows: [tabOf("w1", [["a", 0, 0, 0.5, 1], ["x", 0.5, 0, 0.5, 1]], { focused_block_id: "a" })] },
  };
  const bridge = memoryBridge({ sessions, panes: { a: claudePane(1), x: claudePane(2) } });
  const port = portOf(bridge);
  const x = await port.look({ session_id: "s1", block_id: "x" });
  assert.deepEqual([x.session_id, x.window_id, x.agent, x.pid, x.idle, x.focused], ["s1", "w1", "claude", 2, true, false]);
  const a = await port.look({ session_id: "s1", block_id: "a" });
  assert.deepEqual([a.idle, a.focused], [false, true], "you are in it");
  sessions.s1.active_window_id = "w9";
  assert.equal((await port.look({ session_id: "s1", block_id: "a" })).idle, true, "focused in a tab you are not in");
  assert.equal(await port.look({ session_id: "s1", block_id: "gone" }), null);
  assert.equal(await port.look({ session_id: "s9", block_id: "a" }), null, "its session closed");
  const failing = portOf(memoryBridge({ sessions, panes: { x: claudePane(2) }, fails: (name) => name === "session.view" }));
  assert.equal(await failing.look({ session_id: "s1", block_id: "x" }), undefined, "Rex fails the view of a session it has");
  assert.equal(await cc.noRex().look({ session_id: "s1", block_id: "a" }), undefined);
});

test("the port types a line into a pane as a paste, then presses Enter, and says whether Rex took both", async () => {
  const bridge = memoryBridge();
  const port = portOf(bridge);
  assert.equal(await port.tell({ session_id: "s1", block_id: "b" }, "[command-center] PR acme/web#42 was merged. https://github.com/acme/web/pull/42"), true);
  assert.deepEqual(bridge.changes, [
    ["block.event", { session_id: "s1", block_id: "b", event: { type: "paste", payload: { text: "[command-center] PR acme/web#42 was merged. https://github.com/acme/web/pull/42" } } }],
    ["block.event", { session_id: "s1", block_id: "b", event: { type: "key", payload: { key: "enter" } } }],
  ]);
  const failing = memoryBridge({ fails: (name, params) => name === "block.event" && params.event.type === "paste" });
  assert.equal(await portOf(failing).tell({ session_id: "s1", block_id: "b" }, "x"), false);
  assert.deepEqual(failing.changes.map(([, p]) => p.event.type), ["paste"], "no Enter after a paste that failed");
  assert.equal(await cc.noRex().tell({ session_id: "s1", block_id: "b" }, "x"), false);
});

test("makeConfig leaves agent messages off unless notify_agents is true", () => {
  assert.equal(cc.makeConfig({}).notify_agents, false);
  assert.equal(cc.makeConfig({ notify_agents: true }).notify_agents, true);
  assert.equal(cc.makeConfig({ notify_agents: "yes" }).notify_agents, false);
  assert.equal(cc.makeConfig(cc.parseToml("notify_agents = true")).notify_agents, true);
});

// The notifier, with the port over a memory bridge: `looks` are the panes of
// the list's session with their checkouts, as panes() gives them, and a
// look at one pane gives its pane from `looks` (null when it is not there).
// `lines` are what it said on the message line. `clock` is its timers.
function notifierOf(looks = [], { look } = {}) {
  const bridge = memoryBridge();
  const port = portOf(bridge);
  const lines = [];
  const clock = fakeClock();
  let asked = 0;
  let changed = 0;
  const notifier = cc.agentNotifier({
    panes: async () => (asked++, looks),
    look: look || (async (p) => looks.find((l) => l.pane.session_id === p.session_id && l.pane.block_id === p.block_id)?.pane ?? null),
    tell: (pane, text) => port.tell(pane, text),
    say: (line) => lines.push(line),
    changed: () => changed++,
    timers: clock,
  });
  return { notifier, bridge, lines, clock, asked: () => asked, changed: () => changed };
}
// What the bridge typed, as [block, text] for each paste then Enter.
const typed = (bridge) => bridge.changes.map(([, p]) => [p.block_id, p.event.type === "paste" ? p.event.payload.text : p.event.payload.key]);
// The texts that the bridge pasted.
const pasted = (bridge) => typed(bridge).filter(([, text]) => text !== "enter").map(([, text]) => text);
const agentPane = (block_id, extra = {}) => ({ session_id: "s1", block_id, agent: "claude", pid: 7, idle: true, ...extra });
const onBranch = (pane, branch = "fix/x", repos = ["acme/web"]) => ({ pane, branches: [branch], repos });
const webPr = (number, extra = {}) =>
  pr(number, { repo: "acme/web", branch: "fix/x", url: `https://github.com/acme/web/pull/${number}`, base: "main", mergeable: "MERGEABLE", ...extra });
const MERGED_42 = "[command-center] PR acme/web#42 was merged. https://github.com/acme/web/pull/42";

test("the notifier's first refresh only records where the PRs are: a PR merged at start tells nobody", async () => {
  const { notifier, bridge, lines, asked } = notifierOf([onBranch(agentPane("a"))]);
  await notifier.refresh([webPr(42, { state: "MERGED" })]);
  assert.deepEqual(bridge.changes, []);
  assert.deepEqual(lines, []);
  assert.equal(asked(), 0, "no look at the panes");
});

test("a PR seen open and then merged is told once to the idle agent that works on it: a paste, then Enter", async () => {
  const { notifier, bridge, lines } = notifierOf([onBranch(agentPane("a"))]);
  await notifier.refresh([webPr(42)]);
  await notifier.refresh([webPr(42, { state: "MERGED" })]);
  assert.deepEqual(typed(bridge), [
    ["a", MERGED_42],
    ["a", "enter"],
  ]);
  assert.deepEqual(lines, ["Told 1 agent: acme/web#42 merged"]);
  await notifier.refresh([webPr(42, { state: "MERGED" })]);
  await notifier.refresh([]);
  await notifier.refresh([webPr(42, { state: "MERGED" })]);
  assert.equal(bridge.changes.length, 2, "told once");
});

test("every idle agent pane that works on the PR is told; shells, busy agents, the pane you are in and other branches are not", async () => {
  const { notifier, bridge, lines } = notifierOf([
    onBranch(agentPane("a")),
    onBranch(agentPane("b", { agent: "codex" })),
    onBranch(agentPane("shell", { agent: "", idle: false })),
    onBranch(agentPane("busy", { idle: false })),
    onBranch(agentPane("other"), "fix/y"),
    onBranch(agentPane("fork"), "fix/x", ["ann/web"]),
  ]);
  await notifier.refresh([webPr(42)]);
  await notifier.refresh([webPr(42, { state: "MERGED" })]);
  assert.deepEqual(
    typed(bridge).map(([block]) => block),
    ["a", "a", "b", "b"],
  );
  assert.deepEqual(lines, ["Told 2 agents: acme/web#42 merged"]);
});

test("a PR that waits for your review never tells an agent", async () => {
  const { notifier, bridge, lines } = notifierOf([onBranch(agentPane("a"))]);
  await notifier.refresh([webPr(42, { section: "review" })]);
  await notifier.refresh([webPr(42, { section: "review", state: "MERGED" })]);
  assert.deepEqual(bridge.changes, []);
  assert.deepEqual(lines, []);
});

test("a message for a busy agent waits, and goes out on the first later look where the agent is idle", async () => {
  const looks = [onBranch(agentPane("a", { idle: false }))];
  const { notifier, bridge, lines } = notifierOf(looks);
  await notifier.refresh([webPr(42)]);
  await notifier.refresh([webPr(42, { state: "MERGED" })]);
  assert.deepEqual(bridge.changes, [], "held while busy");
  await notifier.retry();
  assert.deepEqual(bridge.changes, [], "still busy");
  looks[0].pane.idle = true;
  await notifier.retry();
  assert.deepEqual(pasted(bridge), [MERGED_42]);
  assert.deepEqual(lines, ["Told 1 agent: acme/web#42 merged"]);
  await notifier.retry();
  await notifier.refresh([webPr(42, { state: "MERGED" })]);
  assert.equal(pasted(bridge).length, 1, "told once");
});

test("blocked, error, no record and a record of another program all hold the message: the look says not idle", async () => {
  // The idle rule (agentIdle) turns each of these into idle: false; the
  // notifier holds the message for each.
  const looks = ["blocked", "error", "none", "pid"].map((b) => onBranch(agentPane(b, { idle: false })));
  const { notifier, bridge } = notifierOf(looks);
  await notifier.refresh([webPr(42)]);
  await notifier.refresh([webPr(42, { state: "MERGED" })]);
  await notifier.retry();
  assert.deepEqual(bridge.changes, []);
  assert.equal(notifier.pending("https://github.com/acme/web/pull/42"), true);
  looks[1].pane.idle = true;
  await notifier.retry();
  assert.deepEqual(typed(bridge).map(([b]) => b), ["error", "error"]);
});

test("the pane you are in holds the message, which goes out once you leave it", async () => {
  // The port's look says idle: false for the pane you are in.
  const looks = [onBranch(agentPane("a", { idle: false, focused: true }))];
  const { notifier, bridge } = notifierOf(looks);
  await notifier.refresh([webPr(42)]);
  await notifier.refresh([webPr(42, { state: "MERGED" })]);
  assert.deepEqual(bridge.changes, []);
  Object.assign(looks[0].pane, { idle: true, focused: false });
  await notifier.retry();
  assert.deepEqual(pasted(bridge), [MERGED_42]);
});

test("the status is looked at again right before the send: an agent that the snapshot saw idle but is blocked now is not typed into", async () => {
  // The snapshot saw it idle; a look now says blocked.
  const now = { ...agentPane("a"), idle: false };
  const { notifier, bridge } = notifierOf([onBranch(agentPane("a"))], { look: async () => now });
  await notifier.refresh([webPr(42)]);
  await notifier.refresh([webPr(42, { state: "MERGED" })]);
  assert.deepEqual(bridge.changes, [], "blocked now: nothing typed");
  assert.equal(notifier.pending("https://github.com/acme/web/pull/42"), true, "held");
  now.idle = true;
  await notifier.retry();
  assert.deepEqual(pasted(bridge), [MERGED_42]);
});

test("a held message is dropped, with a line, when its pane closes", async () => {
  const looks = [onBranch(agentPane("a", { idle: false }))];
  const { notifier, bridge, lines, changed } = notifierOf(looks);
  await notifier.refresh([webPr(42)]);
  await notifier.refresh([webPr(42, { state: "MERGED" })]);
  const before = changed();
  looks.length = 0;
  await notifier.retry();
  assert.deepEqual(bridge.changes, []);
  assert.deepEqual(lines, ["Dropped a message for acme/web#42 merged: its pane closed"]);
  assert.equal(notifier.pending("https://github.com/acme/web/pull/42"), false);
  assert.ok(changed() > before, "the row loses its mark");
});

test("a held message is dropped, with a line, when its agent exits: another program in front, or no agent", async () => {
  for (const after of [{ pid: 99, idle: true }, { agent: "", idle: false }]) {
    const looks = [onBranch(agentPane("a", { idle: false }))];
    const { notifier, bridge, lines } = notifierOf(looks);
    await notifier.refresh([webPr(42)]);
    await notifier.refresh([webPr(42, { state: "MERGED" })]);
    Object.assign(looks[0].pane, after);
    await notifier.retry();
    assert.deepEqual(bridge.changes, [], JSON.stringify(after));
    assert.deepEqual(lines, ["Dropped a message for acme/web#42 merged: its agent exited"]);
  }
});

test("a held message is dropped, with a line, 30 minutes after it was queued", async () => {
  const looks = [onBranch(agentPane("a", { idle: false }))];
  const { notifier, bridge, lines, clock } = notifierOf(looks);
  await notifier.refresh([webPr(42)]);
  await notifier.refresh([webPr(42, { state: "MERGED" })]);
  clock.tick(30 * 60000 - 1);
  assert.equal(notifier.pending("https://github.com/acme/web/pull/42"), true);
  assert.deepEqual(lines, []);
  clock.tick(1);
  assert.equal(notifier.pending("https://github.com/acme/web/pull/42"), false);
  assert.deepEqual(lines, ["Dropped a message for acme/web#42 merged: its agent was not idle for 30 minutes"]);
  looks[0].pane.idle = true;
  await notifier.retry();
  assert.deepEqual(bridge.changes, []);
});

test("an agent gets one held message at a time: the next waits until it is idle again", async () => {
  const looks = [onBranch(agentPane("a", { idle: false }))];
  const { notifier, bridge } = notifierOf(looks);
  const other = (extra) => webPr(43, { ...extra });
  await notifier.refresh([webPr(42), other()]);
  await notifier.refresh([webPr(42, { state: "MERGED" }), other({ state: "MERGED" })]);
  looks[0].pane.idle = true;
  await notifier.retry();
  assert.deepEqual(pasted(bridge), [MERGED_42]);
  await notifier.retry();
  assert.deepEqual(pasted(bridge), [MERGED_42, "[command-center] PR acme/web#43 was merged. https://github.com/acme/web/pull/43"]);
});

test("a reset forgets the held messages", async () => {
  const looks = [onBranch(agentPane("a", { idle: false }))];
  const { notifier, bridge, clock, lines } = notifierOf(looks);
  await notifier.refresh([webPr(42)]);
  await notifier.refresh([webPr(42, { state: "MERGED" })]);
  notifier.reset();
  assert.equal(notifier.pending("https://github.com/acme/web/pull/42"), false);
  looks[0].pane.idle = true;
  await notifier.retry();
  clock.tick(30 * 60000);
  assert.deepEqual(bridge.changes, []);
  assert.deepEqual(lines, []);
});

test("after a reset the next refresh is a baseline again", async () => {
  const { notifier, bridge } = notifierOf([onBranch(agentPane("a"))]);
  await notifier.refresh([webPr(42)]);
  notifier.reset();
  await notifier.refresh([webPr(42, { state: "MERGED" })]);
  assert.deepEqual(bridge.changes, []);
});

// The PR view of a list in session s1, with the config `config` (TOML), and
// a GitHub port whose searches give `searches` one after the other. Tab w1
// has the list, which has the focus; tab w2 has an idle Claude Code (a) and
// a shell (sh), both in a checkout of acme/web on fix/x. `rex` replaces the
// port over the memory bridge.
function notifyPane(t, { config = "notify_agents = true", searches, rex, state = "idle" } = {}) {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "command-center.toml"), config);
  cc.useSettings(cc.settingsOf({ HOME: dir, COMMAND_CENTER_CONFIG: path.join(dir, "command-center.toml") }));
  t.after(() => cc.useSettings(cc.settingsOf({})));
  const cwd = path.join(dir, "web");
  fs.mkdirSync(cwd);
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, stdio: "ignore" });
  git("init", "-q", "-b", "fix/x");
  git("remote", "add", "origin", "git@github.com:acme/web.git");
  git("commit", "-q", "--allow-empty", "-m", "start");
  const sessions = {
    s1: {
      active_window_id: "w1",
      windows: [tabOf("w1", [["me", 0, 0, 1, 1]]), tabOf("w2", [["a", 0, 0, 0.5, 1], ["sh", 0.5, 0, 0.5, 1]])],
    },
  };
  const a = claudePane(7, state);
  a.process.foreground.cwd = cwd;
  const bridge = memoryBridge({ sessions, panes: { a, sh: { process: { foreground: { pid: 8, name: "zsh", argv0: "-zsh", cwd } } } } });
  const results = [...searches];
  const github = { ...cc.githubDemo(), search: async () => results.shift() };
  cc.usePorts({ github, rex: rex || portOf(bridge, { onPane: (p) => cc.onPaneChanged(p, s) }) });
  const s = issuePane({ view: cc.prView, tabRepos: null });
  t.after(() => [s.refreshTimer, s.flashTimer, s.expiryTimer].forEach(clearTimeout));
  t.after(() => s.notifier?.reset());
  // A refresh, and the messages it sends.
  const refresh = async () => {
    await cc.refresh(s, cc.prView);
    await s.notifier?.refresh([]);
  };
  return { s, bridge, refresh, a };
}
const found = (...prs) => ({ prs, hidden: 0 });

test("while a message waits for a busy agent, the PR's row has the pending mark; it goes when the message goes out on a tab switch", async (t) => {
  const shown = { title: "Fix x", updatedAt: Date.now(), mergedAt: Date.now() };
  const { s, bridge, refresh, a } = notifyPane(t, { state: "working", searches: [found(webPr(42, shown)), found(webPr(42, { ...shown, state: "MERGED" }))] });
  await refresh();
  await refresh();
  assert.deepEqual(bridge.changes, [], "held while the agent works");
  const row = () => unstyled(s.view.rows(s.lines, s, 70).find((l) => l.includes("#42")));
  assert.ok(row().includes("📨"), row());
  a.program_status.records[0].state = "idle";
  // You go to tab w2, where the agent is, and into its shell.
  bridge.sessions.s1.active_window_id = "w2";
  bridge.sessions.s1.windows[1].focused_block_id = "sh";
  cc.onTab("w2", s);
  await until(() => pasted(bridge).length, "the held message");
  assert.deepEqual(pasted(bridge), [MERGED_42]);
  assert.ok(!row().includes("📨"), row());
});

test("the help lists the pending mark when agent messages are on, within the width", () => {
  assert.ok(!cc.helpLines(70).join("\n").includes("📨"));
  const s = { ...issuePane({ view: cc.prView }), cfg: cc.makeConfig({ notify_agents: true }) };
  const lines = cc.helpLines(40, s);
  assert.ok(lines.some((l) => l.includes("📨") && l.includes("A message waits")), lines.join("\n"));
  for (const line of lines) assert.ok(cc.width(line) <= 40, line);
});

test("with notify_agents on, a refresh that finds your PR merged tells the idle agent on its branch, and says so", async (t) => {
  const { s, bridge, refresh } = notifyPane(t, { searches: [found(webPr(42)), found(webPr(42, { state: "MERGED" }))] });
  await refresh();
  assert.deepEqual(bridge.changes, [], "the first refresh is the baseline");
  await refresh();
  assert.deepEqual(typed(bridge), [
    ["a", MERGED_42],
    ["a", "enter"],
  ]);
  assert.equal(s.flash, "Told 1 agent: acme/web#42 merged");
});

test("with notify_agents off, the default, a merge tells nobody", async (t) => {
  const { bridge, refresh } = notifyPane(t, { config: "", searches: [found(webPr(42)), found(webPr(42, { state: "MERGED" }))] });
  await refresh();
  await refresh();
  assert.deepEqual(bridge.changes, []);
});

test("under no-Rex, a merge tells nobody and says nothing", async (t) => {
  let told = 0;
  const rex = { ...cc.noRex(), tell: async () => (told++, false) };
  const { s, refresh } = notifyPane(t, { rex, searches: [found(webPr(42)), found(webPr(42, { state: "MERGED" }))] });
  await refresh();
  await refresh();
  assert.equal(told, 0);
  assert.equal(s.flash, "");
});

test("the help says whether agents are told, and how to turn it on, within the width", () => {
  const off = cc.helpLines(70).join("\n");
  assert.ok(off.includes("off (notify_agents = true turns it on)"), off);
  const s = { ...issuePane({ view: cc.prView }), cfg: cc.makeConfig({ notify_agents: true }) };
  const lines = cc.helpLines(70, s);
  assert.ok(lines.join("\n").includes("Agents"));
  assert.ok(lines.join("\n").includes("idle agents on a PR's branch hear of merges and conflicts"));
  for (const line of lines) assert.ok(cc.width(line) <= 70, line);
});

const CONFLICT_42 = "[command-center] PR acme/web#42 has merge conflicts with main. https://github.com/acme/web/pull/42";
const conflicting = (extra = {}) => webPr(42, { mergeable: "CONFLICTING", ...extra });

test("a PR that gets merge conflicts is told once, and again only after a refresh without them", async () => {
  const { notifier, bridge, lines } = notifierOf([onBranch(agentPane("a"))]);
  await notifier.refresh([webPr(42)]);
  await notifier.refresh([conflicting()]);
  assert.deepEqual(typed(bridge), [
    ["a", CONFLICT_42],
    ["a", "enter"],
  ]);
  assert.deepEqual(lines, ["Told 1 agent: acme/web#42 has merge conflicts"]);
  await notifier.refresh([conflicting()]);
  await notifier.refresh([webPr(42, { mergeable: "MERGEABLE", mergeState: "DIRTY" })]);
  assert.equal(pasted(bridge).length, 1, "not again while the conflict stays, in either field");
  await notifier.refresh([webPr(42)]);
  await notifier.refresh([conflicting()]);
  assert.deepEqual(pasted(bridge), [CONFLICT_42, CONFLICT_42], "again after it cleared");
});

test("a conflict the PR had when the list started tells nobody, nor while GitHub still calculates", async () => {
  const { notifier, bridge } = notifierOf([onBranch(agentPane("a"))]);
  await notifier.refresh([conflicting()]);
  await notifier.refresh([conflicting()]);
  // UNKNOWN: GitHub has not calculated it yet. That says nothing new.
  await notifier.refresh([webPr(42, { mergeable: "UNKNOWN" })]);
  await notifier.refresh([conflicting()]);
  assert.deepEqual(bridge.changes, []);
});

test("conflicts in a PR that waits for your review, or a closed one, tell nobody", async () => {
  const { notifier, bridge } = notifierOf([onBranch(agentPane("a"))]);
  await notifier.refresh([webPr(42, { section: "review" }), webPr(43)]);
  await notifier.refresh([conflicting({ section: "review" }), webPr(43, { state: "CLOSED", mergeable: "CONFLICTING" })]);
  assert.deepEqual(bridge.changes, []);
});

// GitHub's answer to a search: `open` and `merged` are the nodes of the two
// searches.
const prNode = (number, state = "OPEN") => ({
  number,
  url: `https://github.com/acme/web/pull/${number}`,
  title: `PR ${number}`,
  state,
  updatedAt: "2026-12-20T10:00:00Z",
  mergedAt: state === "MERGED" ? "2026-12-20T10:00:00Z" : null,
  mergeable: "MERGEABLE",
  baseRefName: "main",
  headRefName: "fix/x",
  repository: { nameWithOwner: "acme/web" },
});
const searchVars = (args) => Object.fromEntries(args.filter((a) => /^\w+=/.test(a)).map((a) => [a.split("=")[0], a.slice(a.indexOf("=") + 1)]));

test("with merged_minutes = 0 and notify_agents on, the search still finds what merged in the last two refreshes, and does not list it", async () => {
  const now = Date.parse("2026-12-20T12:00:00.000Z");
  const gh = fakeGh(() => ({ stdout: JSON.stringify({ data: { open: { issueCount: 1, nodes: [prNode(1)] }, merged: { issueCount: 60, nodes: [prNode(42, "MERGED")] } } }) }));
  const cfg = cc.makeConfig({ merged_minutes: 0, notify_agents: true, refresh_seconds: 120 });
  const { prs, hidden, unlisted } = await cc.githubCli({ run: gh.run }).search(cfg, now);
  const vars = searchVars(gh.calls[0]);
  assert.equal(vars.withMerged, "true");
  assert.equal(vars.merged, "is:pr author:@me archived:false is:merged merged:>=2026-12-20T11:56:00Z sort:updated-desc");
  assert.deepEqual(
    prs.map((p) => p.number),
    [1],
  );
  assert.equal(hidden, 0, "what the merged search left out is not counted");
  assert.deepEqual(
    unlisted.map((p) => [p.number, p.state, p.section]),
    [[42, "MERGED", "mine"]],
  );
});

test("with merged_minutes = 0 and notify_agents off, the search asks for no merged PRs, as before", async () => {
  const gh = fakeGh(() => ({ stdout: JSON.stringify({ data: { open: { nodes: [prNode(1)] } } }) }));
  const { prs, unlisted } = await cc.githubCli({ run: gh.run }).search(cc.makeConfig({ merged_minutes: 0 }));
  const vars = searchVars(gh.calls[0]);
  assert.equal(vars.withMerged, "false");
  assert.equal(vars.merged, "");
  assert.deepEqual(
    prs.map((p) => p.number),
    [1],
  );
  assert.deepEqual(unlisted, []);
});

test("with merged_minutes = 0, a merge is told once to the agent on it, and the merged PR is not listed", async (t) => {
  const answers = [{ open: { nodes: [prNode(42)] } }, { open: { nodes: [] }, merged: { nodes: [prNode(42, "MERGED")] } }, { open: { nodes: [] }, merged: { nodes: [prNode(42, "MERGED")] } }];
  const gh = fakeGh(() => ({ stdout: JSON.stringify({ data: answers.shift() }) }));
  const { s, bridge, refresh } = notifyPane(t, { config: "notify_agents = true\nmerged_minutes = 0", searches: [] });
  cc.usePorts({ github: cc.githubCli({ run: gh.run }) });
  await refresh();
  await refresh();
  await refresh();
  assert.deepEqual(pasted(bridge), [MERGED_42]);
  assert.deepEqual(s.items, []);
  assert.ok(gh.calls.every((args) => searchVars(args).withMerged === "true"));
});

// ---------------------------------------------------------------------------
// Status changes that the bridge passes on
// ---------------------------------------------------------------------------

test("the port passes on a pane's status and process changes, and nothing else", async () => {
  const bridge = memoryBridge();
  const changed = [];
  portOf(bridge, { onPane: (p) => changed.push(p) });
  await bridge.emit({ type: "program_status_changed", session_id: "s1", block_id: "a" });
  await bridge.emit({ type: "process_changed", session_id: "s1", block_id: "b" });
  await bridge.emit({ type: "session_view_changed", session_id: "s1" });
  assert.deepEqual(changed, [
    { session_id: "s1", block_id: "a" },
    { session_id: "s1", block_id: "b" },
  ]);
});

test("a status change of a pane with a waiting message tries only that pane, with no snapshot", async () => {
  const looks = [onBranch(agentPane("a", { idle: false })), onBranch(agentPane("b", { idle: false }))];
  const { notifier, bridge, asked } = notifierOf(looks);
  await notifier.refresh([webPr(42)]);
  await notifier.refresh([webPr(42, { state: "MERGED" })]);
  const snapshots = asked();
  looks[0].pane.idle = true;
  looks[1].pane.idle = true;
  await notifier.paneChanged({ session_id: "s1", block_id: "a" });
  assert.deepEqual(typed(bridge), [
    ["a", MERGED_42],
    ["a", "enter"],
  ]);
  assert.equal(asked(), snapshots, "no snapshot");
  assert.equal(notifier.pending("https://github.com/acme/web/pull/42"), true, "b still waits");
});

test("a process change that shows the agent exited drops its waiting messages", async () => {
  const looks = [onBranch(agentPane("a", { idle: false }))];
  const { notifier, bridge, lines } = notifierOf(looks);
  await notifier.refresh([webPr(42)]);
  await notifier.refresh([webPr(42, { state: "MERGED" })]);
  Object.assign(looks[0].pane, { agent: "", pid: 100 });
  await notifier.paneChanged({ session_id: "s1", block_id: "a" });
  assert.deepEqual(bridge.changes, []);
  assert.deepEqual(lines, ["Dropped a message for acme/web#42 merged: its agent exited"]);
  assert.equal(notifier.pending("https://github.com/acme/web/pull/42"), false);
});

test("a status change of a pane with no waiting message looks at nothing", async () => {
  let looked = 0;
  const { notifier } = notifierOf([onBranch(agentPane("a"))], { look: async () => (looked++, null) });
  await notifier.paneChanged({ session_id: "s1", block_id: "a" });
  assert.equal(looked, 0);
});

test("through the bridge, an agent that turns idle gets its waiting message at once, without a refresh or a tab switch", async (t) => {
  const { bridge, refresh, a } = notifyPane(t, { state: "working", searches: [found(webPr(42)), found(webPr(42, { state: "MERGED" }))] });
  await refresh();
  await refresh();
  assert.deepEqual(bridge.changes, []);
  a.program_status.records[0].state = "idle";
  await bridge.emit({ type: "program_status_changed", session_id: "s1", block_id: "a" });
  await until(() => pasted(bridge).length, "the waiting message");
  assert.deepEqual(pasted(bridge), [MERGED_42]);
});
