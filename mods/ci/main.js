// GitHub Actions for the space this tab is in: the runs of the space's branch (or of every
// branch), a run's jobs and failed log, and the start of a workflow_dispatch workflow.
//
// The space comes from props `{ space }`, else the space in front when the tab opens. Its
// repository and branch are those of its first terminal, and follow it (a checkout, a cd).
// Props can also open the tab at one place: `{ run }` (a run id), `{ run, job }` (that job's
// failed log), `{ tab: "dispatch", workflow }` (a workflow file's form).

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, theme, settings, notify, props, window, checking } from "herdr";
import { repoOf, Github } from "./gh.js";
import { stateOf, STATUS, relTime, duration, workflowInfo, normalizeInputs, missing, filled, failedLines, errorText } from "./model.js";

const MOD = "ci";
const TICK = 5000;
// A copy keeps its timers in a hidden tab, and each one spends the same GitHub rate limit:
// nothing is asked while this tab is not the one shown.
const LIVE_EVERY = 10_000;
const IDLE_EVERY = 60_000;
// A first click on Cancel, Rerun or Run workflow arms it for this long; the second one acts.
const ARM_MS = 10_000;
// After a dispatch or a rerun GitHub takes a moment to show the new run: look often for this long.
const WATCH_MS = 90_000;

const INPUTS = 'require "yaml"; require "json"; d = YAML.load_file(ARGV[0]); on = d.is_a?(Hash) ? (d["on"] || d[true]) : nil; '
  + 'wd = on.is_a?(Hash) ? on["workflow_dispatch"] : nil; puts JSON.generate((wd.is_a?(Hash) && wd["inputs"]) || {})';

