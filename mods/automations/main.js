// Automations: scheduled Claude Code prompts, as a side panel.
//
// auto.py owns the files and the launchd jobs. This panel calls it for every
// read and write, and watches its folder only to know when to ask again.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { exec, home, appHome, theme, terminals, run, notify, pickFolder, watchFolder, checking } from "herdr";

const PYTHON = "/usr/bin/python3";
const PRESETS = [
  ["0 * * * *", "Hourly"],
  ["0 9 * * *", "Every morning"],
  ["0 9 * * 1-5", "Weekdays 9:00"],
  ["0 9 * * 1", "Mondays 9:00"],
  ["0 17 * * 5", "Fridays 17:00"],
];
const WORKSPACES = [["worktree", "New worktree"], ["root", "Repo root"]];
const PERMISSIONS = [["ask", "Ask"], ["accept-edits", "Accept edits"], ["bypass", "Bypass"]];
const MODELS = [["", "Default"], ["opus", "Opus"], ["sonnet", "Sonnet"], ["haiku", "Haiku"]];
const FINISHED = new Set(["done", "failed", "cancelled"]);
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const label = (pairs, value) => pairs.find(([v]) => v === value)?.[1] ?? value;
const tilde = (p) => (p && p.startsWith(home()) ? "~" + p.slice(home().length) : p ?? "");
const untilde = (p) => (p.startsWith("~/") ? home() + p.slice(1) : p);

