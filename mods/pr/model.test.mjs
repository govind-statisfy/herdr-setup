import test from "node:test";
import assert from "node:assert/strict";
import { normalize, reviewLabel, GROUPS, matches, tally, checkRows, labelInk, listQuery, fileRows, parsePatch, labelChange, timeline, cleanBody, excerpt } from "./model.js";

const node = (over = {}) => ({
  number: 7, title: "Add the thing", url: "u", state: "OPEN", isDraft: false, headRefName: "feat/x", mergeable: "MERGEABLE",
  reviewDecision: "REVIEW_REQUIRED", author: { login: "ann" }, labels: { nodes: [{ name: "bug", color: "FF570A" }] },
  reviewRequests: { nodes: [{ requestedReviewer: { login: "me" } }, { requestedReviewer: { slug: "core" } }, { requestedReviewer: null }] },
  latestReviews: { nodes: [{ state: "APPROVED", author: { login: "bob" } }] }, comments: { totalCount: 3 },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] }, ...over,
});
const group = (id) => GROUPS.find((g) => g.id === id);

test("normalize reads state, reviewers and the rollup", () => {
  const pr = normalize(node());
  assert.equal(pr.state, "open");
  assert.deepEqual(pr.requested, ["me", "team/core"]);
  assert.equal(pr.checks, "failure");
  assert.equal(normalize(node({ isDraft: true })).state, "draft");
  assert.equal(normalize(node({ state: "MERGED", isDraft: true })).state, "merged");
  assert.equal(normalize(node({ commits: { nodes: [{ commit: { statusCheckRollup: null } }] } })).checks, null);
  assert.equal(normalize(node({ commits: { nodes: [{ commit: { statusCheckRollup: { state: "EXPECTED" } } }] } })).checks, "pending");
  assert.equal(normalize(node({ author: null })).author, "ghost");
});

test("review label follows the state before the decision", () => {
  assert.equal(reviewLabel(normalize(node())), "Review required");
  assert.equal(reviewLabel(normalize(node({ isDraft: true, reviewDecision: "APPROVED" }))), "Draft");
  assert.equal(reviewLabel(normalize(node({ state: "CLOSED" }))), "Closed");
  assert.equal(reviewLabel(normalize(node({ reviewDecision: null }))), "");
});

test("groups", () => {
  const pr = normalize(node());
  assert.ok(group("review").has(pr, "me"));
  assert.ok(!group("review").has(pr, "ann"));
  assert.ok(!group("review").has(normalize(node({ isDraft: true })), "me"));
  assert.ok(group("mine").has(pr, "ann"));
  assert.ok(group("failing").has(pr));
  assert.ok(group("conflicts").has(normalize(node({ mergeable: "CONFLICTING" }))));
  assert.ok(!group("conflicts").has(normalize(node({ state: "CLOSED", mergeable: "CONFLICTING" }))));
  assert.ok(!group("approved").has(normalize(node({ isDraft: true, reviewDecision: "APPROVED" }))));
});

test("matches and tally", () => {
  const pr = normalize(node());
  assert.ok(matches(pr, { text: "#7" }));
  assert.ok(matches(pr, { text: "BUG", author: "ann", label: "bug" }));
  assert.ok(!matches(pr, { author: "bob" }));
  assert.ok(!matches(pr, { label: "docs" }));
  assert.deepEqual(tally(["b", "a", "b", "c"]), [["b", 2], ["a", 1], ["c", 1]]);
});

test("checks sort with failures first and carry Actions ids", () => {
  const rows = checkRows({ commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [
    { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SUCCESS", databaseId: 1, checkSuite: { workflowRun: { databaseId: 10, workflow: { name: "CI" } } } },
    { __typename: "StatusContext", context: "CodeRabbit", state: "PENDING", targetUrl: "t" },
    { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", databaseId: 2, checkSuite: { workflowRun: { databaseId: 10, workflow: { name: "CI" } } } },
    { __typename: "CheckRun", name: "ext", status: "IN_PROGRESS", conclusion: null, databaseId: 3, checkSuite: { workflowRun: null } },
  ] } } } }] } });
  assert.deepEqual(rows.map((r) => [r.name, r.kind, r.run, r.job]),
    [["CI / test", "failure", 10, 2], ["ext", "running", null, null], ["CodeRabbit", "queued", null, null], ["CI / lint", "success", 10, 1]]);
  assert.deepEqual(checkRows({}), []);
});

