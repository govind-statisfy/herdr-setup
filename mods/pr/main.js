// Pull requests of the repository the space is in: the open queue (or the last closed ones)
// with GitHub's labels and review state, and one pull request's conversation, checks and diff.
//
// The space comes from props `{ space }`, else the space in front when the tab opens. Its
// repository and branch are those of its first terminal, and follow it (a checkout, a cd).
// Props `{ number }` open the tab at that pull request, and `{ number, view: "checks" | "changes" }` at that view.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Popover, TextView } from "gpui-base";
import { spaces, panes, focused, readTextFile, appHome, theme, settings, props, window, checking, run } from "herdr";
import { repoOf, Github } from "./gh.js";
import { GROUPS, OPEN_LIMIT, CLOSED_LIMIT, REVIEW_STATE, matches, tally, reviewLabel, labelInk, relTime, parsePatch, labelChange, excerpt } from "./model.js";

const MOD = "pr";
const TICK = 5000;
// One list load is a query of several seconds over every open pull request, and each copy
// spends the same GitHub rate limit: nothing is asked while this tab is not the one shown.
const LIST_EVERY = 60_000;
const DETAIL_EVERY = 30_000;
// A first click on a button that writes arms it for this long; the second one acts.
const ARM_MS = 10_000;
// Under this width the reviewers, labels and actions go below the conversation.
const WIDE = 860;
const VIEWS = ["conversation", "checks", "changes"];