function ago(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return "now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

function until(iso) {
  if (!iso) return "no next time";
  const s = (Date.parse(iso) - Date.now()) / 1000;
  if (s < 3600) return `in ${Math.max(1, Math.round(s / 60))}m`;
  const d = new Date(iso), hm = d.toTimeString().slice(0, 5);
  if (s < 86400 && d.getDate() === new Date().getDate()) return `today ${hm}`;
  if (s < 6 * 86400) return `${DAYS[d.getDay()]} ${hm}`;
  return `${d.getDate()}/${d.getMonth() + 1} ${hm}`;
}

function duration(sec) {
  if (!sec) return "";
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  return `${Math.floor(sec / 3600)}h${String(Math.round((sec % 3600) / 60)).padStart(2, "0")}`;
}

export default class Automations extends View {
  init(_props, cx) {
    this.state = null;
    this.view = { kind: "list" };
    this.error = null;
    this.known = null;
    this.script = `${appHome()}/mods/automations/auto.py`;
    cx.spawn(async (cx) => {
      await this.refresh(cx);
      if (checking() || !this.state) return;
      for (;;) {
        try { await watchFolder(this.state.dir); } catch { return; }
        await this.refresh(cx);
      }
    });
    // Next-run labels and "5m ago" go stale without a change in the folder.
    cx.timer.every(30000, (cx) => this.refresh(cx));
  }

  async cli(args) {
    const r = await exec(PYTHON, [this.script, ...args]);
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().split("\n").pop());
    return JSON.parse(r.stdout);
  }

  async refresh(cx) {
    try {
      this.state = await this.cli(["ls"]);
      this.error = null;
      this.announce();
    } catch (e) { this.error = String(e.message ?? e); }
    cx.notify();
  }

  // Toasts the runs that failed after this copy started. The first read only learns what is there.
  announce() {
    const failed = this.state.runs.filter((r) => r.status === "failed");
    if (this.known) for (const r of failed) {
      if (this.known.has(r.run_id)) continue;
      notify({
        title: `${r.automation} failed`, body: r.error ?? "", level: "error",
        ...(this.live(r.terminal) ? { action: { name: "pane.focus", args: { terminal: r.terminal } } } : {}),
      });
    }
    this.known = new Set(failed.map((r) => r.run_id));
  }

  live(address) { return address && terminals().find((t) => t.address === address && t.state === "live"); }
  running(name) { return this.state.runs.find((r) => r.automation === name && r.status === "running"); }

  act(cx, args, then) {
    cx.spawn(async (cx) => {
      try { await this.cli(args); this.note = null; then?.(); } catch (e) { this.note = String(e.message ?? e); }
      await this.refresh(cx);
    });
  }

  open(r, cx) {
    if (!r.seen && FINISHED.has(r.status)) this.act(cx, ["seen", r.run_id]);
    if (this.live(r.terminal)) run("pane.focus", { terminal: r.terminal });
    else { this.view = { kind: "detail", name: r.automation }; cx.notify(); }
  }

  // ---- form ----

  edit(original, cx) {
    const a = this.state.automations.find((x) => x.name === original)
      ?? { name: "", cron: "0 9 * * 1-5", repo: "", workspace: "worktree", base: "", model: "", permissions: "ask", prompt: "", timeout_minutes: 60 };
    const field = (value, placeholder) => {
      const s = InputState.new({ placeholder, value: String(value ?? "") });
      s.on("change", (_e, cx) => this.preview(cx));
      return s;
    };
    const f = this.form = {
      original, workspace: a.workspace, permissions: a.permissions ?? "ask",
      name: field(a.name, "issue-triage"), cron: field(a.cron, "0 9 * * 1-5"), repo: field(tilde(a.repo), "~/code/myapp"),
      base: field(a.base, "HEAD of the repo"), model: field(a.model, "the default of claude"),
      timeout: field(a.timeout_minutes ?? 60, "60"),
      prompt: TextareaState.new({ placeholder: "What must Claude do each time?", value: a.prompt ?? "" }),
      result: null, seq: 0,
    };
    f.prompt.set_auto_grow(4, 14);
    f.prompt.on("change", (_e, cx) => this.preview(cx));
    this.view = { kind: "form" };
    this.preview(cx);
  }

  entry() {
    const f = this.form;
    return {
      name: f.name.value().trim(), cron: f.cron.value().trim(), repo: untilde(f.repo.value().trim()),
      workspace: f.workspace, base: f.base.value().trim(), model: f.model.value().trim(),
      permissions: f.permissions, prompt: f.prompt.value(), timeout_minutes: f.timeout.value().trim(),
    };
  }

  put(dryRun) {
    const f = this.form;
    return this.cli(["put", ...(f.original ? ["--original", f.original] : []), ...(dryRun ? ["--dry-run"] : []), "--entry", JSON.stringify(this.entry())]);
  }

  // Every change asks auto.py to check the entry. The last answer wins.
  preview(cx) {
    const f = this.form, seq = ++f.seq;
    cx.spawn(async (cx) => {
      let result;
      try { result = await this.put(true); } catch (e) { result = { problem: String(e.message ?? e) }; }
      if (this.form === f && seq === f.seq) { f.result = result; cx.notify(); }
    });
  }

  save(cx) {
    const f = this.form;
    cx.spawn(async (cx) => {
      try {
        const res = await this.put(false);
        if (res.problem) f.result = res;
        else { this.view = { kind: "detail", name: this.entry().name }; this.form = null; }
      } catch (e) { f.result = { problem: String(e.message ?? e) }; }
      await this.refresh(cx);
    });
  }

  // ---- render ----

  render(cx) {
    const t = theme();
    const body = !this.state ? div().p(14).text_color(t.dim).child(this.error ? "" : "Loading…")
      : this.view.kind === "form" && this.form ? this.renderForm(t)
      : this.view.kind === "detail" ? this.renderDetail(t) : this.renderList(t);
    const message = this.error || this.note;
    return v_flex().id("automations").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background)
      .border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .child(this.header(t))
      .when(Boolean(message), (el) => el.child(div().px(14).py(6).text_size(12).text_color(t.ansi1).child(message)))
      .child(div().id("automations-body").flex_1().min_h(0).overflow_y_scrollbar().child(body));
  }

  button(id, text, t, onClick, opts = {}) {
    return h_flex().id(id).h(opts.h ?? 26).px(opts.px ?? 9).flex_none().items_center().justify_center().rounded(7).text_size(12)
      .bg(opts.solid ? t.solid : t.raised).text_color(opts.solid ? t.solid_foreground : opts.danger ? t.ansi1 : t.foreground)
      .border_1().border_color(opts.solid ? t.solid : t.border).cursor_pointer().hover((s) => s.opacity(0.85))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => onClick(cx)).child(text);
  }

  pills(id, options, value, t, pick) {
    return h_flex().flex_wrap().gap(5).children(options.map(([v, text]) =>
      h_flex().id(`${id}-${v || "none"}`).h(24).px(8).items_center().rounded(6).text_size(12).cursor_pointer()
        .bg(v === value ? t.selected : t.raised).text_color(v === value ? t.foreground : t.muted)
        .border_1().border_color(v === value ? t.accent : t.border).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => pick(v, cx)).child(text)));
  }

  toggle(id, on, t, flip) {
    return h_flex().id(id).w(30).h(17).flex_none().rounded(9).p(2).cursor_pointer().bg(on ? t.accent : t.input)
      .when(on, (el) => el.justify_end()).on_click((_e, cx) => flip(cx))
      .child(div().size(13).rounded(7).bg(t.background));
  }

  header(t) {
    const paused = Boolean(this.state?.paused), back = this.view.kind !== "list";
    return h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
      .when(back, (el) => el.child(this.button("back", "‹", t, (cx) => { this.view = { kind: "list" }; this.form = null; cx.notify(); }, { px: 7 })))
      .child(div().font_semibold().child("Automations"))
      .child(div().flex_1())
      .when(Boolean(this.state), (el) => el
        .child(div().text_size(11).text_color(paused ? t.blocked : t.dim).child(paused ? "All paused" : "Active"))
        .child(this.toggle("pause-all", !paused, t, (cx) => this.act(cx, [paused ? "resume" : "pause", "--all"]))))
      .when(!back && Boolean(this.state), (el) => el.child(this.button("new", "+", t, (cx) => this.edit(null, cx), { px: 8 })));
  }

  statusColor(status, t) {
    return status === "done" ? t.ansi2 : status === "failed" ? t.ansi1 : status === "running" ? t.working : t.dim;
  }

  dot(a, t) {
    const active = this.running(a.name), term = active && this.live(active.terminal);
    const color = active ? (term?.status === "blocked" ? t.blocked : t.working)
      : a.disabled || this.state.paused ? t.dim : a.problem || a.last?.status === "failed" ? t.ansi1 : t.ansi2;
    return div().size(8).rounded(4).flex_none().bg(color);
  }

  renderList(t) {
    const s = this.state;
    const inbox = s.runs.filter((r) => FINISHED.has(r.status) && !r.seen).slice(0, 20);
    const section = (text, n) => h_flex().px(14).pt(12).pb(4).gap(6).items_center().text_size(11).font_semibold().text_color(t.dim)
      .child(text).when(n > 0, (el) => el.child(div().px(5).rounded(4).bg(t.raised).child(String(n))));
    const col = v_flex().pb(10);
    col.child(section("INBOX", inbox.length).when(inbox.length > 0, (el) => el.child(div().flex_1())
      .child(div().id("seen-all").font_normal().cursor_pointer().hover((st) => st.text_color(t.foreground))
        .on_click((_e, cx) => this.act(cx, ["seen", "--all"])).child("Mark all read"))));
    if (!inbox.length) col.child(div().px(14).py(4).text_size(12).text_color(t.dim).child("Nothing new."));
    for (const r of inbox) col.child(this.inboxRow(r, t));
    col.child(section("AUTOMATIONS", 0));
    if (!s.automations.length) col.child(div().px(14).py(4).text_size(12).text_color(t.dim).child("None yet. + creates one."));
    for (const a of s.automations) col.child(this.row(a, t));
    return col;
  }

  inboxRow(r, t) {
    const color = this.statusColor(r.status, t);
    return v_flex().id(`inbox-${r.run_id}`).mx(8).px(8).py(6).gap(2).rounded(7).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.open(r, cx))
      .child(h_flex().gap(6).items_center()
        .child(div().size(7).rounded(4).flex_none().bg(color))
        .child(div().flex_1().min_w(0).truncate().child(r.automation))
        .child(div().text_size(11).text_color(color).child(r.status))
        .child(div().text_size(11).text_color(t.dim).child(ago(r.at))))
      .child(div().pl(13).text_size(11).text_color(t.muted).truncate()
        .child(r.error || `${duration(r.seconds)}${this.live(r.terminal) ? " · open" : ""}`));
  }

  row(a, t) {
    const active = this.running(a.name);
    const sub = a.problem ? a.problem : active ? "running" : a.disabled ? "paused"
      : `${label(PRESETS, a.cron)} · ${this.state.paused ? "held" : until(a.next)}`;
    return v_flex().id(`auto-${a.name}`).mx(8).px(8).py(7).gap(2).rounded(7).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.view = { kind: "detail", name: a.name }; cx.notify(); })
      .child(h_flex().gap(7).items_center().child(this.dot(a, t)).child(div().flex_1().min_w(0).truncate().font_semibold().child(a.name))
        .child(this.button(`run-${a.name}`, "▶", t, (cx) => this.act(cx, ["run", a.name]), { px: 6, h: 22 })))
      .child(div().pl(15).text_size(11).text_color(a.problem ? t.ansi1 : t.muted).truncate().child(sub))
      .child(div().pl(15).text_size(11).text_color(t.dim).truncate()
        .child(`${a.model || "default model"} · ${label(PERMISSIONS, a.permissions).toLowerCase()} · ${a.workspace}`));
  }

  renderDetail(t) {
    const a = this.state.automations.find((x) => x.name === this.view.name);
    if (!a) return div().p(14).text_color(t.dim).child("This automation is gone.");
    const runs = this.state.runs.filter((r) => r.automation === a.name).slice(0, 30);
    const kv = (k, v) => h_flex().gap(8).text_size(12).child(div().w(84).flex_none().text_color(t.dim).child(k)).child(div().flex_1().min_w(0).truncate().child(v || "—"));
    const deleting = this.deleting === a.name;
    const preset = label(PRESETS, a.cron);
    return v_flex().p(14).gap(10)
      .child(h_flex().gap(8).items_center().child(this.dot(a, t)).child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().child(a.name)))
      .when(Boolean(a.problem), (el) => el.child(div().text_size(12).text_color(t.ansi1).child(a.problem)))
      .child(h_flex().gap(6).flex_wrap()
        .child(this.button("d-run", "Run now", t, (cx) => this.act(cx, ["run", a.name]), { solid: true }))
        .child(this.button("d-pause", a.disabled ? "Resume" : "Pause", t, (cx) => this.act(cx, [a.disabled ? "resume" : "pause", a.name])))
        .child(this.button("d-edit", "Edit", t, (cx) => this.edit(a.name, cx)))
        .child(this.button("d-rm", deleting ? "Confirm delete" : "Delete", t, (cx) => {
          if (!deleting) { this.deleting = a.name; cx.notify(); return; }
          this.deleting = null;
          this.act(cx, ["rm", a.name], () => { this.view = { kind: "list" }; });
        }, { danger: true })))
      .child(v_flex().gap(4)
        .child(kv("Schedule", preset === a.cron ? a.cron : `${preset} (${a.cron})`))
        .child(kv("Next", a.disabled ? "paused" : this.state.paused ? "held: all paused" : until(a.next)))
        .child(kv("Repo", tilde(a.repo)))
        .child(kv("Runs in", a.workspace === "worktree" ? `New worktree from ${a.base || "HEAD"}` : "Repo root"))
        .child(kv("Model", a.model || "default"))
        .child(kv("Permissions", label(PERMISSIONS, a.permissions)))
        .child(kv("Timeout", `${a.timeout_minutes} min`)))
      .child(div().p(8).rounded(7).bg(t.raised).text_size(12).text_color(t.muted).child(a.prompt))
      .child(div().pt(4).text_size(11).font_semibold().text_color(t.dim).child("HISTORY"))
      .children(runs.length ? runs.map((r) => h_flex().id(`h-${r.run_id}`).gap(8).px(6).py(4).rounded(6).items_center().cursor_pointer()
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.open(r, cx))
        .child(div().w(66).flex_none().text_size(11).text_color(this.statusColor(r.status, t)).child(r.status))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(r.error || r.branch || duration(r.seconds)))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(ago(r.at))))
        : [div().text_size(12).text_color(t.dim).child("No runs yet.")]);
  }

  renderForm(t) {
    const f = this.form, res = f.result;
    const caption = (s) => div().pt(6).text_size(11).font_semibold().text_color(t.dim).child(s);
    const input = (id, state) => div().id(id).h(30).px(9).flex().items_center().rounded(7).border_1().border_color(t.input).bg(t.surface)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(state).h_full().w_full().text_size(12));
    const cron = f.cron.value().trim(), model = f.model.value().trim();
    const preset = PRESETS.some(([c]) => c === cron) ? cron : "custom";
    const set = (key) => (v, cx) => { f[key] = v; this.preview(cx); cx.notify(); };
    return v_flex().p(14).gap(4)
      .child(div().text_size(15).font_semibold().child(f.original ? `Edit ${f.original}` : "New automation"))
      .child(caption("NAME")).child(input("f-name", f.name))
      .child(caption("SCHEDULE"))
      .child(this.pills("f-preset", [...PRESETS, ["custom", "Custom"]], preset, t, (v, cx) => { if (v !== "custom") f.cron.set_value(v); this.preview(cx); cx.notify(); }))
      .child(input("f-cron", f.cron))
      .child(caption("REPO")).child(h_flex().gap(6).child(div().flex_1().child(input("f-repo", f.repo)))
        .child(this.button("f-pick", "Choose…", t, (cx) => cx.spawn(async (cx) => {
          const dir = await pickFolder({ prompt: "Repository for this automation" });
          if (dir) { f.repo.set_value(tilde(dir)); this.preview(cx); }
          cx.notify();
        }), { h: 30 })))
      .child(caption("RUNS IN")).child(this.pills("f-ws", WORKSPACES, f.workspace, t, set("workspace")))
      .when(f.workspace === "worktree", (el) => el.child(caption("BASE (BRANCH OR COMMIT)")).child(input("f-base", f.base)))
      .child(caption("MODEL"))
      .child(this.pills("f-model-pill", MODELS, MODELS.some(([m]) => m === model) ? model : "custom", t, (v, cx) => { f.model.set_value(v); this.preview(cx); cx.notify(); }))
      .child(input("f-model", f.model))
      .child(caption("PERMISSIONS")).child(this.pills("f-perm", PERMISSIONS, f.permissions, t, set("permissions")))
      .when(f.permissions === "ask", (el) => el.child(div().text_size(11).text_color(t.dim).child("Claude stops and waits for you at each permission question.")))
      .child(caption("PROMPT")).child(div().id("f-prompt").p(8).rounded(7).border_1().border_color(t.input)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Textarea.new(f.prompt).w_full().text_size(12)))
      .child(caption("TIMEOUT (MINUTES)")).child(input("f-timeout", f.timeout))
      .child(div().pt(8).text_size(12)
        .when(Boolean(res?.problem), (el) => el.text_color(t.ansi1).child(res.problem))
        .when(Boolean(res?.next), (el) => el.text_color(t.muted).child(`Next: ${res.next.map(until).join(", ")}`)))
      .child(h_flex().pt(8).gap(8).justify_end()
        .child(this.button("f-cancel", "Cancel", t, (cx) => { this.view = f.original ? { kind: "detail", name: f.original } : { kind: "list" }; this.form = null; cx.notify(); }))
        .child(this.button("f-save", "Save", t, (cx) => this.save(cx), { solid: true })));
  }
}
