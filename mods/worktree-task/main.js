// New worktree + agent with a first prompt and screenshots. The shipped
// `worktree` mod makes the checkout; this dialog only collects the inputs.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { props, closeOverlay, openOverlay, focused, spaces, theme, exec, home } from "herdr";

// The agent and its flags; the prompt goes last as its first message.
const AGENT = ["claude", "--dangerously-skip-permissions"];
const SHOTS = `${home()}/.herdr/shots`;

export default class WorktreeTask extends View {
  init(_props, cx) {
    const f = focused();
    const id = props()?.space ?? f?.space;
    this.space = spaces().find((s) => s.id === id);
    this.folder = id === f?.space ? f?.cwd : undefined;
    this.images = [];
    this.error = "";
    this.branch = InputState.new({ placeholder: "branch name (empty: AI names it from the prompt)" });
    this.prompt = TextareaState.new({ placeholder: "Prompt for the agent. Markdown works. ⇧↵ new line, ⌘V pastes a screenshot.", rows: 5 });
    this.prompt.set_auto_grow(5, 12);
    this.focusedField = this.prompt;
    this.branch.on("submit", (_e, cx) => this.go(cx));
    // The textarea says "submit" for ↵ and ⇧↵ after adding the new line: ↵ creates (new line taken out), ⇧↵ keeps it.
    this.prompt.on("submit", (e, cx) => {
      if (e?.shift) return;
      const typed = this.prompt.value();
      if (typed.endsWith("\n")) this.prompt.set_value(typed.slice(0, -1));
      this.go(cx);
    });
    for (const input of [this.branch, this.prompt]) {
      input.on("change", (_e, cx) => { this.error = ""; cx.notify(); });
      input.on("focus", (_e, cx) => { this.focusedField = input; cx.notify(); });
      input.on("paste_other", (_e, cx) => cx.spawn(async (cx) => this.pasteImage(cx)));
    }
    this.prompt.focus();
  }

  // Copies files into SHOTS ($2 = destination, $3 = source): macOS screenshot thumbnails are temp files that vanish.
  async keep(cx, cmd, label, src = "") {
    const ext = src.match(/\.[A-Za-z0-9]+$/)?.[0] ?? ".png";
    const path = `${SHOTS}/${Date.now()}-${this.images.length}${ext}`;
    const r = await exec("sh", ["-c", `mkdir -p "$1" && ${cmd}`, "sh", SHOTS, path, src]);
    // The prompt gets a #imageN reference at the cursor; the paths go at its end (go).
    if (r.code === 0) this.prompt.replace(`#image${this.images.push(path)} `);
    else this.error = `Couldn't keep ${label}: ${(r.stderr || r.stdout || "").trim()}`;
    cx.notify();
  }

  pasteImage(cx) {
    // ponytail: macOS clipboard only; add xclip/PowerShell when another OS needs it.
    const script = `set f to open for access POSIX file "'"$2"'" with write permission
write (the clipboard as «class PNGf») to f
close access f`;
    return this.keep(cx, `osascript -e '${script}'`, "the clipboard image");
  }

  async drop(cx, paths) {
    for (const p of paths) await this.keep(cx, 'cp "$3" "$2"', p, p);
  }

  // The first folder that still exists on this computer, or null.
  async existing(folders) {
    for (const f of folders.filter(Boolean)) if ((await exec("test", ["-d", f]).catch(() => null))?.code === 0) return f;
    return null;
  }

  // Asks a small model for a branch name and a tab title; null when it fails.
  async name(prompt) {
    const ask = `Reply with exactly two lines and nothing else. Line 1: a short git branch name (lowercase, hyphens, max 5 words). Line 2: a short title (max 5 words). Task: ${prompt}`;
    // ponytail: zsh login shell finds claude on macOS; use $SHELL when other systems need it.
    const r = await exec("zsh", ["-lc", 'claude -p --model haiku "$1"', "zsh", ask], { timeout: 30_000 }).catch(() => null);
    const [branch, title] = (r?.code === 0 ? r.stdout : "").trim().split("\n").slice(-2).map((l) => l.trim());
    const slug = branch?.toLowerCase().replace(/[^a-z0-9/-]+/g, "-").replace(/^-+|-+$/g, "");
    return slug && title ? { branch: slug, title } : null;
  }

  go(cx) {
    if (this.busy) return;
    const prompt = this.prompt.value().trim();
    if (!this.space) this.error = "Focus a space first.";
    else if (!prompt && !this.images.length) this.error = "Type a prompt or add a screenshot.";
    // ponytail: screenshots stay on this computer; copy them over (hc put) when remote spaces need them.
    else if (this.space.machine && this.images.length) this.error = "Screenshots work only for spaces on this computer.";
    if (this.error) return cx.notify();
    this.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      // A deleted checkout leaves its space and shells behind; git can't run there ("cannot run git").
      const folder = this.space.machine ? this.folder : await this.existing([this.folder, this.space.folder]);
      if (!folder) {
        this.busy = false;
        this.error = `This space's folder was deleted (${this.folder}). Focus a space whose checkout exists.`;
        return cx.notify();
      }
      const typed = this.branch.value().trim();
      const named = typed ? { branch: typed } : (prompt && (await this.name(prompt))) || { branch: `wt-${Math.random().toString(36).slice(2, 8)}` };
      const refs = this.images.map((p, i) => `#image${i + 1}: ${p}`);
      const task = [prompt, refs.length && `User attached images:\n${refs.join("\n")}`].filter(Boolean).join("\n\n");
      closeOverlay(props().overlay);
      openOverlay({ mod: "worktree", kind: "dialog", width: 460, height: 280,
        props: { space: this.space.id, folder, action: "new", branch: named.branch, tab: named.title, argv: [...AGENT, task] } });
    });
  }

  render() {
    const t = theme();
    // Same frame as the shipped worktree dialog, so every theme draws both alike.
    const frame = (el, state) => el.rounded(6).border(1).border_color(this.focusedField === state ? t.accent : t.input).bg(t.background).text_color(t.foreground);
    const names = this.images.map((p, i) => `#image${i + 1} ${p.split("/").at(-1)}`);
    return v_flex()
      .id("worktree-task")
      .on_drop((e, cx) => cx.spawn(async (cx) => this.drop(cx, e.paths)))
      .size_full().p(16).gap(10).bg(t.popover).text_size(13)
      .child(div().font_semibold().text_color(t.foreground).child(`New worktree with prompt${this.space ? ` in ${this.space.name}` : ""}`))
      .child(frame(Input.new(this.branch).h(32).px(10).items_center(), this.branch))
      .child(frame(Textarea.new(this.prompt).px(10).py(6), this.prompt))
      .child(div().p(10).rounded(6).border(1).border_color(t.border).text_color(t.dim)
        .child(names.length ? names.join(" · ") : "Drop screenshots here, or ⌘V one into the prompt."))
      .when(Boolean(this.error), (el) => el.child(div().text_color(t.blocked).child(this.error)))
      .child(div().flex_1())
      .child(h_flex().justify_end().gap(6).text_size(11).text_color(t.dim)
        .when(this.busy, (el) => el.child(div().frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90)))
        .child(this.busy ? "naming the branch…" : `↵ create · ⇧↵ new line · esc cancel · runs ${AGENT[0]}`));
  }
}