const message = (e) => String(e?.message ?? e);
const mono = () => settings()?.font_family ?? "JetBrains Mono";
const tint = (color, alpha) => (/^#[0-9a-f]{6}$/i.test(color ?? "") ? color + alpha : color);
const stateColor = (state, t) => ({ open: t.ansi2, draft: t.dim, merged: t.ansi5, closed: t.ansi1 })[state] ?? t.dim;
const kindColor = (kind, t) => ({ success: t.ansi2, failure: t.ansi1, warning: t.ansi3, running: t.working, queued: t.muted })[kind] ?? t.dim;
const reviewColor = (pr, t) => (pr.state !== "open" ? stateColor(pr.state, t)
  : ({ APPROVED: t.ansi2, CHANGES_REQUESTED: t.ansi1, REVIEW_REQUIRED: t.ansi3 })[pr.review] ?? t.dim);
const GLYPH = { success: "✓", failure: "✕", warning: "!", queued: "○", neutral: "–" };

export default class PullRequests extends View {
  init(given, cx) {
    const p = (given && Object.keys(given).length ? given : props()) || {};
    this.spaceId = p.space ?? focused()?.space ?? spaces().find((s) => s.active)?.id ?? null;
    this.want = Number(p.number) || null;
    this.wantView = VIEWS.includes(p.view) ? p.view : "conversation";
    this.width = 0;
    this.closed = false;
    this.group = "all";
    this.author = null; this.label = null;
    this.fold = null; // "author" | "label": the filter whose choices are shown
    this.filter = InputState.new({ placeholder: "Filter pull requests" });
    this.filter.on("change", (_e, cx) => cx.notify());
    this.where = { cwd: null, on: null, branch: null };
    this.repo = null; this.gh = null; this.repoError = null;
    this.clearList();
    this.detail = null;
    this.armed = null; // { key, at }
    this.hasCi = false;
    if (checking()) return;
    cx.spawn(async (cx) => {
      this.hasCi = await readTextFile(`${appHome()}/mods/ci/mod.json`).then((text) => text != null, () => false);
      cx.notify();
    });
    this.sync(cx);
    cx.timer.every(TICK, (cx) => this.tick(cx));
  }

  clearList() {
    this.prs = []; this.me = null; this.labels = []; this.openCount = null; this.total = 0;
    this.listAt = 0; this.listLoading = false; this.listLoaded = false; this.listError = null;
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

  sync(cx) {
    const now = this.location();
    const moved = now.cwd !== this.where.cwd || now.on !== this.where.on;
    this.where = now;
    if (moved) this.resolve(cx);
  }

  resolve(cx) {
    const { cwd, on } = this.where;
    const token = this.resolving = {};
    this.gh = null; this.repo = null; this.repoError = null; this.detail = null;
    this.clearList();
    if (!cwd) { this.repoError = "This space has no folder to find a repository in."; cx.notify(); return; }
    cx.spawn(async (cx) => {
      try {
        const repo = await repoOf(cwd, on);
        if (this.resolving !== token) return;
        this.repo = repo;
        this.gh = new Github(repo, cwd, on);
        this.loadList(cx);
        if (this.want) { this.open({ number: this.want }, cx, this.wantView); this.want = null; }
      } catch (e) {
        if (this.resolving === token) this.repoError = message(e);
      }
      cx.notify();
    });
    cx.notify();
  }

  tick(cx) {
    if (!window()?.visible || !this.shown()) return;
    this.sync(cx);
    if (!this.gh) return;
    const now = Date.now();
    if (this.armed && now - this.armed.at > ARM_MS) { this.armed = null; cx.notify(); }
    const d = this.detail;
    if (d) { if (!d.loading && !d.busy && now - d.at >= DETAIL_EVERY) this.loadDetail(cx); return; }
    if (!this.listLoading && now - this.listAt >= LIST_EVERY) this.loadList(cx, true);
  }

  // ---- data -----------------------------------------------------------------

  loadList(cx, silent = false) {
    const gh = this.gh;
    if (!gh) return;
    const closed = this.closed;
    const token = this.listToken = {};
    this.listLoading = true;
    if (!silent) this.listError = null;
    cx.spawn(async (cx) => {
      try {
        const list = await gh.list(closed);
        if (this.listToken !== token) return;
        Object.assign(this, { prs: list.prs, me: list.me, labels: list.labels, openCount: list.openCount, total: list.total });
        this.listLoaded = true; this.listError = null;
      } catch (e) {
        if (this.listToken !== token) return;
        if (!silent || !this.listLoaded) this.listError = message(e);
      }
      this.listAt = Date.now();
      this.listLoading = false;
      cx.notify();
    });
    cx.notify();
  }

  setClosed(closed, cx) {
    if (this.closed === closed) return;
    this.closed = closed;
    this.prs = []; this.listLoaded = false;
    this.group = "all"; this.author = null; this.label = null; this.fold = null;
    this.loadList(cx);
  }

  open(pr, cx, view = "conversation") {
    this.detail = { number: pr.number, pr: pr.title === undefined ? null : pr, checks: null, at: 0, loading: false, busy: false, error: null, note: "", copied: false,
      view, body: "", items: null, shown: new Set(), full: new Set(),
      files: null, filesLoading: false, filesError: null, file: null, labelsOpen: false, pick: null };
    this.armed = null;
    this.loadDetail(cx);
    if (view === "changes") this.loadFiles(cx);
  }

  // The changed files with their patches: asked for when the Changes view first shows.
  loadFiles(cx) {
    const d = this.detail, gh = this.gh;
    if (!d || !gh || d.filesLoading) return;
    d.filesLoading = true; d.filesError = null;
    cx.spawn(async (cx) => {
      try {
        d.files = await gh.files(d.number);
        if (!d.files.some((f) => f.path === d.file)) d.file = d.files[0]?.path ?? null;
      } catch (e) {
        d.filesError = message(e);
      }
      d.filesLoading = false;
      cx.notify();
    });
    cx.notify();
  }

  setView(view, cx) {
    const d = this.detail;
    d.view = view;
    if (view === "changes" && !d.files) this.loadFiles(cx);
    cx.notify();
  }

  loadDetail(cx) {
    const d = this.detail, gh = this.gh;
    if (!d || !gh || d.loading) return;
    d.loading = true;
    cx.spawn(async (cx) => {
      try {
        Object.assign(d, await gh.detail(d.number), { error: null });
        const pr = d.pr;
        this.prs = this.prs.map((p) => (p.number === pr.number ? pr : p));
      } catch (e) {
        d.error = message(e);
      }
      d.loading = false;
      d.at = Date.now();
      cx.notify();
    });
    cx.notify();
  }

  // A write on the open pull request, then a fresh read of it.
  act(label, fn, cx) {
    const d = this.detail;
    if (!d || d.busy) return;
    this.armed = null;
    d.busy = true;
    d.note = `${label}…`;
    cx.spawn(async (cx) => {
      try {
        await fn();
        d.note = "";
        this.listAt = 0;
      } catch (e) {
        d.note = `${label} failed: ${message(e)}`;
      }
      d.busy = false;
      if (this.detail === d) this.loadDetail(cx);
      cx.notify();
    });
    cx.notify();
  }

  // A check that an Actions workflow made opens in the CI mod, at its failed log when it failed.
  openCheck(check, cx) {
    if (this.hasCi && check.run) {
      const failed = check.kind === "failure" && check.job;
      run("tab.new", { name: "CI", mod: "ci", space: this.spaceId, props: { space: this.spaceId, run: check.run, ...(failed ? { job: check.job } : {}) } });
    } else if (check.url) cx.open_url(check.url);
  }

  // ---- pieces ---------------------------------------------------------------

  mark(kind, t, size = 13) {
    if (kind === "running") return svg("mods/workspace-chrome/spinner.svg").size(size).flex_none().text_color(t.working).spin(900);
    return div().w(size).flex_none().text_center().text_size(size - 1).font_bold().text_color(kindColor(kind, t)).child(GLYPH[kind] ?? "–");
  }

  pill(t, label, color, code = false) {
    return div().h(20).px(7).flex_none().flex().items_center().rounded(6).text_size(11).max_w(260).truncate()
      .bg(color ? tint(color, "24") : t.raised).text_color(color ?? t.muted)
      .when(code, (e) => e.font_family(mono())).child(label);
  }

  // A GitHub label in its own color, round as on GitHub.
  labelPill(t, label) {
    const ink = labelInk(label.color, t.background, t.foreground) ?? t.muted;
    return div().h(18).px(8).flex_none().flex().items_center().rounded(9).text_size(11).font_medium().max_w(200).truncate()
      .bg(tint(ink, "22")).border_1().border_color(tint(ink, "55")).text_color(ink).child(label.name);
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
    return this.button(t, `pr-${key}`, armed ? armedLabel : label, (_e, cx) => {
      if (armed) { onConfirm(cx); return; }
      this.armed = { key, at: Date.now() };
      cx.notify();
    }, { ...options, primary: armed || options.primary });
  }

  chip(t, id, label, on, onClick) {
    return div().id(id).h(26).px(10).flex_none().flex().items_center().rounded(7).text_size(12).cursor_pointer()
      .when(on, (e) => e.bg(t.selected).text_color(t.foreground))
      .when(!on, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover)))
      .on_click(onClick).child(label);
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

  heading(t, text, right) {
    return h_flex().flex_none().px(16).pt(14).pb(4).gap(6).items_center()
      .child(div().flex_1().text_size(11).font_semibold().text_color(t.dim).child(text))
      .when(Boolean(right), (e) => e.child(right));
  }

  header(t) {
    const loading = this.detail ? this.detail.loading || this.detail.filesLoading : this.listLoading;
    return h_flex().h(46).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
      .child(svg(`mods/${MOD}/pr.svg`).size(15).flex_none().text_color(t.muted))
      .child(div().min_w(0).truncate().font_medium().text_color(t.foreground).child(this.repo?.slug ?? "Pull requests"))
      .child(div().flex_1())
      .child(this.chip(t, "pr-open", this.openCount == null ? "Open" : `Open ${this.openCount}`, !this.closed, (_e, cx) => { this.detail = null; this.setClosed(false, cx); cx.notify(); }))
      .child(this.chip(t, "pr-closed", "Closed", this.closed, (_e, cx) => { this.detail = null; this.setClosed(true, cx); cx.notify(); }))
      .child(div().id("pr-refresh").size(28).flex_none().flex().items_center().justify_center().rounded(7).text_color(t.muted)
        .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Refresh")
        .on_click((_e, cx) => {
          if (!this.gh) this.resolve(cx);
          else if (this.detail) { this.loadDetail(cx); if (this.detail.view === "changes") this.loadFiles(cx); }
          else this.loadList(cx);
        })
        .child(loading ? svg("mods/workspace-chrome/spinner.svg").size(13).spin(900) : svg(`mods/${MOD}/refresh.svg`).size(13)));
  }

  // ---- list view ------------------------------------------------------------

  row(pr, t) {
    const review = reviewLabel(pr);
    const here = pr.branch && pr.branch === this.where.branch;
    return h_flex().id(`pr-row-${pr.number}`).flex_none().mx(8).px(8).py(8).gap(10).items_start().rounded(7).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.open(pr, cx))
      .child(svg(`mods/${MOD}/pr.svg`).size(15).mt(2).flex_none().text_color(stateColor(pr.state, t)))
      .child(v_flex().flex_1().min_w(0).gap(3)
        .child(h_flex().min_w(0).gap(6).items_center()
          .child(div().min_w(0).truncate().font_medium().text_color(t.foreground).child(pr.title))
          .children(pr.labels.map((l) => this.labelPill(t, l)))
          .when(Boolean(pr.checks), (e) => e.child(this.mark(pr.checks === "pending" ? "running" : pr.checks, t, 12))))
        .child(h_flex().min_w(0).gap(6).items_center().text_size(11.5).text_color(t.dim)
          .child(div().min_w(0).truncate().child(`#${pr.number} · opened ${relTime(pr.createdAt)} by ${pr.author}`))
          .when(Boolean(review), (e) => e.child(div().flex_none().text_color(reviewColor(pr, t)).child(`· ${review}`)))
          .when(pr.conflicts, (e) => e.child(div().flex_none().text_color(t.ansi1).child("· Conflicts")))
          .when(here, (e) => e.child(div().flex_none().text_color(t.accent).child("· This branch")))))
      .child(v_flex().flex_none().items_end().gap(3).text_size(11.5)
        .child(h_flex().gap(4).items_center().text_color(pr.comments ? t.muted : t.dim)
          .child(svg(`mods/${MOD}/comment.svg`).size(11)).child(String(pr.comments)))
        .child(h_flex().gap(5).font_family(mono()).text_size(11)
          .child(div().text_color(t.ansi2).child(`+${pr.additions}`))
          .child(div().text_color(t.ansi1).child(`−${pr.deletions}`))));
  }

  // The choices of the Author or Label filter, shown under the bar while it is open.
  foldRow(t, shown) {
    const pick = (key, value) => (_e, cx) => { this[key] = value; this.fold = null; cx.notify(); };
    const choices = this.fold === "author"
      ? tally(this.prs.map((p) => p.author)).map(([login, n]) => this.chip(t, `pr-author-${login}`, `${login} ${n}`, this.author === login, pick("author", login)))
      : tally(this.prs.flatMap((p) => p.labels.map((l) => l.name))).map(([name, n]) => {
        const label = this.labels.find((l) => l.name === name) ?? { name, color: "" };
        return h_flex().id(`pr-label-${name}`).h(26).px(6).gap(5).flex_none().items_center().rounded(7).cursor_pointer()
          .when(this.label === name, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click(pick("label", name))
          .child(this.labelPill(t, label)).child(div().text_size(11.5).text_color(t.dim).child(String(n)));
      });
    const key = this.fold;
    return h_flex().flex_none().px(14).pb(8).gap(4).items_center().flex_wrap()
      .child(this.chip(t, `pr-${key}-any`, key === "author" ? "Any author" : "Any label", !this[key], pick(key, null)))
      .children(choices)
      .when(!choices.length, (e) => e.child(div().text_size(12).text_color(t.dim).child(key === "label" ? `No label on these ${shown} pull requests.` : "")));
  }

  listView(t) {
    const typed = this.prs.filter((p) => matches(p, { text: this.filter.value(), author: this.author, label: this.label }));
    const group = GROUPS.find((g) => g.id === this.group) ?? GROUPS[0];
    const rows = typed.filter((p) => group.has(p, this.me));
    const groups = this.closed ? GROUPS.filter((g) => ["all", "mine"].includes(g.id)) : GROUPS;
    const limit = this.closed ? CLOSED_LIMIT : OPEN_LIMIT;
    const toggle = (key) => (_e, cx) => { this.fold = this.fold === key ? null : key; cx.notify(); };
    const bar = v_flex().flex_none()
      .child(h_flex().px(14).pt(10).pb(6).gap(6).items_center().flex_wrap()
        .children(groups.map((g) => this.chip(t, `pr-group-${g.id}`, `${g.label} ${typed.filter((p) => g.has(p, this.me)).length}`,
          this.group === g.id, (_e, cx) => { this.group = g.id; cx.notify(); }))))
      .child(h_flex().px(14).pb(8).gap(6).items_center()
        .child(this.chip(t, "pr-fold-author", `${this.author ?? "Author"} ▾`, Boolean(this.author) || this.fold === "author", toggle("author")))
        .child(this.chip(t, "pr-fold-label", `${this.label ?? "Label"} ▾`, Boolean(this.label) || this.fold === "label", toggle("label")))
        .child(h_flex().id("pr-filter").h(30).flex_1().min_w(160).px(10).items_center().rounded(7).border_1().border_color(t.input).bg(t.background).cursor_text()
          .child(Input.new(this.filter).h_full().flex_1().min_w(0).text_size(12.5).text_color(t.foreground))))
      .when(Boolean(this.fold), (e) => e.child(this.foldRow(t, this.prs.length)))
      .child(div().mx(14).h(1).bg(t.border));
    const body = this.listError && !this.listLoaded ? this.note(t, "Could not load the pull requests.", this.listError)
      : !this.listLoaded ? this.busy(t, this.closed ? "Loading closed pull requests…" : "Loading pull requests…")
      : !this.prs.length ? this.note(t, this.closed ? "No closed pull request." : "No open pull request.", "")
      : !rows.length ? this.note(t, "No pull request matches.", "",
        this.button(t, "pr-clear", "Clear filters", (_e, cx) => { this.group = "all"; this.author = null; this.label = null; this.filter.set_value(""); cx.notify(); }))
      : v_flex().id("pr-rows").flex_1().min_h(0).py(6).overflow_y_scrollbar().children(rows.map((p) => this.row(p, t)))
        .when(this.total > limit, (e) => e.child(div().flex_none().px(16).py(8).text_size(11.5).text_color(t.dim)
          .child(`The ${limit} last updated of ${this.total}.`)));
    return v_flex().flex_1().min_h(0)
      .child(bar)
      .when(Boolean(this.listError) && this.listLoaded, (e) => e.child(div().flex_none().px(14).pt(6).text_size(11.5).text_color(t.blocked).child(this.listError)))
      .child(body);
  }

  // ---- detail view ----------------------------------------------------------

  reviewers(pr, t) {
    const color = { APPROVED: t.ansi2, CHANGES_REQUESTED: t.ansi1 };
    const kind = { APPROVED: "success", CHANGES_REQUESTED: "failure" };
    const asked = pr.requested.filter((login) => !pr.reviews.some((r) => r.login === login));
    const line = (login, state) => h_flex().flex_none().px(16).py(3).gap(8).items_center()
      .child(this.mark(kind[state] ?? "queued", t))
      .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(login))
      .child(div().flex_none().text_size(11.5).text_color(color[state] ?? t.dim).child(REVIEW_STATE[state] ?? "review requested"));
    return [...pr.reviews.map((r) => line(r.login, r.state)), ...asked.map((login) => line(login, null))];
  }

  checkRow(check, i, t) {
    const opens = Boolean(check.url) || Boolean(this.hasCi && check.run);
    return h_flex().id(`pr-check-${i}`).flex_none().mx(8).px(8).py(4).gap(10).items_center().rounded(7)
      .when(opens, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.openCheck(check, cx)))
      .child(this.mark(check.kind, t))
      .child(div().flex_1().min_w(0).truncate().text_color(check.kind === "failure" ? t.ansi1 : t.foreground).child(check.name))
      .when(Boolean(this.hasCi && check.run), (e) => e.child(div().flex_none().text_size(11.5).text_color(t.dim).child(check.kind === "failure" ? "Failed log ›" : "CI ›")));
  }

  // The repository's labels as a menu: the checked ones are sent as one change on Apply.
  labelMenu(pr, d, t) {
    const current = pr.labels.map((l) => l.name);
    const wanted = d.pick ?? new Set(current);
    const change = labelChange(current, wanted);
    const changes = change.add.length + change.remove.length;
    const close = (cx) => { d.labelsOpen = false; d.pick = null; cx.notify(); };
    const trigger = div().id("pr-labels").h(20).px(6).flex_none().flex().items_center().rounded(5).text_size(11).cursor_pointer()
      .text_color(d.labelsOpen ? t.foreground : t.dim).when(d.labelsOpen, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover).text_color(t.foreground)).child("Edit");
    // A scroll area needs a definite height above it: with only a maximum the list grows past it.
    const list = v_flex().w(280).h(Math.min(340, this.labels.length * 29 + 50)).mt(4).rounded(8).border_1().border_color(t.border).bg(t.popover ?? t.raised)
      .child(v_flex().id("pr-label-list").flex_1().min_h(0).p(4).gap(1).overflow_y_scrollbar().children(this.labels.map((label) => {
        const on = wanted.has(label.name);
        return h_flex().id(`pr-pick-${label.name}`).h(28).px(8).gap(8).flex_none().items_center().rounded(5).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            const next = new Set(wanted);
            if (on) next.delete(label.name); else next.add(label.name);
            d.pick = next;
            cx.notify();
          })
          .child(div().w(12).flex_none().text_size(12).font_bold().text_color(t.ansi2).child(on ? "✓" : " "))
          .child(this.labelPill(t, label));
      })))
      .child(h_flex().flex_none().p(6).gap(6).justify_end().border_t(1).border_color(t.border)
        .child(this.button(t, "pr-labels-cancel", "Cancel", (_e, cx) => close(cx)))
        .child(this.button(t, "pr-labels-apply", changes ? `Apply ${changes} change${changes === 1 ? "" : "s"}` : "No change", (_e, cx) => {
          close(cx);
          this.act("Update labels", () => this.gh.setLabels(pr.number, change), cx);
        }, { primary: true, disabled: !changes || d.busy })));
    // The menu's top right corner sits at the trigger: it opens down, and to the left of the edge.
    return Popover.new("pr-label-menu").anchor("top_right").open(d.labelsOpen)
      .on_open_change((open, cx) => { d.labelsOpen = open; if (!open) d.pick = null; cx.notify(); })
      .trigger(trigger).content(list);
  }

  diffView(file, index, pr, t) {
    const status = { added: t.ansi2, removed: t.ansi1, renamed: t.ansi3 };
    const head = h_flex().flex_none().px(14).py(8).gap(8).items_center().border_b(1).border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().font_family(mono()).text_size(12).text_color(t.foreground).child(file.from ? `${file.from} → ${file.path}` : file.path))
      .child(this.pill(t, file.status, status[file.status] ?? null));
    if (file.patch == null) {
      return v_flex().flex_1().min_w(0).min_h(0).h_full().child(head).child(this.note(t, "GitHub sent no diff for this file.",
        "That is so for a binary file, a rename without a change, and a very large diff.",
        this.button(t, "pr-file-web", "Open the changes on GitHub", (_e, cx) => cx.open_url(`${pr.url}/files`))));
    }
    file.parsed ??= parsePatch(file.patch);
    const { lines, more } = file.parsed;
    const back = { add: tint(t.ansi2, "1c"), del: tint(t.ansi1, "1c"), hunk: t.raised };
    const ink = { add: t.foreground, del: t.foreground, ctx: t.muted };
    const number = (n) => div().w(46).flex_none().pr(8).text_right().text_color(t.dim).child(n == null ? " " : String(n));
    return v_flex().flex_1().min_w(0).min_h(0).h_full().child(head)
      .child(v_flex().id(`pr-diff-${index}`).flex_1().min_h(0).py(6).overflow_y_scrollbar().font_family(mono()).text_size(11.5)
        .children(lines.map((l) => h_flex().flex_none().items_start()
          .when(Boolean(back[l.kind]), (e) => e.bg(back[l.kind]))
          .child(number(l.old)).child(number(l.new))
          .child(div().w(14).flex_none().text_color(l.kind === "add" ? t.ansi2 : t.ansi1).child(l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "))
          .child(div().flex_1().min_w(0).text_color(ink[l.kind] ?? t.dim).child(l.text || " "))))
        .when(more > 0, (e) => e.child(div().flex_none().px(14).py(8).font_family(settings()?.ui_font_family ?? mono()).text_color(t.dim)
          .child(`${more} more lines are not shown. Open the changes on GitHub for the rest.`))));
  }

  changesView(d, pr, t) {
    if (d.filesError && !d.files) return this.note(t, "Could not load the changes.", d.filesError);
    if (!d.files) return this.busy(t, "Loading the changes…");
    if (!d.files.length) return this.note(t, "This pull request changes no file.", "");
    const index = Math.max(0, d.files.findIndex((f) => f.path === d.file));
    const file = d.files[index];
    // h_flex centers its children: without a full height the diff grows past the row.
    return h_flex().flex_1().min_h(0).items_start()
      .child(v_flex().id("pr-files").w(300).flex_none().h_full().py(6).border_r(1).border_color(t.border).overflow_y_scrollbar()
        .children(d.files.map((f, i) => {
          const on = i === index, slash = f.path.lastIndexOf("/");
          const under = [slash >= 0 ? f.path.slice(0, slash) : "", f.status === "modified" ? "" : f.status].filter(Boolean).join(" · ");
          return v_flex().id(`pr-file-${i}`).flex_none().mx(6).px(8).py(5).gap(1).rounded(7).cursor_pointer()
            .when(on, (e) => e.bg(t.selected)).when(!on, (e) => e.hover((s) => s.bg(t.hover)))
            .on_click((_e, cx) => { d.file = f.path; cx.notify(); })
            .child(h_flex().gap(6).items_center()
              .child(div().flex_1().min_w(0).truncate().text_color(on ? t.foreground : t.muted).child(f.path.slice(slash + 1)))
              .child(div().flex_none().font_family(mono()).text_size(11).text_color(t.ansi2).child(`+${f.additions}`))
              .child(div().flex_none().font_family(mono()).text_size(11).text_color(t.ansi1).child(`−${f.deletions}`)))
            .child(div().truncate().text_size(11).text_color(t.dim).child(under || " "));
        })))
      .child(this.diffView(file, index, pr, t));
  }

  // One voice in the conversation: who, what and when on a line, then the text as Markdown.
  // A folded entry is its line only. A long comment ends at BODY_LIMIT until it is asked for whole;
  // the description is always whole.
  entry(d, t, { id, author, bot = false, verb, verbColor, place = "", at, body, quiet = false, whole = false, replies = [] }) {
    const folds = quiet && Boolean(body);
    const open = !folds || d.shown.has(id);
    const part = whole || d.full.has(id) ? { text: body, cut: false } : excerpt(body);
    const flip = (set) => (_e, cx) => { if (set.has(id)) set.delete(id); else set.add(id); cx.notify(); };
    const link = (key, label, set) => div().id(`pr-${key}-${id}`).flex_none().px(6).h(20).flex().items_center().rounded(5).text_size(11)
      .text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(flip(set)).child(label);
    const text = (key, value) => div().text_size(12.5).text_color(t.foreground).child(TextView.markdown(`pr-md-${key}`, value).selectable(true));
    return v_flex().flex_none().px(16).py(10).gap(6)
      .child(h_flex().gap(6).items_center().text_size(12)
        .child(div().flex_none().font_medium().text_color(bot ? t.muted : t.foreground).child(author))
        .child(div().flex_none().text_color(verbColor ?? t.dim).child(verb))
        .when(Boolean(place), (e) => e.child(div().min_w(0).truncate().font_family(mono()).text_size(11).text_color(t.muted).child(place)))
        .child(div().flex_none().text_color(t.dim).child(`· ${relTime(at)}`))
        .child(div().flex_1())
        .when(folds, (e) => e.child(link("fold", open ? "Hide" : "Show", d.shown))))
      .when(open && Boolean(body), (e) => e.child(text(id, part.text)))
      .when(open && part.cut, (e) => e.child(h_flex().child(link("full", "Show all", d.full))))
      .when(open && replies.length > 0, (e) => e.child(v_flex().ml(2).pl(12).gap(8).border_l(1).border_color(t.border)
        .children(replies.map((r, i) => v_flex().gap(4)
          .child(h_flex().gap(6).text_size(12)
            .child(div().font_medium().text_color(r.bot ? t.muted : t.foreground).child(r.author))
            .child(div().text_color(t.dim).child(`· ${relTime(r.at)}`)))
          .child(text(`${id}-${i}`, r.body))))));
  }

  entries(d, pr, t) {
    const verb = { APPROVED: ["approved", t.ansi2], CHANGES_REQUESTED: ["requested changes", t.ansi1] };
    const rule = () => div().flex_none().mx(16).h(1).bg(t.border);
    const out = [this.entry(d, t, { id: "body", author: pr.author, verb: "opened this pull request", at: pr.createdAt, body: d.body || "*No description.*", whole: true })];
    if (d.items == null) out.push(rule(), div().flex_none().px(16).py(10).text_size(12).text_color(t.dim).child("Loading the conversation…"));
    for (const item of d.items ?? []) {
      const [word, color] = item.kind === "review" ? verb[item.state] ?? ["reviewed", null] : item.kind === "thread" ? [item.resolved ? "resolved thread on" : "commented on", null] : ["commented", null];
      const place = item.kind === "thread" ? `${item.path}${item.line ? `:${item.line}` : ""}` : "";
      out.push(rule(), this.entry(d, t, { ...item, verb: word, verbColor: color, place }));
    }
    return out;
  }

  // Reviewers, labels and the actions on the pull request: beside the conversation, or under it.
  side(d, pr, t) {
    const live = pr.state === "open" || pr.state === "draft";
    const reviewers = this.reviewers(pr, t);
    const quiet = (text) => div().flex_none().px(16).text_size(12).text_color(t.dim).child(text);
    return [
      this.heading(t, "Reviewers"),
      ...(reviewers.length ? reviewers : [quiet("None yet")]),
      this.heading(t, "Labels", live && this.labels.length > 0 ? this.labelMenu(pr, d, t) : null),
      pr.labels.length ? h_flex().flex_none().px(16).gap(6).flex_wrap().children(pr.labels.map((l) => this.labelPill(t, l))) : quiet("None yet"),
      this.heading(t, "Actions"),
      h_flex().flex_none().px(16).gap(6).flex_wrap()
        .child(this.button(t, "pr-copy", d.copied ? "Copied" : "Copy branch", (_e, cx) => { cx.write_to_clipboard(pr.branch); d.copied = true; cx.notify(); }))
        .when(pr.state === "draft", (e) => e.child(this.confirm(t, "ready", "Mark ready", "Click again to mark ready",
          (cx) => this.act("Mark ready", () => this.gh.setDraft(pr.number, false), cx), { disabled: d.busy })))
        .when(pr.state === "open", (e) => e.child(this.confirm(t, "draft", "Convert to draft", "Click again to convert",
          (cx) => this.act("Convert to draft", () => this.gh.setDraft(pr.number, true), cx), { disabled: d.busy }))),
      ...(d.note ? [div().flex_none().px(16).pt(6).text_size(12).text_color(/failed/.test(d.note) ? t.blocked : t.muted).child(d.note)] : []),
    ];
  }

  conversation(d, pr, t) {
    const wide = this.width >= WIDE;
    const talk = v_flex().id("pr-talk").flex_1().min_w(0).min_h(0).h_full().pb(16).overflow_y_scrollbar()
      .children(this.entries(d, pr, t))
      .when(!wide, (e) => e.child(div().flex_none().mx(16).mt(6).h(1).bg(t.border)).children(this.side(d, pr, t)));
    if (!wide) return talk;
    // h_flex centers its children: each column takes the full height and scrolls by itself.
    return h_flex().flex_1().min_h(0).items_start()
      .child(talk)
      .child(v_flex().id("pr-side").w(264).flex_none().h_full().pb(16).border_l(1).border_color(t.border).overflow_y_scrollbar().children(this.side(d, pr, t)));
  }

  checksView(d, t) {
    const quiet = (text) => this.note(t, text, "");
    if (d.checks == null) return this.busy(t, "Loading checks…");
    if (!d.checks.length) return quiet("The last commit has no checks.");
    return v_flex().id("pr-checks").flex_1().min_h(0).py(8).overflow_y_scrollbar().children(d.checks.map((c, i) => this.checkRow(c, i, t)));
  }

  detailView(t) {
    const d = this.detail, pr = d.pr;
    if (!pr) return d.error ? this.note(t, "Could not load the pull request.", d.error) : this.busy(t, "Loading the pull request…");
    const review = reviewLabel(pr);
    const failed = (d.checks ?? []).filter((c) => c.kind === "failure").length;
    const tab = (id, label) => this.chip(t, `pr-view-${id}`, label, d.view === id, (_e, cx) => this.setView(id, cx));
    return v_flex().flex_1().min_h(0)
      .child(v_flex().flex_none().px(14).pt(10).pb(8).gap(8).border_b(1).border_color(t.border)
        .child(h_flex().gap(8).items_start()
          .child(this.button(t, "pr-back", "‹", (_e, cx) => { this.detail = null; this.armed = null; cx.notify(); }).tooltip("Back to the pull requests"))
          .child(div().flex_1().min_w(0).pt(4).text_size(14).font_semibold().text_color(t.foreground).child(`${pr.title}  #${pr.number}`))
          .child(this.button(t, "pr-web", "Open on GitHub", (_e, cx) => cx.open_url(pr.url))))
        .child(h_flex().gap(6).items_center().flex_wrap().text_size(11.5).text_color(t.dim)
          .child(this.pill(t, pr.state[0].toUpperCase() + pr.state.slice(1), stateColor(pr.state, t)))
          .when(Boolean(review) && pr.state === "open", (e) => e.child(this.pill(t, review, reviewColor(pr, t))))
          .when(pr.conflicts, (e) => e.child(this.pill(t, "Conflicts", t.ansi1)))
          .child(div().flex_none().child(`${pr.author} · opened ${relTime(pr.createdAt)} · updated ${relTime(pr.updatedAt)}`))
          .when(Boolean(pr.branch), (e) => e.child(this.pill(t, pr.branch, null, true))))
        .child(h_flex().gap(6).items_center()
          .child(tab("conversation", d.items ? `Conversation ${d.items.length}` : "Conversation"))
          .child(tab("checks", !d.checks?.length ? "Checks" : failed ? `Checks · ${failed} failed` : `Checks ${d.checks.length}`))
          .child(tab("changes", `Files ${pr.files}`))
          .child(div().flex_1())
          .child(h_flex().flex_none().gap(5).font_family(mono()).text_size(11)
            .child(div().text_color(t.ansi2).child(`+${pr.additions}`)).child(div().text_color(t.ansi1).child(`−${pr.deletions}`))))
        .when(Boolean(d.error), (e) => e.child(div().text_size(11.5).text_color(t.blocked).child(d.error))))
      .child(d.view === "changes" ? this.changesView(d, pr, t) : d.view === "checks" ? this.checksView(d, t) : this.conversation(d, pr, t));
  }

  render() {
    const t = theme();
    const body = this.repoError ? this.note(t, "No GitHub repository here.", this.repoError)
      : !this.gh ? this.busy(t, "Finding the repository…")
      : this.detail ? this.detailView(t)
      : this.listView(t);
    return v_flex().id("pr-root").size_full().min_h(0).bg(t.background).text_size(13)
      .on_size_change((size, cx) => { this.width = size.width / (settings()?.zoom || 1); cx.notify(); })
      .child(this.header(t)).child(body);
  }
}
