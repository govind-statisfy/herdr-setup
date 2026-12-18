// What the PR mod knows without the app: the GraphQL queries, a pull request as the views read
// it, the status groups, check states and label colors. Nothing here touches the app, so it
// runs under node.

const PR_FIELDS = `number title url state isDraft createdAt updatedAt headRefName additions deletions changedFiles mergeable reviewDecision
  author{login} labels(first:20){nodes{name color}}
  reviewRequests(first:20){nodes{requestedReviewer{__typename ... on User{login} ... on Team{slug}}}}
  latestReviews(first:20){nodes{state author{login}}}
  comments{totalCount}`;

export const OPEN_LIMIT = 100;
export const CLOSED_LIMIT = 50;

// The list asks only for the state of the checks rollup: its contexts make the query several
// times slower, and only the detail view shows them.
export function listQuery(closed) {
  const states = closed ? "[CLOSED,MERGED]" : "[OPEN]";
  return `query($owner:String!,$name:String!){ viewer{login} repository(owner:$owner,name:$name){
    labels(first:100,orderBy:{field:NAME,direction:ASC}){nodes{name color}}
    open: pullRequests(states:[OPEN]){totalCount}
    pullRequests(states:${states},first:${closed ? CLOSED_LIMIT : OPEN_LIMIT},orderBy:{field:UPDATED_AT,direction:DESC}){ totalCount nodes{
      ${PR_FIELDS} commits(last:1){nodes{commit{statusCheckRollup{state}}}} } } } }`;
}

export const DETAIL_QUERY = `query($owner:String!,$name:String!,$number:Int!){ repository(owner:$owner,name:$name){ pullRequest(number:$number){
  ${PR_FIELDS} body
  thread: comments(first:60){nodes{id author{__typename login} body createdAt}}
  reviews(first:60){nodes{id author{__typename login} state body submittedAt}}
  reviewThreads(first:60){nodes{id isResolved path line comments(first:20){nodes{author{__typename login} body createdAt}}}}
  commits(last:1){nodes{commit{statusCheckRollup{state contexts(first:100){nodes{ __typename
    ... on CheckRun{name status conclusion detailsUrl databaseId checkSuite{workflowRun{databaseId workflow{name}}}}
    ... on StatusContext{context state targetUrl} }}}}}} } } }`;

// A pull request node → what the views read. `state`: "open" | "draft" | "merged" | "closed".
// `checks`: "success" | "failure" | "pending" | null (the head commit has no checks).
export function normalize(n) {
  const roll = n.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null;
  const open = n.state === "OPEN";
  return {
    number: n.number, title: n.title ?? "", url: n.url ?? "", branch: n.headRefName ?? "",
    state: n.state === "MERGED" ? "merged" : !open ? "closed" : n.isDraft ? "draft" : "open",
    createdAt: n.createdAt, updatedAt: n.updatedAt,
    additions: n.additions ?? 0, deletions: n.deletions ?? 0, files: n.changedFiles ?? 0, comments: n.comments?.totalCount ?? 0,
    author: n.author?.login ?? "ghost",
    labels: (n.labels?.nodes ?? []).map((l) => ({ name: l.name, color: l.color })),
    requested: (n.reviewRequests?.nodes ?? []).map((r) => r.requestedReviewer?.login ?? (r.requestedReviewer?.slug ? `team/${r.requestedReviewer.slug}` : null)).filter(Boolean),
    reviews: (n.latestReviews?.nodes ?? []).map((r) => ({ login: r.author?.login ?? "ghost", state: r.state })),
    review: open ? n.reviewDecision ?? null : null,
    conflicts: open && n.mergeable === "CONFLICTING",
    checks: roll === "SUCCESS" ? "success" : roll === "FAILURE" || roll === "ERROR" ? "failure" : roll ? "pending" : null,
  };
}

export function reviewLabel(pr) {
  if (pr.state === "merged") return "Merged";
  if (pr.state === "closed") return "Closed";
  if (pr.state === "draft") return "Draft";
  return { APPROVED: "Approved", CHANGES_REQUESTED: "Changes requested", REVIEW_REQUIRED: "Review required" }[pr.review] ?? "";
}