const message = (e) => String(e?.message ?? e);
const mono = () => settings()?.font_family ?? "JetBrains Mono";
const tint = (color, alpha) => (/^#[0-9a-f]{6}$/i.test(color ?? "") ? color + alpha : color);
const kindColor = (kind, t) => ({ success: t.ansi2, failure: t.ansi1, warning: t.ansi3, running: t.working, queued: t.muted })[kind] ?? t.dim;
const GLYPH = { success: "✓", failure: "✕", warning: "!", queued: "○", neutral: "–" };

export default class Ci extends View {
  init(given, cx) {
    const p = (given && Object.keys(given).length ? given : props()) || {};
    this.spaceId = p.space ?? focused()?.space ?? spaces().find((s) => s.active)?.id ?? null;
    this.tab = p.tab === "dispatch" ? "dispatch" : "runs";
    this.want = { run: Number(p.run) || null, job: Number(p.job) || null, workflow: p.workflow ?? null };
    this.scope = "branch"; // "branch": the runs of the space's branch; "all": the repository's
    this.status = "all";
    this.filter = this.input("Filter runs");
    this.flowFilter = this.input("Filter workflows");
    this.where = { cwd: null, on: null, branch: null };
    this.repo = null; this.gh = null; this.root = null; this.repoError = null;
    this.runs = []; this.runsKey = null; this.runsAt = 0; this.runsLoading = false; this.runsLoaded = false; this.runsError = null;
    this.detail = null;
    this.armed = null; // { key, at }
    this.watchUntil = 0;
    this.banner = "";
    this.flow = this.newFlow();
    this.logScroll = ScrollHandle.new();
    if (checking()) return;
    this.sync(cx);
    cx.timer.every(TICK, (cx) => this.tick(cx));
  }

  input(placeholder, value = "") {
    const state = InputState.new({ placeholder, value });
    state.on("change", (_e, cx) => cx.notify());
    return state;
  }

  newFlow() {
    return { files: null, loading: false, error: null, pick: null, inputs: [], inputsLoading: false, inputsError: null,
      values: {}, fields: {}, ref: this.flow?.ref ?? this.input("branch or tag"), sending: false, sendError: null };
  }

  // ---- where this tab is ----------------------------------------------------

  space() { return spaces().find((s) => s.id === this.spaceId) ?? null; }

  location() {
    const s = this.space();
    if (!s) return { cwd: null, on: null, branch: null };
    const tabs = new Set((s.tabs ?? []).map((tab) => tab.id));
    const pane = panes().find((p) => tabs.has(p.tab) && p.terminal && p.cwd);
    return { cwd: pane?.cwd ?? s.folder ?? null, on: s.machine ?? null, branch: pane?.branch ?? null };
  }

  // True while this tab is the one the window shows.
  shown() {
    const s = this.space();
    if (!s?.active) return false;
    const tabs = new Map((s.tabs ?? []).map((tab) => [tab.id, tab]));
    const mine = panes().find((p) => p.mod === MOD && tabs.has(p.tab));
    return mine ? Boolean(tabs.get(mine.tab)?.active) : true;
  }

  branch() { return this.scope === "branch" ? this.where.branch : null; }

  sync(cx) {
    const now = this.location();
    const moved = now.cwd !== this.where.cwd || now.on !== this.where.on;
    const switched = now.branch !== this.where.branch;
    this.where = now;
    if (moved) { this.resolve(cx); return; }
    if (!switched || !this.gh) return;
    if (!this.flow.sending) { this.flow = this.newFlow(); this.setRef(); if (this.tab === "dispatch") this.loadFlows(cx); }
    if (this.scope === "branch") { this.detail = null; this.loadRuns(cx); } else cx.notify();
  }

  resolve(cx) {
    const { cwd, on } = this.where;
    const token = this.resolving = {};
    this.gh = null; this.repo = null; this.repoError = null; this.detail = null;
    this.runs = []; this.runsKey = null; this.runsLoaded = false; this.runsError = null;
    this.flow = this.newFlow();
    if (!cwd) { this.repoError = "This space has no folder to find a repository in."; cx.notify(); return; }
    cx.spawn(async (cx) => {
      try {
        const [repo, top] = await Promise.all([repoOf(cwd, on), exec("git", ["rev-parse", "--show-toplevel"], { cwd, on })]);
        if (this.resolving !== token) return;
        this.repo = repo;
        this.root = top.code === 0 ? top.stdout.trim() : cwd;
        this.gh = new Github(repo, cwd, on);
        this.setRef();
        this.loadRuns(cx);
        if (this.tab === "dispatch") this.loadFlows(cx);
        if (this.want.run) {
          this.detail = { id: this.want.run, run: null, jobs: [], at: 0, loading: false, error: null, note: "", log: null };
          this.want.run = null;
          this.loadDetail(cx);
        }
      } catch (e) {
        if (this.resolving === token) this.repoError = message(e);
      }
      cx.notify();
    });
    cx.notify();
  }

  setRef() { this.flow.ref.set_value(this.where.branch ?? this.repo?.defaultBranch ?? ""); }

  tick(cx) {
    if (!window()?.visible || !this.shown()) return;
    this.sync(cx);
    if (!this.gh) return;
    const now = Date.now();
    if (this.armed && now - this.armed.at > ARM_MS) { this.armed = null; cx.notify(); }
    const watching = now < this.watchUntil;
    if (this.banner && !watching) { this.banner = ""; cx.notify(); }
    if (this.tab !== "runs") return;
    const d = this.detail;
    if (d) {
      const live = !d.run || !stateOf(d.run).done || watching;
      if (!d.loading && now - d.at >= (live ? TICK : IDLE_EVERY)) this.loadDetail(cx);
      return;
    }
    const live = watching || this.runs.some((r) => !stateOf(r).done);
    if (!this.runsLoading && now - this.runsAt >= (live ? LIVE_EVERY : IDLE_EVERY)) this.loadRuns(cx, true);
  }

  // ---- runs -----------------------------------------------------------------

  loadRuns(cx, silent = false) {
    const gh = this.gh;
    if (!gh) return;
    const branch = this.branch();
    const key = branch ?? "";
    const token = this.runsToken = {};
    this.runsLoading = true;
    if (!silent) this.runsError = null;
    // Another branch's runs are not shown while this one's load.
    if (key !== this.runsKey) { this.runs = []; this.runsLoaded = false; this.runsKey = key; }
    cx.spawn(async (cx) => {
      try {
        const runs = await gh.runs(branch);
        if (this.runsToken !== token) return;
        if (this.runsLoaded) {
          const live = new Set(this.runs.filter((r) => !stateOf(r).done).map((r) => r.id));
          for (const r of runs) if (live.has(r.id) && stateOf(r).done) this.announce(r);
        }
        this.runs = runs; this.runsLoaded = true; this.runsError = null;
      } catch (e) {
        if (this.runsToken !== token) return;
        if (!silent || !this.runsLoaded) this.runsError = message(e);
      }
      this.runsAt = Date.now();
      this.runsLoading = false;
      cx.notify();
    });
    cx.notify();
  }

  announce(run) {
    const st = stateOf(run);
    notify({
      title: `CI ${st.label}: ${run.name || "workflow"}`,
      body: [`#${run.run_number ?? "?"}`, run.head_branch, duration(run.run_started_at || run.created_at, run.updated_at)].filter(Boolean).join(" · "),
      level: st.kind === "success" ? "success" : st.kind === "failure" ? "error" : "info",
    });
  }

  setScope(scope, cx) {
    if (this.scope === scope) return;
    this.scope = scope;
    this.loadRuns(cx);
  }

  open(run, cx) {
    this.detail = { id: run.id, run, jobs: [], at: 0, loading: false, error: null, note: "", log: null };
    this.armed = null;
    this.loadDetail(cx);
  }

  loadDetail(cx) {
    const d = this.detail, gh = this.gh;
    if (!d || !gh || d.loading) return;
    d.loading = true;
    cx.spawn(async (cx) => {
      try {
        const [run, jobs] = await Promise.all([gh.run(d.id), gh.jobs(d.id)]);
        if (this.detail === d) {
          const wasLive = d.run && !stateOf(d.run).done;
          d.run = run; d.jobs = jobs; d.error = null;
          // The list holds the same run: it must not announce this end a second time.
          this.runs = this.runs.map((r) => (r.id === run.id ? run : r));
          if (wasLive && stateOf(run).done) this.announce(run);
          if (this.want.job) {
            const job = jobs.find((j) => j.id === this.want.job);
            this.want.job = null;
            if (job) this.loadLog(job, cx);
          }
        }
      } catch (e) {
        d.error = message(e);
      }
      d.loading = false;
      d.at = Date.now();
      cx.notify();
    });
    cx.notify();
  }

  act(label, fn, cx) {
    const d = this.detail;
    if (!d) return;
    this.armed = null;
    d.note = `${label}…`;
    cx.spawn(async (cx) => {
      try {
        await fn();
        d.note = "";
        d.at = 0;
        this.watchUntil = Date.now() + WATCH_MS;
      } catch (e) {
        d.note = `${label} failed: ${message(e)}`;
      }
      cx.notify();
    });
    cx.notify();
  }

  loadLog(job, cx) {
    const d = this.detail, gh = this.gh;
    if (!d || !gh) return;
    const log = d.log = { job: job.id, name: job.name, lines: [], loading: true, error: null, copied: false };
    cx.spawn(async (cx) => {
      try {
        log.lines = failedLines(await gh.failedLog(job.id));
        if (!log.lines.length) log.error = "GitHub has no failed-step log for this job.";
      } catch (e) {
        log.error = message(e);
      }
      log.loading = false;
      cx.notify();
    });
    cx.notify();
  }

  // ---- dispatch -------------------------------------------------------------

  // The workflows a person can start, from the checkout's own files: a dispatch on this
  // branch runs this branch's version of the file.
  loadFlows(cx) {
    const f = this.flow;
    if (f.loading || f.files || !this.root) return;
    f.loading = true; f.error = null;
    const on = this.where.on, dir = `${this.root}/.github/workflows`;
    cx.spawn(async (cx) => {
      try {
        const ls = await exec("ls", [dir], { on });
        if (ls.code !== 0) throw new Error("This repository has no .github/workflows folder.");
        const names = ls.stdout.split("\n").filter((name) => /\.ya?ml$/.test(name));
        const infos = await Promise.all(names.map(async (name) => workflowInfo((await readTextFile(`${dir}/${name}`, { on })) ?? "", name)));
        f.files = infos.filter((info) => info.dispatch).sort((a, b) => a.name.localeCompare(b.name));
        const wanted = f.files.find((info) => info.file === this.want.workflow);
        this.want.workflow = null;
        if (wanted) this.pick(wanted, cx);
      } catch (e) {
        f.error = message(e);
      }
      f.loading = false;
      cx.notify();
    });
    cx.notify();
  }

  pick(info, cx) {
    const f = this.flow;
    if (f.sending) return;
    Object.assign(f, { pick: info, inputs: [], values: {}, fields: {}, inputsError: null, inputsLoading: true, sendError: null });
    this.armed = null;
    const on = this.where.on;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("ruby", ["-e", INPUTS, `${this.root}/.github/workflows/${info.file}`], { on });
        if (f.pick !== info) return;
        if (r.code !== 0) throw new Error(errorText(r.stderr, r.stdout) || "Could not read the workflow's inputs.");
        f.inputs = normalizeInputs(JSON.parse(r.stdout));
        for (const i of f.inputs) {
          f.values[i.name] = i.value;
          if (i.type === "boolean" || i.type === "choice") continue;
          const state = InputState.new({ value: i.value, placeholder: i.type });
          state.on("change", (_e, cx) => { f.values[i.name] = state.value(); this.armed = null; cx.notify(); });
          f.fields[i.name] = state;
        }
      } catch (e) {
        if (f.pick === info) f.inputsError = message(e);
      }
      if (f.pick === info) f.inputsLoading = false;
      cx.notify();
    });
    cx.notify();
  }

  send(cx) {
    const f = this.flow, gh = this.gh, info = f.pick, ref = f.ref.value().trim();
    if (!gh || !info || !ref || f.sending) return;
    f.sending = true; f.sendError = null;
    this.armed = null;
    cx.spawn(async (cx) => {
      try {
        await gh.dispatch(info.file, ref, filled(f.inputs, f.values));
        this.banner = `Started ${info.name} on ${ref}. Its run shows here in a few seconds.`;
        this.watchUntil = Date.now() + WATCH_MS;
        this.scope = ref === this.where.branch ? "branch" : "all";
        this.status = "all";
        this.detail = null;
        this.tab = "runs";
        this.loadRuns(cx);
      } catch (e) {
        f.sendError = message(e);
      }
      f.sending = false;
      cx.notify();
    });
    cx.notify();
  }

  // ---- pieces ---------------------------------------------------------------

  mark(st, t, size = 13) {
    if (st.kind === "running") return svg("mods/workspace-chrome/spinner.svg").size(size).flex_none().text_color(t.working).spin(900);
    return div().w(size).flex_none().text_center().text_size(size - 1).font_bold().text_color(kindColor(st.kind, t)).child(GLYPH[st.kind] ?? "–");
  }

  pill(t, label, color, code = false) {
    return div().h(20).px(7).flex_none().flex().items_center().rounded(6).text_size(11).max_w(260).truncate()
      .bg(color ? tint(color, "24") : t.raised).text_color(color ?? t.muted)
      .when(code, (e) => e.font_family(mono())).child(label);
  }

  button(t, id, label, onClick, { primary = false, danger = false, disabled = false } = {}) {
    return div().id(id).h(28).px(11).flex_none().flex().items_center().rounded(7).text_size(12)
      .bg(primary && !disabled ? t.accent : t.raised)
      .text_color(disabled ? t.dim : primary ? t.accent_foreground : danger ? t.ansi1 : t.foreground)
      .when(!disabled, (e) => e.cursor_pointer().on_click(onClick))
      .when(!disabled && !primary, (e) => e.hover((s) => s.bg(t.hover)))
      .child(label);
  }

  // A button that acts on its second click.
  confirm(t, key, label, armedLabel, onConfirm, options = {}) {
    const armed = this.armed?.key === key;
    return this.button(t, `ci-${key}`, armed ? armedLabel : label, (_e, cx) => {
      if (armed) { onConfirm(cx); return; }
      this.armed = { key, at: Date.now() };
      cx.notify();
    }, { ...options, primary: armed || options.primary, danger: !armed && options.danger });
  }

  chip(t, id, label, on, onClick) {
    return div().id(id).h(26).px(10).flex_none().flex().items_center().rounded(7).text_size(12).cursor_pointer()
      .when(on, (e) => e.bg(t.selected).text_color(t.foreground))
      .when(!on, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover)))
      .on_click(onClick).child(label);
  }

  field(t, state, id) {
    return h_flex().id(id).h(32).px(10).items_center().rounded(7).border_1().border_color(t.input).bg(t.background).cursor_text()
      .child(Input.new(state).h_full().flex_1().min_w(0).text_size(12.5).text_color(t.foreground));
  }

  note(t, title, detail, action) {
    return v_flex().flex_1().min_h(0).items_center().justify_center().gap(8).p(24)
      .child(div().text_color(t.foreground).child(title))
      .when(Boolean(detail), (e) => e.child(div().max_w(520).text_size(12).text_color(t.dim).child(detail)))
      .when(Boolean(action), (e) => e.child(action));
  }

  busy(t, title) {
    return v_flex().flex_1().min_h(0).items_center().justify_center().gap(10)
      .child(svg("mods/workspace-chrome/spinner.svg").size(20).text_color(t.accent).spin(900))
      .child(div().text_size(12).text_color(t.dim).child(title));
  }

  header(t) {
    const loading = this.tab === "runs" ? (this.detail ? this.detail.loading : this.runsLoading) : this.flow.loading;
    const tabButton = (id, label) => this.chip(t, `ci-tab-${id}`, label, this.tab === id, (_e, cx) => {
      this.tab = id;
      this.armed = null;
      if (id === "dispatch") this.loadFlows(cx);
      cx.notify();
    });
    return h_flex().h(46).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
      .child(svg(`mods/${MOD}/ci.svg`).size(15).flex_none().text_color(t.muted))
      .child(div().min_w(0).truncate().font_medium().text_color(t.foreground).child(this.repo?.slug ?? "CI"))
      .when(Boolean(this.where.branch), (e) => e.child(this.pill(t, this.where.branch, null, true)))
      .child(div().flex_1())
      .child(tabButton("runs", "Runs"))
      .child(tabButton("dispatch", "Dispatch"))
      .child(div().id("ci-refresh").size(28).flex_none().flex().items_center().justify_center().rounded(7).text_color(t.muted)
        .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Refresh")
        .on_click((_e, cx) => {
          if (!this.gh) { this.resolve(cx); return; }
          if (this.tab === "dispatch") { this.flow.files = null; this.loadFlows(cx); }
          else if (this.detail) this.loadDetail(cx);
          else this.loadRuns(cx);
        })
        .child(loading ? svg("mods/workspace-chrome/spinner.svg").size(13).spin(900) : svg(`mods/${MOD}/refresh.svg`).size(13)));
  }

  // ---- runs view ------------------------------------------------------------

  runRow(r, t) {
    const st = stateOf(r);
    const meta = [r.name, `#${r.run_number}`, r.event, this.branch() ? null : r.head_branch, r.actor?.login,
      duration(r.run_started_at || r.created_at, st.done ? r.updated_at : Date.now())].filter(Boolean).join(" · ");
    return h_flex().id(`ci-run-${r.id}`).flex_none().mx(8).px(8).py(7).gap(10).items_center().rounded(7).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.open(r, cx))
      .child(this.mark(st, t))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().truncate().text_color(t.foreground).child(r.display_title || r.name || "Workflow run"))
        .child(div().truncate().text_size(11.5).text_color(t.dim).child(meta)))
      .child(v_flex().flex_none().items_end().gap(1)
        .child(div().text_size(11.5).text_color(kindColor(st.kind, t)).child(st.label))
        .child(div().text_size(11).text_color(t.dim).child(relTime(r.created_at))));
  }

  runsView(t) {
    const branch = this.where.branch;
    const q = this.filter.value().trim().toLowerCase();
    const typed = this.runs.filter((r) => !q || [r.display_title, r.name, r.head_branch, r.actor?.login, r.event, `#${r.run_number}`]
      .some((text) => String(text ?? "").toLowerCase().includes(q)));
    const status = STATUS.find((s) => s.id === this.status) ?? STATUS[0];
    const rows = typed.filter((r) => status.has(stateOf(r).kind));
    const bar = h_flex().flex_none().px(14).py(10).gap(6).items_center().flex_wrap()
      .when(Boolean(branch), (e) => e
        .child(this.chip(t, "ci-scope-branch", branch, this.scope === "branch", (_e, cx) => this.setScope("branch", cx)).max_w(240).truncate())
        .child(this.chip(t, "ci-scope-all", "All branches", this.scope === "all", (_e, cx) => this.setScope("all", cx)))
        .child(div().w(1).h(16).mx(4).bg(t.border)))
      .children(STATUS.map((s) => this.chip(t, `ci-status-${s.id}`, `${s.label} ${typed.filter((r) => s.has(stateOf(r).kind)).length}`,
        this.status === s.id, (_e, cx) => { this.status = s.id; cx.notify(); })))
      .child(div().flex_1().min_w(160).child(this.field(t, this.filter, "ci-filter")));
    const body = this.runsError && !this.runsLoaded ? this.note(t, "Could not load the runs.", this.runsError)
      : !this.runsLoaded ? this.busy(t, "Loading runs…")
      : !this.runs.length ? this.note(t, this.branch() ? `No runs for ${this.branch()}.` : "This repository has no runs.",
        this.branch() ? "GitHub has no Actions run for this branch. A branch that is not pushed has none." : "",
        this.branch() ? this.button(t, "ci-show-all", "Show all branches", (_e, cx) => this.setScope("all", cx)) : null)
      : !rows.length ? this.note(t, "No run matches.", "")
      : v_flex().id("ci-runs").flex_1().min_h(0).pb(8).overflow_y_scrollbar().children(rows.map((r) => this.runRow(r, t)));
    return v_flex().flex_1().min_h(0)
      .when(Boolean(this.banner), (e) => e.child(div().flex_none().mx(14).mt(10).px(10).py(7).rounded(7).text_size(12)
        .bg(tint(t.ansi2, "24")).text_color(t.ansi2).child(this.banner)))
      .child(bar)
      .when(Boolean(this.runsError) && this.runsLoaded, (e) => e.child(div().flex_none().px(14).pb(6).text_size(11.5).text_color(t.blocked).child(this.runsError)))
      .child(body);
  }

  jobBlock(job, t) {
    const st = stateOf(job);
    const steps = (job.steps ?? []).filter((s) => ["failure", "running"].includes(stateOf(s).kind));
    return v_flex().flex_none().mx(8).px(8).py(6).gap(4)
      .child(h_flex().gap(10).items_center()
        .child(this.mark(st, t))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(job.name))
        .when(st.kind === "failure", (e) => e.child(this.button(t, `ci-log-${job.id}`, "Failed log", (_e, cx) => this.loadLog(job, cx))))
        .child(div().flex_none().text_size(11.5).text_color(t.dim).child(duration(job.started_at, st.done ? job.completed_at : Date.now()))))
      .children(steps.map((s) => {
        const state = stateOf(s);
        return h_flex().pl(23).gap(8).items_center().text_size(12)
          .child(this.mark(state, t, 11))
          .child(div().flex_1().min_w(0).truncate().text_color(state.kind === "failure" ? t.ansi1 : t.muted).child(s.name));
      }));
  }

  logView(t) {
    const d = this.detail, log = d.log;
    let step = null;
    const lines = log.lines.flatMap((line, i) => {
      const out = [];
      if (line.step !== step) {
        step = line.step;
        if (step) out.push(div().pt(i ? 8 : 0).font_semibold().text_color(t.muted).child(step));
      }
      out.push(div().text_color(/error|failed|✕|✗/i.test(line.text) ? t.ansi1 : t.foreground).child(line.text || " "));
      return out;
    });
    // The failure is at the end of the log: it opens there.
    if (lines.length && !log.placed) { log.placed = true; this.logScroll.scroll_to_item(lines.length - 1); }
    return v_flex().flex_1().min_h(0)
      .child(h_flex().flex_none().px(14).py(10).gap(8).items_center()
        .child(this.button(t, "ci-log-back", "‹ Jobs", (_e, cx) => { d.log = null; cx.notify(); }))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(`Failed log · ${log.name}`))
        .when(log.lines.length > 0, (e) => e.child(this.button(t, "ci-log-copy", log.copied ? "Copied" : "Copy", (_e, cx) => {
          cx.write_to_clipboard(log.lines.map((line) => line.text).join("\n"));
          log.copied = true;
          cx.notify();
        }))))
      .child(log.loading ? this.busy(t, "Loading the failed log…")
        : log.error ? this.note(t, "No log to show.", log.error)
        : v_flex().id("ci-log").flex_1().min_h(0).mx(14).mb(14).p(12).rounded(8).bg(t.raised).overflow_y_scrollbar().track_scroll(this.logScroll)
          .font_family(mono()).text_size(11.5).children(lines));
  }

  detailView(t) {
    const d = this.detail, r = d.run;
    if (!r) return d.error ? this.note(t, "Could not load the run.", d.error) : this.busy(t, "Loading the run…");
    if (d.log) return this.logView(t);
    const st = stateOf(r);
    const meta = [r.name, `#${r.run_number}${r.run_attempt > 1 ? ` (attempt ${r.run_attempt})` : ""}`, r.event, r.actor?.login,
      relTime(r.created_at), duration(r.run_started_at || r.created_at, st.done ? r.updated_at : Date.now())].filter(Boolean).join(" · ");
    const failed = d.jobs.some((j) => stateOf(j).kind === "failure") || st.kind === "failure";
    return v_flex().flex_1().min_h(0)
      .child(v_flex().flex_none().px(14).py(10).gap(8)
        .child(h_flex().gap(8).items_center()
          .child(this.button(t, "ci-back", "‹ Runs", (_e, cx) => { this.detail = null; this.armed = null; this.runsAt = 0; cx.notify(); }))
          .child(this.pill(t, st.label, kindColor(st.kind, t)))
          .when(Boolean(r.head_branch), (e) => e.child(this.pill(t, r.head_branch, null, true)))
          .when(Boolean(r.head_sha), (e) => e.child(this.pill(t, r.head_sha.slice(0, 7), null, true))))
        .child(div().text_size(14).font_semibold().text_color(t.foreground).child(r.display_title || r.name || "Workflow run"))
        .child(div().text_size(11.5).text_color(t.dim).child(meta))
        .child(h_flex().gap(6).items_center().flex_wrap()
          .when(Boolean(r.html_url), (e) => e.child(this.button(t, "ci-web", "Open on GitHub", (_e, cx) => cx.open_url(r.html_url))))
          .when(st.done && failed, (e) => e.child(this.confirm(t, "rerun-failed", "Rerun failed jobs", "Click again to rerun",
            (cx) => this.act("Rerun", () => this.gh.rerun(d.id, true), cx))))
          .when(st.done, (e) => e.child(this.confirm(t, "rerun-all", "Rerun all jobs", "Click again to rerun",
            (cx) => this.act("Rerun", () => this.gh.rerun(d.id, false), cx))))
          .when(!st.done, (e) => e.child(this.confirm(t, "cancel", "Cancel run", "Click again to cancel",
            (cx) => this.act("Cancel", () => this.gh.cancel(d.id), cx), { danger: true })))
          .when(Boolean(d.note), (e) => e.child(div().text_size(12).text_color(/failed/.test(d.note) ? t.blocked : t.muted).child(d.note))))
        .when(Boolean(d.error), (e) => e.child(div().text_size(11.5).text_color(t.blocked).child(d.error))))
      .child(div().flex_none().mx(14).h(1).bg(t.border))
      .child(!d.jobs.length ? (d.loading ? this.busy(t, "Loading jobs…") : this.note(t, "No jobs yet.", ""))
        : v_flex().id("ci-jobs").flex_1().min_h(0).py(6).overflow_y_scrollbar().children(d.jobs.map((j) => this.jobBlock(j, t))));
  }

  // ---- dispatch view --------------------------------------------------------

  control(i, t) {
    const f = this.flow;
    const set = (value, cx) => { f.values[i.name] = value; this.armed = null; cx.notify(); };
    if (i.type === "boolean" || i.type === "choice") {
      const options = i.type === "boolean" ? ["true", "false"] : i.options;
      return h_flex().gap(6).flex_wrap().children(options.map((option, n) => {
        const on = f.values[i.name] === option;
        return div().id(`ci-in-${i.name}-${n}`).h(28).px(11).flex_none().flex().items_center().rounded(7).text_size(12).cursor_pointer()
          .border_1().border_color(on ? t.accent : t.border).bg(on ? tint(t.accent, "24") : t.background)
          .text_color(on ? t.foreground : t.muted).hover((s) => s.bg(on ? tint(t.accent, "24") : t.hover))
          .on_click((_e, cx) => set(option, cx)).child(option);
      }));
    }
    return this.field(t, f.fields[i.name], `ci-in-${i.name}`);
  }

  formView(t) {
    const f = this.flow, info = f.pick;
    if (!info) return this.note(t, "Choose a workflow.", "The list shows the workflows of this checkout that have a workflow_dispatch trigger.");
    const ref = f.ref.value().trim();
    const lacking = missing(f.inputs, f.values);
    const blocked = f.inputsLoading || Boolean(f.inputsError) || !ref || lacking.length > 0 || f.sending;
    const label = (text, hint) => v_flex().gap(2)
      .child(div().text_size(12).font_medium().text_color(t.foreground).child(text))
      .when(Boolean(hint), (e) => e.child(div().text_size(11.5).text_color(t.dim).child(hint)));
    return v_flex().id("ci-form").flex_1().min_w(0).min_h(0).p(16).gap(14).overflow_y_scrollbar()
      .child(v_flex().flex_none().gap(2)
        .child(div().text_size(14).font_semibold().text_color(t.foreground).child(info.name))
        .child(div().text_size(11.5).font_family(mono()).text_color(t.dim).child(`.github/workflows/${info.file}`)))
      .child(v_flex().flex_none().gap(5).max_w(520)
        .child(label("Ref *", "The branch or tag the workflow runs on."))
        .child(this.field(t, f.ref, "ci-ref")))
      .when(f.inputsLoading, (e) => e.child(div().flex_none().text_size(12).text_color(t.dim).child("Reading inputs…")))
      .when(Boolean(f.inputsError), (e) => e.child(div().flex_none().text_size(12).text_color(t.blocked).child(`Could not read the inputs: ${f.inputsError}`)))
      .children(f.inputs.map((i) => v_flex().flex_none().gap(5).max_w(520)
        .child(label(`${i.name}${i.required ? " *" : ""}`, i.description))
        .child(this.control(i, t))))
      .child(h_flex().flex_none().gap(10).items_center()
        .child(this.confirm(t, "dispatch", f.sending ? "Starting…" : "Run workflow", `Click again: run on ${ref}`,
          (cx) => this.send(cx), { primary: true, disabled: blocked }))
        .when(lacking.length > 0, (e) => e.child(div().text_size(12).text_color(t.dim).child(`Required: ${lacking.join(", ")}`)))
        .when(!ref, (e) => e.child(div().text_size(12).text_color(t.dim).child("Give a ref."))))
      .when(Boolean(f.sendError), (e) => e.child(div().flex_none().max_w(520).text_size(12).text_color(t.blocked).child(`GitHub refused the run: ${f.sendError}`)));
  }

  dispatchView(t) {
    const f = this.flow;
    if (f.error) return this.note(t, "Could not list the workflows.", f.error);
    if (!f.files) return this.busy(t, "Reading workflows…");
    if (!f.files.length) return this.note(t, "No workflow can be started by hand.", "No file in .github/workflows has a workflow_dispatch trigger.");
    const q = this.flowFilter.value().trim().toLowerCase();
    const files = f.files.filter((info) => !q || `${info.name} ${info.file}`.toLowerCase().includes(q));
    return h_flex().flex_1().min_h(0)
      .child(v_flex().w(280).flex_none().h_full().border_r(1).border_color(t.border)
        .child(div().flex_none().p(10).child(this.field(t, this.flowFilter, "ci-flow-filter")))
        .child(v_flex().id("ci-flows").flex_1().min_h(0).px(8).pb(8).overflow_y_scrollbar().children(files.map((info) => {
          const on = f.pick?.file === info.file;
          return v_flex().id(`ci-flow-${info.file}`).flex_none().px(8).py(6).gap(1).rounded(7).cursor_pointer()
            .when(on, (e) => e.bg(t.selected)).when(!on, (e) => e.hover((s) => s.bg(t.hover)))
            .on_click((_e, cx) => this.pick(info, cx))
            .child(div().truncate().text_color(on ? t.foreground : t.muted).child(info.name))
            .child(div().truncate().text_size(11).text_color(t.dim).child(info.file));
        }))))
      .child(this.formView(t));
  }

  render() {
    const t = theme();
    const body = this.repoError ? this.note(t, "No GitHub repository here.", this.repoError)
      : !this.gh ? this.busy(t, "Finding the repository…")
      : this.tab === "dispatch" ? this.dispatchView(t)
      : this.detail ? this.detailView(t)
      : this.runsView(t);
    return v_flex().size_full().min_h(0).bg(t.background).text_size(13).child(this.header(t)).child(body);
  }
}