test("label ink keeps a readable color and lifts one near the background", () => {
  assert.equal(labelInk("FF570A", "#101010", "#eeeeee"), "#FF570A");
  assert.notEqual(labelInk("000000", "#101010", "#eeeeee"), "#000000");
  assert.equal(labelInk("zzz", "#101010", "#eeeeee"), null);
  assert.equal(labelInk("000000", "rgb(0,0,0)", "#eeeeee"), "#000000");
});

test("list query asks the right states", () => {
  assert.match(listQuery(false), /states:\[OPEN\],first:100/);
  assert.match(listQuery(true), /states:\[CLOSED,MERGED\],first:50/);
});

test("patch lines carry the numbers of both versions", () => {
  const { lines, more } = parsePatch("@@ -10,3 +10,4 @@ def f():\n a\n-b\n+c\n+d\n e\n\\ No newline at end of file");
  assert.deepEqual(lines.map((l) => [l.kind, l.old, l.new, l.text]), [
    ["hunk", null, null, "@@ -10,3 +10,4 @@ def f():"], ["ctx", 10, 10, "a"], ["del", 11, null, "b"],
    ["add", null, 11, "c"], ["add", null, 12, "d"], ["ctx", 12, 13, "e"], ["meta", null, null, "No newline at end of file"]]);
  assert.equal(more, 0);
  assert.equal(parsePatch("@@ -1 +1 @@\n-a\n+b\n c", 2).more, 2);
  assert.deepEqual(parsePatch("@@ -1 +1 @@\n-a").lines[1], { kind: "del", old: 1, new: null, text: "a" });
});

test("file rows and label change", () => {
  assert.deepEqual(fileRows([{ filename: "a.py", status: "renamed", previous_filename: "b.py", additions: 1, deletions: 2 }]),
    [{ path: "a.py", from: "b.py", status: "renamed", additions: 1, deletions: 2, patch: null }]);
  assert.deepEqual(labelChange(["a", "b"], new Set(["b", "c"])), { add: ["c"], remove: ["a"] });
});

test("timeline orders the conversation and folds bots and resolved threads", () => {
  const bot = { __typename: "Bot", login: "rabbit" }, ann = { __typename: "User", login: "ann" };
  const items = timeline({
    thread: { nodes: [{ id: "c1", author: bot, body: "<!-- x -->\nSummary", createdAt: "2026-01-03T00:00:00Z" }, { id: "c2", author: ann, body: "ok", createdAt: "2026-01-01T00:00:00Z" }] },
    reviews: { nodes: [{ id: "r1", author: bot, state: "COMMENTED", body: "", submittedAt: "2026-01-02T00:00:00Z" }, { id: "r2", author: ann, state: "APPROVED", body: "", submittedAt: "2026-01-04T00:00:00Z" }] },
    reviewThreads: { nodes: [{ id: "t1", isResolved: true, path: "a.py", line: 3, comments: { nodes: [{ author: ann, body: "why?", createdAt: "2026-01-02T12:00:00Z" }, { author: null, body: "done", createdAt: "2026-01-02T13:00:00Z" }] } },
      { id: "t0", isResolved: false, path: "b.py", line: null, comments: { nodes: [] } }] },
  });
  assert.deepEqual(items.map((i) => [i.id, i.kind, i.quiet]), [["c2", "comment", false], ["t1", "thread", true], ["c1", "comment", true], ["r2", "review", false]]);
  assert.equal(items[2].body, "Summary");
  assert.deepEqual(items[1].replies.map((r) => r.author), ["ghost"]);
  assert.deepEqual(timeline({}), []);
});

test("clean body and excerpt", () => {
  assert.equal(cleanBody("a<!-- b\nc -->d\r\n"), "ad");
  assert.equal(cleanBody(null), "");
  assert.deepEqual(excerpt("ab\ncd\nef", 3), { text: "ab\ncd", cut: true });
  assert.deepEqual(excerpt("short"), { text: "short", cut: false });
  assert.deepEqual(excerpt("abcdef", 3), { text: "abcdef", cut: false });
});