export const REVIEW_STATE = { APPROVED: "approved", CHANGES_REQUESTED: "changes requested", COMMENTED: "commented", DISMISSED: "dismissed", PENDING: "pending" };

// The status chips of the list. `me`: the login `gh` acts as.
export const GROUPS = [
  { id: "all", label: "All", has: () => true },
  { id: "review", label: "Needs your review", has: (p, me) => p.state === "open" && p.requested.includes(me) },
  { id: "mine", label: "Yours", has: (p, me) => p.author === me },
  { id: "failing", label: "Failing", has: (p) => p.checks === "failure" },
  { id: "conflicts", label: "Conflicts", has: (p) => p.conflicts },
  { id: "approved", label: "Approved", has: (p) => p.state === "open" && p.review === "APPROVED" },
  { id: "drafts", label: "Drafts", has: (p) => p.state === "draft" },
];

export function matches(pr, { text = "", author = null, label = null } = {}) {
  if (author && pr.author !== author) return false;
  if (label && !pr.labels.some((l) => l.name === label)) return false;
  const q = text.trim().toLowerCase();
  return !q || [pr.title, pr.branch, pr.author, `#${pr.number}`, ...pr.labels.map((l) => l.name)].some((s) => s.toLowerCase().includes(q));
}

// [[value, count]] with the most frequent first, then by name.
export function tally(values) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

const CHECK_ORDER = ["failure", "warning", "running", "queued", "neutral", "success"];

function checkKind(c) {
  if (c.__typename === "StatusContext") {
    return c.state === "SUCCESS" ? "success" : c.state === "FAILURE" || c.state === "ERROR" ? "failure" : "queued";
  }
  if (c.status !== "COMPLETED") return c.status === "IN_PROGRESS" ? "running" : "queued";
  if (c.conclusion === "SUCCESS") return "success";
  if (["FAILURE", "TIMED_OUT", "STARTUP_FAILURE"].includes(c.conclusion)) return "failure";
  return c.conclusion === "ACTION_REQUIRED" ? "warning" : "neutral";
}

// A detail node → its checks as [{ name, kind, url, run, job }], the ones to act on first.
// `run` and `job` are the Actions ids of a check that a workflow made, else null.
export function checkRows(n) {
  const contexts = n.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [];
  return contexts.map((c) => {
    const flow = c.checkSuite?.workflowRun;
    return c.__typename === "StatusContext"
      ? { name: c.context, kind: checkKind(c), url: c.targetUrl ?? "", run: null, job: null }
      : { name: [flow?.workflow?.name, c.name].filter(Boolean).join(" / "), kind: checkKind(c), url: c.detailsUrl ?? "", run: flow?.databaseId ?? null, job: flow ? c.databaseId ?? null : null };
  }).sort((a, b) => CHECK_ORDER.indexOf(a.kind) - CHECK_ORDER.indexOf(b.kind) || a.name.localeCompare(b.name));
}

const HEX = /^#[0-9a-f]{6}/i;
const channels = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const luminance = (hex) => { const [r, g, b] = channels(hex); return (0.299 * r + 0.587 * g + 0.114 * b) / 255; };

// GitHub's label color ("FF570A") as a text color on `background`. A label picked for GitHub's
// white page can be near the theme's background: it is then mixed with the foreground.
export function labelInk(color, background, foreground) {
  const c = `#${color}`;
  if (!HEX.test(c)) return null;
  if (!HEX.test(background ?? "") || !HEX.test(foreground ?? "") || Math.abs(luminance(c) - luminance(background)) >= 0.3) return c;
  const a = channels(c), b = channels(foreground);
  return `#${a.map((v, i) => Math.round(v * 0.45 + b[i] * 0.55).toString(16).padStart(2, "0")).join("")}`;
}

export function relTime(iso, now = Date.now()) {
  const at = Date.parse(iso || "");
  if (!Number.isFinite(at)) return "";
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  return new Date(at).toISOString().slice(0, 10);
}

// The first lines of what `gh` wrote, or the message of GitHub's JSON error.
export function errorText(stderr, stdout) {
  const text = String(stderr || stdout || "").trim();
  try { const parsed = JSON.parse(text); if (parsed.message) return parsed.message; } catch {}
  return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 3).join(" ");
}

