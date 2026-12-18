// What the CI mod knows without the app: run states, GitHub paths, workflow files, dispatch
// inputs and failed logs. Nothing here touches the app, so it runs under node.

// A run, job or step → { kind: "running" | "queued" | "success" | "failure" | "warning" |
// "neutral", label, done }. `done`: it can no longer change.
export function stateOf(item) {
  const status = item?.status, conclusion = item?.conclusion;
  if (status === "in_progress") return { kind: "running", label: "running", done: false };
  if (status && status !== "completed") return { kind: "queued", label: String(status).replace(/_/g, " "), done: false };
  if (conclusion === "success") return { kind: "success", label: "passed", done: true };
  if (["failure", "timed_out", "startup_failure"].includes(conclusion)) return { kind: "failure", label: conclusion === "failure" ? "failed" : conclusion.replace(/_/g, " "), done: true };
  if (conclusion === "action_required") return { kind: "warning", label: "action required", done: true };
  return { kind: "neutral", label: conclusion || "completed", done: status === "completed" };
}

// The status chips of the runs list.
export const STATUS = [
  { id: "all", label: "All", has: () => true },
  { id: "live", label: "Running", has: (kind) => kind === "running" || kind === "queued" },
  { id: "failed", label: "Failed", has: (kind) => kind === "failure" || kind === "warning" },
  { id: "passed", label: "Passed", has: (kind) => kind === "success" },
];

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

export function duration(from, to = Date.now()) {
  const a = Date.parse(from || ""), b = typeof to === "number" ? to : Date.parse(to || "");
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return "";
  const s = Math.round((b - a) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

// The runs of one branch are asked of GitHub (`branch=`): a filter over the repository's last
// runs would miss a branch whose runs are older than that page.
export function runsPath(repo, { branch = null, perPage = 30 } = {}) {
  const query = [`per_page=${perPage}`, ...(branch ? [`branch=${encodeURIComponent(branch)}`] : [])].join("&");
  return `repos/${repo.slug}/actions/runs?${query}`;
}

// The argv of `gh` for a workflow_dispatch. Each input goes as a string, which is what GitHub takes.
export function dispatchArgs(repo, file, ref, inputs) {
  const args = ["api", "--hostname", repo.host, "--method", "POST", "--header", "Accept: application/vnd.github+json",
    `repos/${repo.slug}/actions/workflows/${encodeURIComponent(file)}/dispatches`, "-f", `ref=${ref}`];
  for (const [name, value] of Object.entries(inputs)) args.push("-f", `inputs[${name}]=${value}`);
  return args;
}

// A workflow file's name and whether a person can start it, read without a YAML parser: `name:`
// at the left edge, and `workflow_dispatch` as a key, a list item or a flow-list member of `on`.
export function workflowInfo(text, file) {
  const name = /^name:\s*(.+?)\s*$/m.exec(text)?.[1]?.replace(/^(["'])(.*)\1$/, "$2") ?? file;
  const dispatch = /^\s*(?:-\s*)?workflow_dispatch\s*:?\s*(?:#.*)?$/m.test(text)
    || /^on:\s*\[[^\]]*\bworkflow_dispatch\b[^\]]*\]/m.test(text)
    || /^on:\s*workflow_dispatch\s*$/m.test(text);
  return { file, name, dispatch };
}

// `on.workflow_dispatch.inputs` as parsed YAML → [{ name, type, description, required, value, options }].
// `value` is the default as the string the form starts with.
export function normalizeInputs(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  return Object.entries(raw).map(([name, spec]) => {
    const s = spec && typeof spec === "object" ? spec : {};
    const type = ["boolean", "choice", "number", "environment"].includes(s.type) ? s.type : "string";
    const options = type === "choice" && Array.isArray(s.options) ? s.options.map(String) : [];
    let value = s.default === undefined || s.default === null ? "" : String(s.default);
    if (type === "boolean") value = value === "true" ? "true" : "false";
    if (type === "choice" && !options.includes(value)) value = options[0] ?? "";
    return { name, type, description: typeof s.description === "string" ? s.description : "", required: s.required === true, value, options };
  });
}

// The required inputs that have no value.
export function missing(inputs, values) {
  return inputs.filter((i) => i.required && !String(values[i.name] ?? "").trim()).map((i) => i.name);
}

// Only inputs with a value are sent: GitHub applies the workflow's default to the others.
export function filled(inputs, values) {
  return Object.fromEntries(inputs.map((i) => [i.name, String(values[i.name] ?? "")]).filter(([, v]) => v !== ""));
}

// `gh run view --job <id> --log-failed` → the last `max` lines as [{ step, text }], without the
// job name, the timestamp and terminal color codes.
export function failedLines(text, max = 400) {
  const out = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split("\t");
    const step = parts.length >= 3 ? parts[1] : "";
    const body = (parts.length >= 3 ? parts.slice(2).join("\t") : line)
      .replace(/^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
    out.push({ step, text: body });
  }
  return out.slice(-max);
}

// The first lines of what `gh` wrote, or the message of GitHub's JSON error.
export function errorText(stderr, stdout) {
  const text = String(stderr || stdout || "").trim();
  try { const parsed = JSON.parse(text); if (parsed.message) return parsed.message; } catch {}
  return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 3).join(" ");
}
