// Tests for command-center.js. They need neither Rex nor GitHub: GitHub is
// reached through the github port, and the tests give it a fake `gh`.
// Run them with: node --test test/

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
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
  assert.equal(cfg.follow, true);
  assert.equal(cc.makeConfig({ follow: false }).follow, false);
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
  assert.deepEqual(await searchOf({}), { prs: [], hidden: 0 });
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
  // lib/follow.lua reads the width from this file, in this form.
  assert.equal(store.file("width"), path.join(dir, "width.json"));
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