// GitHub's `pulls/<n>/files` rows → [{ path, from, status, additions, deletions, patch }].
// `patch` is null for a binary file and for a diff GitHub finds too large to send.
export function fileRows(rows) {
  return (rows ?? []).map((f) => ({ path: f.filename, from: f.previous_filename ?? null, status: f.status ?? "modified",
    additions: f.additions ?? 0, deletions: f.deletions ?? 0, patch: typeof f.patch === "string" ? f.patch : null }));
}

export const DIFF_LIMIT = 1200;

// One file's patch → { lines: [{ kind: "hunk" | "add" | "del" | "ctx" | "meta", old, new, text }], more }.
// `old` and `new` are the line numbers in each version; `more`: the lines past `max` that are left out.
export function parsePatch(patch, max = DIFF_LIMIT) {
  const raw = String(patch ?? "").split("\n");
  let o = 0, n = 0;
  const lines = raw.slice(0, max).map((line) => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { o = Number(hunk[1]); n = Number(hunk[2]); return { kind: "hunk", old: null, new: null, text: line }; }
    if (line.startsWith("+")) return { kind: "add", old: null, new: n++, text: line.slice(1) };
    if (line.startsWith("-")) return { kind: "del", old: o++, new: null, text: line.slice(1) };
    if (line.startsWith("\\")) return { kind: "meta", old: null, new: null, text: line.slice(2) };
    return { kind: "ctx", old: o++, new: n++, text: line.slice(1) };
  });
  return { lines, more: Math.max(0, raw.length - max) };
}

// The labels to add and to remove so that the pull request has exactly `wanted`.
export function labelChange(current, wanted) {
  return { add: [...wanted].filter((name) => !current.includes(name)), remove: current.filter((name) => !wanted.has(name)) };
}

// A body as it reads: without the HTML comments that bots and templates leave in it.
export function cleanBody(text) {
  return String(text ?? "").replace(/<!--[\s\S]*?-->/g, "").replace(/\r\n/g, "\n").trim();
}

const who = (a) => ({ author: a?.login ?? "ghost", bot: a?.__typename === "Bot" });

// A detail node → its conversation, oldest first: [{ id, kind: "comment" | "review" | "thread",
// author, bot, at, body, quiet }]. A review also has `state`; a thread (the comments on one
// place in the diff) has `path`, `line`, `resolved` and `replies`. `quiet`: it starts folded,
// which is so for what a bot wrote and for a resolved thread. A review with no text and no
// verdict is left out: its content is its threads.
export function timeline(n) {
  const items = [];
  for (const c of n.thread?.nodes ?? []) {
    const by = who(c.author);
    items.push({ id: c.id, kind: "comment", ...by, at: c.createdAt, body: cleanBody(c.body), quiet: by.bot });
  }
  for (const r of n.reviews?.nodes ?? []) {
    const by = who(r.author), body = cleanBody(r.body);
    if (!body && !["APPROVED", "CHANGES_REQUESTED"].includes(r.state)) continue;
    items.push({ id: r.id, kind: "review", state: r.state, ...by, at: r.submittedAt, body, quiet: by.bot && Boolean(body) });
  }
  for (const t of n.reviewThreads?.nodes ?? []) {
    const [first, ...rest] = t.comments?.nodes ?? [];
    if (!first) continue;
    const by = who(first.author);
    items.push({ id: t.id, kind: "thread", path: t.path ?? "", line: t.line ?? null, resolved: Boolean(t.isResolved), ...by, at: first.createdAt, body: cleanBody(first.body),
      replies: rest.map((c) => ({ ...who(c.author), at: c.createdAt, body: cleanBody(c.body) })), quiet: by.bot || Boolean(t.isResolved) });
  }
  return items.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export const BODY_LIMIT = 1500;

// A long body up to the end of the line where `max` falls: { text, cut }.
export function excerpt(body, max = BODY_LIMIT) {
  if (body.length <= max) return { text: body, cut: false };
  const end = body.indexOf("\n", max);
  return end < 0 ? { text: body, cut: false } : { text: body.slice(0, end), cut: true };
}
