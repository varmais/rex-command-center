// Tests for the parts of command-center.js that do not need Rex or GitHub.
// Run them with: node --test test/

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const cc = require("../command-center.js");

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

test("freshPrs drops a merged PR merged_minutes after it merged, and nextExpiry says when", () => {
  const now = Date.parse("2026-12-10T12:00:00.000Z");
  const min = 60000;
  const prs = [
    { number: 1, state: "OPEN", mergedAt: 0 },
    { number: 2, state: "MERGED", mergedAt: now - 1 * min },
    { number: 3, state: "MERGED", mergedAt: now - 6 * min },
    { number: 4, state: "MERGED", mergedAt: 0 },
    { number: 5, state: "MERGED", mergedAt: now - 4 * min },
  ];
  const numbers = (list) => list.map((p) => p.number);
  const cfg = cc.makeConfig({});
  assert.deepEqual(numbers(cc.freshPrs(prs, cfg, now)), [1, 2, 4, 5]);
  assert.equal(cc.nextExpiry(prs, cfg, now), now + 1 * min);
  assert.deepEqual(numbers(cc.freshPrs(prs, cfg, now + 2 * min)), [1, 2, 4]);
  assert.equal(cc.nextExpiry(prs, cfg, now + 2 * min), now + 4 * min);
  assert.equal(cc.nextExpiry(prs, cfg, now + 5 * min), 0);
  const off = cc.makeConfig({ merged_minutes: 0 });
  assert.deepEqual(numbers(cc.freshPrs(prs, off, now)), [1, 2, 3, 4, 5]);
  assert.equal(cc.nextExpiry(prs, off, now), 0);
});

test("toPr reads when a PR merged", () => {
  assert.equal(cc.toPr({ number: 1, url: "u", state: "MERGED", mergedAt: "2026-12-10T12:00:00Z" }).mergedAt, Date.parse("2026-12-10T12:00:00Z"));
  assert.equal(cc.toPr({ number: 1, url: "u", state: "OPEN", mergedAt: null }).mergedAt, 0);
});

test("combinePrs shows each PR one time, newest first", () => {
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
  const numbers = (prs) => prs.map((p) => p.number);
  assert.deepEqual(numbers(cc.combinePrs(data, cc.makeConfig({}))), [2, 3, 1]);
  // A query with its own sort keeps the order: the open PRs, then the merged PRs.
  assert.deepEqual(numbers(cc.combinePrs(data, cc.makeConfig({ query: "is:pr sort:created-asc" }))), [3, 1, 2]);
  assert.deepEqual(numbers(cc.combinePrs({ open: { nodes: [node(5, "2026-12-01T00:00:00Z")] } }, cc.makeConfig({}))), [5]);
  assert.deepEqual(cc.combinePrs(undefined, cc.makeConfig({})), []);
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

test("groupByRepo keeps the order of the search", () => {
  const groups = cc.groupByRepo([
    { repo: "a/x", number: 1 },
    { repo: "b/y", number: 2 },
    { repo: "a/x", number: 3 },
  ]);
  assert.deepEqual(
    groups.map((g) => [g.repo, g.prs.map((p) => p.number)]),
    [
      ["a/x", [1, 3]],
      ["b/y", [2]],
    ],
  );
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

test("combinePrs puts review requests first, once, and marks PRs by other people", () => {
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
  const prs = cc.combinePrs(data, cc.makeConfig({}));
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
  assert.equal(cc.combinePrs({ open: data.open }, cc.makeConfig({}))[1].byOther, false);
});

test("hiddenCount adds up what each search left out", () => {
  const nodes = (n) => Array.from({ length: n }, () => ({}));
  assert.equal(cc.hiddenCount({ open: { issueCount: 73, nodes: nodes(50) }, review: { issueCount: 2, nodes: nodes(2) } }), 23);
  assert.equal(cc.hiddenCount({ open: { issueCount: 3, nodes: nodes(3) }, merged: { issueCount: 60, nodes: nodes(50) } }), 10);
  assert.equal(cc.hiddenCount(undefined), 0);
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

test("buildLines heads the sections only when review requests exist", () => {
  const mine = [{ section: "mine", repo: "a/x", prs: [{ number: 1 }, { number: 2 }] }];
  assert.deepEqual(
    cc.buildLines(mine).map((l) => l.kind),
    ["repo", "pr", "pr"],
  );
  const both = [{ section: "review", repo: "b/y", prs: [{ number: 3 }] }, ...mine, { section: "mine", repo: "c/z", prs: [{ number: 4 }] }];
  const lines = cc.buildLines(both);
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

test("groupByRepo keeps a repo in two sections apart", () => {
  const groups = cc.groupByRepo([
    { section: "review", repo: "a/x", number: 1 },
    { section: "mine", repo: "a/x", number: 2 },
  ]);
  assert.deepEqual(
    groups.map((g) => [g.section, g.repo, g.prs.length]),
    [
      ["review", "a/x", 1],
      ["mine", "a/x", 1],
    ],
  );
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
});

test("merge and approve refuse what GitHub would refuse", () => {
  const pr = { number: 5, state: "OPEN", draft: false, mergeable: "MERGEABLE", byOther: true };
  assert.equal(cc.mergeRefusal(pr), "");
  assert.match(cc.mergeRefusal({ ...pr, draft: true }), /draft/);
  assert.match(cc.mergeRefusal({ ...pr, mergeable: "CONFLICTING" }), /conflicts/);
  assert.match(cc.mergeRefusal({ ...pr, state: "MERGED" }), /is merged/);
  assert.equal(cc.approveRefusal(pr), "");
  assert.match(cc.approveRefusal({ ...pr, byOther: false }), /your own PR/);
  assert.match(cc.approveRefusal({ ...pr, state: "CLOSED" }), /is closed/);
});

test("mergeChoices offers the methods the repository allows, merge_method first", () => {
  const keys = (pr, preferred) => cc.mergeChoices(pr, preferred).map((c) => `${c.key}:${c.method}`);
  assert.deepEqual(keys({ methods: [] }, "squash"), ["s:squash", "c:merge", "r:rebase"]);
  assert.deepEqual(keys({ methods: [] }, "rebase"), ["r:rebase", "c:merge", "s:squash"]);
  assert.deepEqual(keys({ methods: ["merge", "rebase"] }, "squash"), ["c:merge", "r:rebase"]);
  assert.deepEqual(keys({}, "merge"), ["c:merge", "s:squash", "r:rebase"]);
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

test("bypassVerdict: the rulesets that block a merge decide, then classic protection", () => {
  // The rules of a branch with an org baseline (no force push, no deletion)
  // and a PR gate (reviews and checks), as GitHub lists them.
  const rules = [
    { type: "non_fast_forward", ruleset_id: 1 },
    { type: "deletion", ruleset_id: 1 },
    { type: "pull_request", ruleset_id: 2 },
    { type: "required_status_checks", ruleset_id: 2 },
    { type: "non_fast_forward", ruleset_id: 2 },
  ];
  const gate = (bypass) => ({ id: 2, name: "pr-gate", current_user_can_bypass: bypass });
  const baseline = { id: 1, name: "baseline", current_user_can_bypass: "never" };

  // viewerCanMergeAsAdmin is false for a PR that only rulesets block, also
  // for a bypass actor. The ruleset says yes.
  assert.deepEqual(cc.bypassVerdict({ rules, rulesets: [baseline, gate("pull_requests_only")], base: "main" }), {
    ok: true,
    past: ["pr-gate"],
  });
  assert.deepEqual(cc.bypassVerdict({ rules, rulesets: [gate("always")] }), { ok: true, past: ["pr-gate"] });
  assert.deepEqual(cc.bypassVerdict({ rules, rulesets: [gate("never")], base: "main", canAdmin: true }), {
    ok: false,
    reason: "you cannot bypass pr-gate on main",
  });
  // No ruleset blocks: classic branch protection decides.
  assert.deepEqual(cc.bypassVerdict({ rules: rules.slice(0, 2), rulesets: [], canAdmin: true }), { ok: true, past: [] });
  assert.deepEqual(cc.bypassVerdict({ rules: [], rulesets: [], base: "main" }), {
    ok: false,
    reason: "GitHub does not let you merge past the rules of main",
  });
});

test("rulesPath keeps the slashes of a branch and encodes the rest", () => {
  assert.equal(cc.rulesPath("acme/web", "main"), "repos/acme/web/rules/branches/main?per_page=100");
  assert.equal(cc.rulesPath("acme/web", "release/v1#2"), "repos/acme/web/rules/branches/release/v1%232?per_page=100");
});

test("inScope keeps the PRs of the tab's repositories, or all", () => {
  const prs = [
    { number: 1, repo: "Acme/Web" },
    { number: 2, repo: "acme/api" },
    { number: 3, repo: "acme/api", headRepo: "me/web" },
  ];
  const numbers = (list) => list.map((p) => p.number);
  assert.deepEqual(numbers(cc.inScope(prs, "repo", ["acme/web"])), [1]);
  assert.deepEqual(numbers(cc.inScope(prs, "repo", ["me/web"])), [3]);
  assert.deepEqual(numbers(cc.inScope(prs, "repo", ["acme/web", "acme/api"])), [1, 2, 3]);
  assert.deepEqual(numbers(cc.inScope(prs, "repo", [])), [1, 2, 3]);
  assert.deepEqual(numbers(cc.inScope(prs, "repo", null)), [1, 2, 3]);
  assert.deepEqual(numbers(cc.inScope(prs, "all", ["acme/web"])), [1, 2, 3]);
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
