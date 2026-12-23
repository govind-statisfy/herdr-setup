// Worktree dialog: { space, action: "new" | "open" | "remove" } or
// { folder, machine } for a repo without a space; optional { branch, tab, argv }.
// New takes a name, a prompt, or both. A prompt starts Claude in the new space with it,
// and names the branch when no name is given.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea, Scrollbar } from "gpui-base";
import { run, props, closeOverlay, theme, spaces, panes, terminals, exec, home, appHome, readTextFile, writeTextFile, pickFiles, pickFolder } from "herdr";

// Where a space is now: its first terminal's live folder, else where it was made.
function place(s, all = panes()) {
  if (!s) return null;
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return all.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder || null;
}

// The repo New uses when the space is not in git: { repo: "<main checkout>" }.
const DEFAULT_FILE = () => `${appHome()}/worktree-default.json`;

// Skills and commands a repo gives Claude: "name\tdescription" per line, from the frontmatter.
const SKILLS = String.raw`cd "$1" 2>/dev/null || exit 0
for f in .claude/skills/*/SKILL.md .claude/skills/*/*/SKILL.md .claude/commands/*.md; do
  [ -f "$f" ] || continue
  awk -v f="$f" 'NR == 1 && $0 != "---" { exit } NR > 1 && $0 == "---" { exit }
    /^name:/ { sub(/^name: */, ""); n = $0 }
    /^description:/ { sub(/^description: */, ""); d = $0; if (d ~ /^[|>]-?$/) { getline; sub(/^ +/, ""); d = $0 } }
    END { if (n == "") { n = f; sub(/\/SKILL\.md$/, "", n); sub(/\.md$/, "", n); sub(/.*\//, "", n) } gsub(/^["'\'']|["'\'']$/, "", d); printf "%s\t%s\n", n, d }' "$f"
done`;

async function skillsOf(top, on) {
  const r = await exec("sh", ["-c", SKILLS, "sh", top], { on });
  const seen = new Map();
  for (const line of (r.stdout ?? "").split("\n").filter(Boolean)) {
    const [name, description = ""] = line.split("\t");
    if (name && !seen.has(name)) seen.set(name, { name, description });
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// The mod owns this preference; paths belong to the space's machine, not the app.
async function root(userHome) {
  const raw = await readTextFile(`${appHome()}/settings.json`);
  const directory = (raw === null ? {} : JSON.parse(raw))?.worktrees?.directory ?? "~/.herdr/worktrees";
  if (typeof directory !== "string" || !directory.trim()) throw new Error("worktrees.directory must be a non-empty path.");
  let path = directory.replace(/\\/g, "/");
  if (path === "~" || path.startsWith("~/")) path = userHome.replace(/\\/g, "/").replace(/\/$/, "") + path.slice(1);
  if (!path.startsWith("/") && !/^[A-Za-z]:\//.test(path)) throw new Error("worktrees.directory must be an absolute path or start with ~/.");
  return path.replace(/\/+$/, "");
}
// Home as ~ (git says C:/Users/x where Windows says C:\Users\x).
const tilde = (path, userHome) => {
  const [p, h] = [path, userHome].map((s) => s.replace(/\\/g, "/"));
  return p.startsWith(h) ? `~${p.slice(h.length)}` : path;
};
const slug = (branch) => {
  const normalized = branch.normalize("NFC");
  const name = normalized.replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "");
  if (name) return name;
  // Hash the original name so symbol-only branches do not share a folder.
  let hash = 2166136261;
  for (const char of normalized) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
  return `branch-${(hash >>> 0).toString(16).padStart(8, "0")}`;
};
const ago = (s) => {
  const d = Date.now() / 1000 - s;
  return d < 3600 ? `${Math.max(1, Math.round(d / 60))}m` : d < 86400 ? `${Math.round(d / 3600)}h` : d < 86400 * 60 ? `${Math.round(d / 86400)}d` : `${Math.round(d / 86400 / 30)}mo`;
};

// Every checkout of a repo (`git worktree list`), the main one first, then
// the most recently committed: { path, branch, main, at }.
async function checkouts(repo, on) {
  const [list, refs] = await Promise.all([
    git(repo.main, ["worktree", "list", "--porcelain"], on),
    git(repo.main, ["for-each-ref", "--format=%(refname:short)%09%(committerdate:unix)", "refs/heads"], on),
  ]);
  if (!list.ok) throw new Error(list.err || "git worktree list failed.");
  const when = new Map(refs.out.split("\n").map((l) => l.split("\t")).map(([b, at]) => [b, Number(at) || 0]));
  const out = [];
  for (const block of list.out.split(/\n\n+/)) {
    const lines = block.split("\n");
    const path = lines.find((l) => l.startsWith("worktree "))?.slice(9);
    if (!path || lines.some((l) => l === "bare" || l.startsWith("prunable"))) continue;
    const branch = lines.find((l) => l.startsWith("branch "))?.slice(7).replace(/^refs\/heads\//, "") ?? null;
    out.push({ path, branch, main: out.length === 0, at: branch ? (when.get(branch) ?? 0) : 0 });
  }
  return out.sort((a, b) => b.main - a.main || b.at - a.at);
}

// The space showing a checkout: its first terminal is in it (the deepest checkout wins).
function spaceOf(path, all, on, spaceList, paneList) {
  const inside = (p, dir) => p === dir || p.startsWith(dir + "/");
  return spaceList.find((s) => (s.machine ?? null) === (on ?? null) && (() => {
    const at = place(s, paneList)?.replace(/\\/g, "/");
    if (!at || !inside(at, path)) return false;
    return !all.some((c) => c.path !== path && c.path.length > path.length && inside(at, c.path));
  })());
}

async function git(cwd, args, on, timeout) {
  const r = await exec("git", args, { cwd, on, ...(timeout === undefined ? {} : { timeout }) });
  return { ok: r.code === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? r.stdout ?? "").trim() };
}

// The submodule repos git keeps for a checkout (nested ones too, checked out
// or not): { name, dir, pinned }. `config` is the args that read its
// .gitmodules; `pinned` is the commit its parent records ("" if none).
async function modules(gitDir, config, on, out = [], parent = "") {
  const keys = await git(gitDir, ["--git-dir", gitDir, "config", ...config, "-z", "--get-regexp", "^submodule\\..*\\.path$"], on);
  if (!keys.ok) return out; // no .gitmodules, or no submodules in it
  // -z: "key\nvalue" records ended by NUL, so names and paths may hold spaces.
  for (const record of keys.out.split("\0").filter(Boolean)) {
    const at = record.indexOf("\n");
    const name = record.slice("submodule.".length, at - ".path".length);
    const dir = `${gitDir}/modules/${name}`;
    if (!(await git(gitDir, ["--git-dir", dir, "rev-parse", "--git-dir"], on)).ok) continue; // never checked out
    const pinned = await git(gitDir, ["--git-dir", gitDir, "rev-parse", `HEAD:${record.slice(at + 1)}`], on);
    // Names are only unique within their parent: nested ones carry its name.
    out.push({ name: parent + name, dir, pinned: pinned.ok ? pinned.out : "" });
    if ((await git(gitDir, ["--git-dir", dir, "cat-file", "-e", "HEAD:.gitmodules"], on)).ok) await modules(dir, ["--blob", "HEAD:.gitmodules"], on, out, `${parent + name}/`);
  }
  return out;
}

// The worktree's submodules, and the names of those with commits that exist
// nowhere else: not on a remote, and not the commit the parent pins (git
// fetches that by hash, so it is often on no remote branch here).
async function submodules(top, on) {
  const gitDir = await git(top, ["rev-parse", "--absolute-git-dir"], on);
  if (!gitDir.ok) throw new Error(gitDir.err || "git rev-parse failed.");
  const mods = await modules(gitDir.out, ["--file", `${top}/.gitmodules`], on);
  const unpushed = [];
  for (const m of mods) {
    const local = await git(gitDir.out, ["--git-dir", m.dir, "rev-list", "-n1", "--all", "--not", "--remotes", ...(m.pinned ? [m.pinned] : [])], on);
    if (!local.ok) throw new Error(local.err || `Couldn't check submodule ${m.name}.`);
    if (local.out) unpushed.push(m.name);
  }
  return { mods, unpushed };
}

// The repo a folder belongs to: its main checkout and name, and whether
// the folder is itself a linked worktree. null outside git.
async function repoOf(folder, on) {
  const [top, common] = await Promise.all([
    git(folder, ["rev-parse", "--show-toplevel"], on),
    git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"], on),
  ]);
  if (!top.ok) {
    if (/^fatal: not a git repository\b/i.test(top.err)) return null;
    throw new Error(top.err || "git rev-parse --show-toplevel failed.");
  }
  if (!common.ok) throw new Error(common.err || "git rev-parse --git-common-dir failed.");
  const main = common.out.endsWith("/.git") ? common.out.slice(0, -5) : common.out;
  // A bare repo hidden beside its worktrees (<project>/.bare) is named after its project.
  const parts = main.split("/"), name = parts.at(-1) === ".bare" ? parts.at(-2) : parts.at(-1);
  return { top: top.out, main, name, linked: main !== top.out };
}

const NAME_RULES = "Reply with one git branch name for the task the user gives: a prefix feat/, fix/ or chore/, then 2 to 5 lowercase words joined by hyphens. Reply with the name only.";
const validName = (name) => /^[a-z0-9][a-z0-9._/-]{1,59}$/.test(name) && !/\.\.|\/\/|[./]$|\.lock$/.test(name);
const wordsOf = (task) => task.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean).slice(0, 5).join("-");

// Claude names the branch; the first words of the task do when Claude does not answer in time.
async function nameFor(task) {
  try {
    // --tools takes a list: another flag must follow it, or it takes the task as a tool name.
    const r = await exec("/bin/zsh", ["-lc", 'PATH="$HOME/.local/bin:$PATH" claude -p --tools "" --model haiku --setting-sources "" --strict-mcp-config --no-session-persistence --system-prompt "$1" "$2"', "zsh", NAME_RULES, `Task: ${task.slice(0, 2000)}`], { timeout: 10_000 });
    const name = (r.stdout ?? "").trim().split("\n").at(-1)?.trim().toLowerCase() ?? "";
    if (r.code === 0 && validName(name)) return name;
  } catch {}
  return wordsOf(task) || `worktree-${Date.now().toString(36)}`;
}

// Screenshots sit on the clipboard as PNG; some apps copy TIFF only.
const SAVE_CLIPBOARD_IMAGE = [
  "on run argv",
  "set p to item 1 of argv",
  "try",
  "set d to (the clipboard as «class PNGf»)",
  "on error",
  "set d to (the clipboard as «class TIFF»)",
  'set p to p & ".tiff"',
  "end try",
  "set f to open for access (POSIX file p) with write permission",
  "set eof f to 0",
  "write d to f",
  "close access f",
  "return p",
  "end run",
].flatMap((line) => ["-e", line]);

// $1 main checkout, $2 worktree, $3 branch, $4 force, $5 result file base, $6 worktree as shown.
const REMOVE_IN_BACKGROUND = [
  'mkdir -p "$(dirname "$5")" || exit 1',
  "(",
  "  main=$1 top=$2 branch=$3 out=$5 where=$6",
  '  if git -C "$main" worktree remove ${4:+--force} "$top" 2>"$out.err"; then',
  '    if [ -z "$branch" ] || git -C "$main" branch -D "$branch" 2>"$out.err"; then',
  "      printf 'success\\nWorktree removed\\n%s\\n' \"${branch:+$branch · }$where\"",
  "    else",
  "      printf 'warning\\nWorktree removed, branch %s kept\\n' \"$branch\"; cat \"$out.err\"",
  "    fi",
  "  else",
  "    printf 'error\\nCould not remove %s\\n' \"$where\"; cat \"$out.err\"",
  '  fi > "$out.tmp"',
  '  mv "$out.tmp" "$out.done"; rm -f "$out.err"',
  '  PATH="$HOME/.local/bin:$PATH" herdr-app do mod.open --name worktree-done',
  ") >/dev/null 2>&1 </dev/null &",
].join("\n");

const ICON = {
  branch: "mods/workspace-chrome/git-branch.svg",
  folder: "mods/workspace-chrome/folder.svg",
  trash: "mods/worktree-govind/trash.svg",
  alert: "mods/worktree-govind/alert.svg",
};

export default class Worktree extends View {
  init(_props, cx) {
    this.on = this.space()?.machine;
    this.userHome = this.on ? null : home();
    this.opening = props()?.action === "open";
    this.text = props()?.branch ?? "";
    this.list = undefined; // open: the checkouts, once read
    this.at = 0;
    this.removing = props()?.action === "remove";
    this.files = [];
    this.diffs = new Map(); // remove: path -> diff lines, read on first open
    this.stage = "";
    this.input = InputState.new({ value: this.text, placeholder: this.opening ? "filter worktrees" : "feat/my-change" });
    if (!this.opening && !this.removing) {
      this.prompt = TextareaState.new({ placeholder: "Describe the task. Claude starts on it in the new space.", rows: 5 });
      this.promptFocused = false;
      this.prompt.on("change", (_e, cx) => { this.error = ""; this.updateSlash(); cx.notify(); });
      this.prompt.on("submit", (e, cx) => { if (e?.secondary) this.go(cx); });
      this.prompt.on("paste_other", (_e, cx) => this.pasteImage(cx));
      this.prompt.on("focus", (_e, cx) => { this.promptFocused = true; cx.notify(); });
      this.prompt.on("blur", (_e, cx) => { this.promptFocused = false; cx.notify(); });
    }
    this.input.on("change", (_e, cx) => { this.text = this.input.value(); this.error = ""; this.at = 0; cx.notify(); });
    this.input.on("submit", (_e, cx) => this.go(cx));
    this.inputFocused = true;
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    this.handle = cx.focus_handle();
    this.handle.focus(); // the root is mounted from the first frame: keep the keyboard here while loading
    if (props()?.action !== "remove") this.input.focus();
    this.busy = false;
    this.error = "";
    this.repo = undefined; // undefined: looking, null: not in git
    this.dirty = false;
    this.unpushed = [];
    cx.spawn(async (cx) => {
      try {
        if (this.on) {
          let result;
          try { result = await exec("sh", ["-c", 'printf %s "$HOME"'], { on: this.on }); } catch {}
          if (!result || result.code !== 0 || !result.stdout.trim()) result = await exec("powershell.exe", ["-NoProfile", "-Command", "[Console]::Write($HOME)"], { on: this.on });
          if (result.code !== 0 || !result.stdout.trim()) throw new Error("Could not find the remote home folder.");
          this.userHome = result.stdout.trim().replace(/\\/g, "/");
        }
        if (!this.opening && props()?.action !== "remove") this.root = await root(this.userHome);
        this.folder = props()?.folder || place(this.space()) || this.userHome;
        // The checkout was deleted outside the dialog: git cannot start there, only the space is left to close.
        if (props().action === "remove" && (await exec("test", ["-d", this.folder], { on: this.on })).code !== 0) { this.gone = true; cx.notify(); return; }
        // The repo is set last: Enter does nothing until the warnings it consents to are known.
        let repo = await repoOf(this.folder, this.on);
        if (this.prompt && !this.on) {
          const raw = await readTextFile(DEFAULT_FILE());
          try { this.defaultRepo = raw ? JSON.parse(raw).repo ?? null : null; } catch { this.defaultRepo = null; }
          if (!repo && this.defaultRepo && (repo = await repoOf(this.defaultRepo, this.on))) this.folder = this.defaultRepo;
        }
        if (repo && this.prompt) this.skills = await skillsOf(repo.top, this.on);
        // New: the branch a new one starts from. Remove: the branch that goes with the worktree.
        if (repo && !this.opening) this.branch = (await git(repo.top, ["branch", "--show-current"], this.on)).out;
        if (repo && props().action === "remove") {
          this.changes = (await git(repo.top, ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false", "status", "--porcelain", "--untracked-files=all"], this.on)).out.split("\n").filter(Boolean);
          this.dirty = this.changes.length > 0;
          this.unpushed = (await submodules(repo.top, this.on)).unpushed;
          // Warn when the branch holds commits no remote has.
          this.branchUnpushed = Boolean(this.branch && (await git(repo.top, ["rev-list", "-n1", this.branch, "--not", "--remotes"], this.on)).out);
        }
        if (repo && this.opening) this.list = await checkouts(repo, this.on);
        this.repo = repo;
        cx.notify();
        // The list (and with it the filter input) only mounts once loading is
        // done, so the keyboard must move there now — a focus call made while
        // loading lands on nothing and the dialog stays keyboard-dead.
        this.handle.focus();
        if (props().action !== "remove") cx.timer.after(100, () => this.input.focus());
        if (props().branch) await this.work(cx);
      } catch (error) { this.repo = null; this.error = String(error); cx.notify(); }
    });
  }

  space() {
    const p = props() ?? {};
    return spaces().find((s) => s.id === p.space) ?? (p.folder ? { folder: p.folder, machine: p.machine ?? null, name: "" } : undefined);
  }

  close() {
    closeOverlay(props().overlay);
  }

  go(cx) {
    if (this.gone) {
      const id = this.space()?.id;
      this.close();
      if (id) run("space.close", { id, confirmed: true });
      return;
    }
    if (this.busy || !this.repo) return;
    cx.spawn(async (cx) => this.work(cx));
  }

  async work(cx) {
    const remove = props()?.action === "remove";
    if (this.busy || !this.repo || (remove && !this.repo.linked)) return;
    this.busy = true;
    this.error = "";
    cx.notify();
    try { this.error = remove ? await this.remove(cx) : await this.create(cx); }
    catch (error) { this.error = String(error); }
    this.busy = false;
    this.stage = "";
    if (!this.error) this.close();
    cx.notify();
  }

  // Pick another repo for the new worktree (local machine only).
  changeRepo(cx) {
    cx.spawn(async (cx) => {
      const dir = await pickFolder({ prompt: "Use this repository" });
      if (!dir) return;
      const repo = await repoOf(dir, this.on);
      if (!repo) this.error = `${tilde(dir, this.userHome)} is not in a git repository.`;
      else {
        this.error = "";
        this.folder = dir;
        this.branch = (await git(repo.top, ["branch", "--show-current"], this.on)).out;
        this.skills = await skillsOf(repo.top, this.on);
        this.repo = repo;
      }
      cx.notify();
    });
  }

  setDefault(cx) {
    cx.spawn(async (cx) => {
      try {
        await writeTextFile(DEFAULT_FILE(), JSON.stringify({ repo: this.repo.main }) + "\n", await readTextFile(DEFAULT_FILE()));
        this.defaultRepo = this.repo.main;
      } catch (error) { this.error = String(error.message ?? error); }
      cx.notify();
    });
  }

  // "/" at the cursor opens the skill list; the text after it filters the list.
  updateSlash() {
    const at = this.prompt.selected_range().end;
    const m = /(^|\s)\/([\w:.-]*)$/.exec(this.prompt.value().slice(0, at));
    this.slash = m ? { start: at - m[2].length - 1, end: at, q: m[2].toLowerCase() } : null;
    this.slashAt = 0;
  }

  slashMatches() {
    if (!this.slash || !this.skills) return [];
    const q = this.slash.q;
    return this.skills.filter((k) => k.name.toLowerCase().includes(q))
      .sort((a, b) => b.name.toLowerCase().startsWith(q) - a.name.toLowerCase().startsWith(q)).slice(0, 8);
  }

  pickSkill(k) {
    this.prompt.set_selected_range({ start: this.slash.start, end: this.slash.end });
    this.prompt.replace(`/${k.name} `);
    this.slash = null;
    this.prompt.focus();
  }

  ready() {
    return Boolean(this.text.trim() || this.prompt?.value().trim());
  }

  add(paths) {
    for (const path of paths) if (!this.files.includes(path)) this.files.push(path);
  }

  attach(cx) {
    cx.spawn(async (cx) => {
      try { this.add((await pickFiles({ prompt: "Attach", multiple: true })) ?? []); }
      catch (error) { this.error = String(error.message ?? error); }
      cx.notify();
    });
  }

  pasteImage(cx) {
    cx.spawn(async (cx) => {
      this.error = "";
      const dir = `${home()}/.herdr/attachments`;
      const file = `${dir}/paste-${Date.now().toString(36)}.png`;
      try {
        await exec("mkdir", ["-p", dir]);
        const saved = await exec("osascript", [...SAVE_CLIPBOARD_IMAGE, file]);
        if (saved.code !== 0) this.error = "The clipboard holds no image.";
        else if (saved.stdout.trim().endsWith(".tiff")) {
          const png = await exec("sips", ["-s", "format", "png", `${file}.tiff`, "--out", file]);
          await exec("rm", ["-f", `${file}.tiff`]);
          if (png.code !== 0) this.error = "Could not convert the clipboard image.";
          else this.add([file]);
        } else this.add([file]);
      } catch (error) { this.error = String(error.message ?? error); }
      cx.notify();
    });
  }

  async create(cx) {
    const task = this.prompt?.value().trim() ?? "";
    const has = async (name) => (await git(this.repo.main, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`], this.on)).ok;
    let branch = this.text.trim();
    let exists;
    if (branch) exists = await has(branch);
    else {
      if (!task) return "Type a name or a prompt.";
      this.stage = "naming…";
      cx.notify();
      const base = await nameFor(task);
      // A typed name that exists is checked out; a made name must not land on another task's branch.
      for (let n = 1; ; n++) {
        branch = n === 1 ? base : `${base}-${n}`;
        if (!(await has(branch))) break;
      }
      exists = false;
      this.stage = `creating ${branch}…`;
      cx.notify();
    }
    const path = `${this.root}/${this.repo.name}/${slug(branch)}`;
    const add = exists ? ["worktree", "add", path, branch] : ["worktree", "add", "-b", branch, path, "HEAD"];
    const r = await git(this.repo.top, add, this.on, 600_000);
    if (!r.ok) return r.err || "git worktree add failed.";
    const p = props();
    // Leave spaces unnamed so they follow the checkout folder and nest under the repo.
    const message = [task, this.files.length ? `Attached files:\n${this.files.map((file) => `- ${file}`).join("\n")}` : ""].filter(Boolean).join("\n\n");
    run("space.new", { folder: path, machine: this.on ?? "", tab: p.tab, ...(message ? { argv: p.argv ?? ["claude", "--dangerously-skip-permissions"], task: message } : { argv: p.argv }) });
    return "";
  }

  shown() {
    const f = this.text.trim().toLowerCase();
    return (this.list ?? []).filter((c) => !f || `${c.branch ?? ""} ${c.path}`.toLowerCase().includes(f));
  }

  open(c) {
    if (!c) return;
    this.close();
    const s = spaceOf(c.path, this.list, this.on, spaces(), panes());
    if (s) run("space.select", { id: s.id });
    else run("space.new", { folder: c.path, machine: this.on ?? "" });
  }

  async remove(cx) {
    const s = this.space();
    const status = await git(this.repo.top, ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain"], this.on);
    if (!status.ok) return status.err || "git status failed.";
    // git refuses a worktree with submodules unless forced, because their
    // history goes with it. The popup already showed what's at risk; only
    // risk that appeared since it opened gets one more warning.
    const { mods, unpushed } = await submodules(this.repo.top, this.on);
    const changed = (status.out && !this.dirty) || unpushed.some((name) => !this.unpushed.includes(name));
    this.dirty ||= status.out !== "";
    this.unpushed = [...new Set([...this.unpushed, ...unpushed])];
    if (changed) return "It changed since this opened. Remove again to delete it anyway.";
    const list = await git(this.repo.main, ["-c", "core.quotePath=false", "worktree", "list", "--porcelain"], this.on);
    if (!list.ok) return list.err || "git worktree list failed.";
    const checkout = list.out.split(/\n\n+/).map((record) => record.split("\n"))
      .find(([path]) => path === `worktree ${this.repo.top}`);
    const lock = checkout?.find((field) => field === "locked" || field.startsWith("locked "));
    if (lock) return lock === "locked" ? "This worktree is locked." : `This worktree is locked: ${lock.slice(7)}`;

    this.stage = "closing the space…";
    cx.notify();
    if (s?.id) {
      const tabs = new Set(s.tabs.map((tab) => tab.id));
      this.closingTerminals = new Set(panes().filter((p) => p.terminal && tabs.has(p.tab)).map((p) => p.terminal));
      run("space.close", { id: s.id, confirmed: true });
    }
    // Closing the space queues the kills. Wait for its programs to stop writing.
    const deadline = Date.now() + 10_000;
    while (this.closingTerminals?.size && terminals().some((t) => t.state === "live" && this.closingTerminals.has(t.address))) {
      if (Date.now() >= deadline) return "The space's terminals haven't stopped yet. Remove again to check.";
      await cx.sleep(50);
    }
    const force = this.dirty || mods.length > 0;
    if (!this.on) return this.removeInBackground(force);
    const r = await git(this.repo.main, ["worktree", "remove", ...(force ? ["--force"] : []), this.repo.top], this.on, 600_000);
    if (!r.ok) return r.err || "git worktree remove failed.";
    if (this.branch) {
      const d = await git(this.repo.main, ["branch", "-D", this.branch], this.on);
      if (!d.ok) return `Worktree removed, but branch ${this.branch} stays: ${d.err || "git branch -D failed."}`;
    }
    return "";
  }

  // A closed dialog stops its own code, so a detached shell does the slow delete and opens worktree-done to toast.
  async removeInBackground(force) {
    const out = `${home()}/.herdr/worktree-done/${Date.now().toString(36)}`;
    const r = await exec("sh", ["-c", REMOVE_IN_BACKGROUND, "sh", this.repo.main, this.repo.top, this.branch ?? "", force ? "1" : "", out, tilde(this.repo.top, this.userHome)]);
    return r.code === 0 ? "" : (r.stderr || "Could not start the removal.").trim();
  }

  key(e, cx) {
    const list = this.promptFocused ? this.slashMatches() : [];
    if (list.length && ["up", "down", "tab", "enter", "escape"].includes(e.key) && !e.modifiers?.platform) {
      const n = list.length;
      if (e.key === "escape") this.slash = null;
      else if (e.key === "up" || e.key === "down") this.slashAt = (this.slashAt + (e.key === "down" ? 1 : n - 1)) % n;
      else this.pickSkill(list[this.slashAt] ?? list[0]);
      cx.stop_propagation();
      return cx.notify();
    }
    if (e.key === "escape") return this.close();
    if (this.opening) {
      const n = this.shown().length;
      if (e.key === "enter") this.open(this.shown()[this.at]);
      else if ((e.key === "down" || e.key === "up") && n) this.at = (this.at + (e.key === "down" ? 1 : n - 1)) % n;
      else return;
      cx.stop_propagation();
      return cx.notify();
    }
    if (e.key === "enter" && this.removing) return this.go(cx);
    if (e.key === "tab" && this.prompt) {
      if (this.promptFocused) this.input.focus(); else this.prompt.focus();
      cx.stop_propagation();
    }
  }

  button(t, id, label, action, kind = "plain", disabled = false) {
    const tone = disabled ? "off" : kind;
    const bg = { primary: t.accent, danger: t.blocked + "1f", plain: t.raised, off: t.raised }[tone];
    return div().id(id).flex_none().h(32).px(16).flex().items_center().rounded(8).border_1().text_size(12.5).font_medium()
      .border_color(tone === "danger" ? t.blocked + "66" : tone === "primary" ? t.accent : t.border)
      .bg(bg)
      .text_color(tone === "primary" ? t.accent_foreground : tone === "danger" ? t.blocked : tone === "off" ? t.dim : t.foreground)
      .when(!disabled, (el) => el.cursor_pointer().hover((s) => (tone === "primary" ? s.opacity(0.9) : s.bg(tone === "danger" ? t.blocked + "33" : t.hover))))
      .on_click((e, cx) => { if (!disabled) action(e, cx); })
      .child(label);
  }

  chips(t) {
    const chip = (file, i) => h_flex().id(`file-${i}`).flex_none().h(24).pl(8).pr(4).gap(6).items_center().rounded(6).border_1().border_color(t.border).bg(t.raised).text_size(11.5).text_color(t.muted)
      .tooltip(file)
      .child(div().max_w(170).truncate().child(file.split("/").at(-1)))
      .child(div().id(`file-x-${i}`).w(16).h(16).flex().items_center().justify_center().rounded(8).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.files.splice(i, 1); cx.notify(); }).child("×"));
    return h_flex().flex_wrap().gap(6).children(this.files.map(chip));
  }

  header(t, icon, color, title, subtitle) {
    return h_flex().flex_none().gap(12).items_center()
      .child(div().flex_none().size(38).rounded(10).bg(color + "1f").text_color(color).flex().items_center().justify_center().child(svg(icon).size(18)))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().truncate().text_size(15).font_semibold().text_color(t.foreground).child(title))
        .when(Boolean(subtitle), (el) => el.child(div().truncate().text_size(12).text_color(t.muted).child(subtitle))));
  }

  // A tinted box with an icon: warnings, errors and "can't do that here".
  callout(t, lines, color = t.blocked) {
    return h_flex().flex_none().items_start().gap(10).px(12).py(10).rounded(8).border_1().border_color(color + "55").bg(color + "14")
      .child(svg(ICON.alert).flex_none().size(14).mt(1).text_color(color))
      .child(v_flex().flex_1().min_w(0).gap(4).text_size(12).text_color(t.foreground).children(lines.map((line) => div().child(line))));
  }

  label(t, text, hint) {
    return h_flex().flex_none().gap(6).items_center().text_size(11.5)
      .child(div().font_medium().text_color(t.muted).child(text))
      .when(Boolean(hint), (el) => el.child(div().text_color(t.dim).child(hint)));
  }

  // Footer hints as key caps: [["⌘↵", "create"], ["esc", "cancel"]].
  hints(t, pairs) {
    const cap = (k) => div().flex_none().h(18).px(5).flex().items_center().rounded(4).border_1().border_color(t.border).bg(t.raised).text_size(10.5).text_color(t.muted).child(k);
    return h_flex().flex_1().min_w(0).gap(10).items_center().text_size(11).text_color(t.dim)
      .children(pairs.map(([k, what]) => h_flex().flex_none().gap(5).items_center().child(cap(k)).child(what)));
  }

  footer(t, left, buttons) {
    return h_flex().flex_none().gap(8).items_center().px(20).py(12).border_t_1().border_color(t.border).child(left).children(buttons);
  }

  spinner(t, text) {
    return h_flex().flex_1().min_w(0).gap(8).items_center().text_size(11.5).text_color(t.muted)
      .child(div().flex_none().text_color(t.accent).frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90))
      .child(div().truncate().child(text));
  }

  renderOpen(t) {
    const r = this.repo;
    const rows = this.shown();
    const all = this.list ?? [];
    const spaceList = spaces();
    const paneList = panes();
    const row = (c, i) => {
      const on = i === this.at;
      const there = spaceOf(c.path, all, this.on, spaceList, paneList);
      return v_flex()
        .id(`wt-${i}`)
        .flex_none()
        .h(44)
        .px(10)
        .justify_center()
        .rounded(7)
        .cursor_pointer()
        .when(on, (el) => el.bg(t.selected))
        .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click(() => this.open(c))
        .child(
          h_flex()
            .gap(8)
            .items_center()
            .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(c.branch ?? "detached"))
            .when(c.main, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("main checkout")))
            .when(Boolean(there), (el) => el.child(div().flex_none().text_size(11).text_color(t.accent).child("open")))
            .when(!there && c.at > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(ago(c.at)))),
        )
        .child(div().truncate().text_size(11.5).text_color(t.dim).child(tilde(c.path, this.userHome ?? "")));
    };
    const count = rows.length === all.length ? `${all.length} checkouts` : `${rows.length}/${all.length} checkouts`;
    return v_flex()
      .id("worktree")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .size_full()
      .p(16)
      .gap(10)
      .bg(t.popover)
      .text_size(13)
      .child(h_flex().child(div().flex_1().font_semibold().text_color(t.foreground).child(`Open worktree${r ? ` of ${r.name}` : ""}`)).child(div().text_size(11).text_color(t.dim).child(r ? count : "")))
      .when(r === undefined || (r && this.list === undefined), (el) => el.child(div().text_color(t.muted).child("\u2026")))
      .when(r === null && !this.error, (el) => el.child(div().text_color(t.muted).child(`${this.folder ? tilde(this.folder, this.userHome ?? "") : "This folder"} is not in a git repository.`)))
      .when(Boolean(this.error), (el) => el.child(div().text_color(t.blocked).child(this.error)))
      .when(Boolean(r && this.list), (el) =>
        el
          .child(Input.new(this.input).h(32).px(10).items_center().rounded(6).border(1).border_color(this.inputFocused ? t.accent : t.input).bg(t.background).text_color(t.foreground))
          .child(
            div()
              .relative()
              .flex_1()
              .min_h(0)
              .child(
                v_flex()
                  .id("wt-list")
                  .size_full()
                  .overflow_y_scroll()
                  .children(rows.map(row))
                  .when(rows.length === 0, (el) => el.child(div().p(10).text_color(t.dim).child("No matching worktrees."))),
              )
              .child(Scrollbar.vertical("wt-list").absolute().inset_0()),
          ),
      )
      .child(h_flex().justify_end().text_size(11).text_color(t.dim).child("\u2191\u2193 choose \u00b7 \u21b5 open \u00b7 esc close"));
  }

  render(cx) {
    const t = theme();
    if (this.opening) return this.renderOpen(t);
    const remove = this.removing;
    const r = this.repo;
    const blocked = !this.gone && (!r || (remove && !r.linked));
    // Why there is nothing to do: still reading, not git, or the main checkout.
    const reason = this.gone
      ? `${tilde(this.folder, this.userHome)} is already deleted. Remove closes the space.`
      : r === null
      ? `${this.folder ? tilde(this.folder, this.userHome) : "This folder"} is not in a git repository.`
      : remove && r && !r.linked ? "This is the repository's main checkout, not a worktree." : "";
    const body = v_flex().id("wt-body").flex_1().min_h(0).overflow_y_scroll().px(20).pt(18).pb(14).gap(14)
      .child(remove ? this.removeHeader(t) : this.newHeader(t))
      .when(r === undefined && !this.error && !this.gone, (el) => el.child(this.spinner(t, "Reading the repository…")))
      .when(Boolean(reason) && !this.error, (el) => el.child(this.callout(t, [reason], t.dim)))
      .when(r === null && !remove && !this.gone && !this.on && Boolean(this.prompt), (el) => el.child(this.repoRow(t)))
      .when(!blocked && !this.gone, (el) => (remove ? this.removeBody(t, el) : this.newBody(t, el)))
      .when(Boolean(this.error), (el) => el.child(this.callout(t, [this.error])));
    const left = this.busy ? this.spinner(t, this.stage || "working…")
      : blocked ? div().flex_1()
      : this.gone ? this.hints(t, [["↵", "close the space"]])
      : remove ? this.hints(t, [["↵", "remove in the background"]])
      : this.hints(t, [["⌘↵", "create"], ["⇥", "next field"], ["esc", "cancel"]]);
    return v_flex()
      .id("worktree")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .when(!remove && !blocked && !this.on, (el) => el.on_drop((e, cx) => { this.add(e.paths); cx.notify(); }))
      .size_full()
      .bg(t.popover)
      .text_size(13)
      .child(body)
      .child(this.footer(t, left, [
        ...(!remove && !blocked && !this.on ? [this.button(t, "wt-attach", "Attach", (_e, cx) => this.attach(cx), "plain", this.busy)] : []),
        this.button(t, "wt-cancel", blocked ? "Close" : "Cancel", () => this.close()),
        ...(blocked ? [] : [remove
          ? this.button(t, "wt-go", "Remove", (_e, cx) => this.go(cx), "danger", this.busy)
          : this.button(t, "wt-go", "Create", (_e, cx) => this.go(cx), "primary", this.busy || !this.ready())]),
      ]));
  }

  newHeader(t) {
    const r = this.repo;
    const from = r ? (this.branch ? `from ${this.branch}` : "from detached HEAD") : "";
    return this.header(t, ICON.branch, t.accent, "New worktree", r ? `${r.name} · ${from}` : "");
  }

  newBody(t, el) {
    const field = (input, focused) => input.px(12).rounded(8).border_1().border_color(focused ? t.accent : t.input).bg(t.background).text_color(t.foreground);
    const name = this.text.trim();
    const where = name ? `${tilde(this.root, this.userHome)}/${this.repo.name}/${slug(name)}` : "Claude names the branch from the prompt";
    const matches = this.slashMatches();
    return el
      .when(!this.on, (el) => el.child(this.repoRow(t)))
      .child(v_flex().flex_none().gap(6)
        .child(this.label(t, "Branch", "new, or one that exists"))
        .child(field(Input.new(this.input), this.inputFocused).h(36).items_center()))
      .child(v_flex().flex_1().min_h(96).gap(6)
        .child(this.label(t, "Prompt", "optional · paste or drop images · / for skills"))
        .child(field(Textarea.new(this.prompt), this.promptFocused).flex_1().min_h(72).py(8)))
      .when(matches.length > 0, (el) => el.child(v_flex().flex_none().p(4).rounded(8).border_1().border_color(t.border).bg(t.raised)
        .children(matches.map((k, i) => h_flex().id(`wt-skill-${i}`).gap(8).px(8).py(4).rounded(6).items_center().cursor_pointer()
          .when(i === this.slashAt, (el) => el.bg(t.hover))
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.pickSkill(k); cx.notify(); })
          .child(div().flex_none().font_medium().text_color(t.foreground).child(`/${k.name}`))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(k.description))))))
      .when(this.files.length > 0, (el) => el.child(this.chips(t)))
      .child(h_flex().flex_none().gap(6).items_center().text_size(11.5).text_color(t.dim)
        .child(svg(ICON.folder).flex_none().size(12))
        .child(div().truncate().child(where)));
  }

  // Repository: name and folder, Change…, and Set as default (the repo New uses outside git).
  repoRow(t) {
    const r = this.repo;
    const isDefault = Boolean(r && this.defaultRepo === r.main);
    const link = (id, text, action) => div().id(id).flex_none().text_size(11.5).text_color(t.accent).cursor_pointer()
      .hover((s) => s.underline()).on_click((_e, cx) => action(cx)).child(text);
    return h_flex().flex_none().gap(8).items_center().min_w(0).text_size(12)
      .child(svg(ICON.folder).flex_none().size(12).text_color(t.dim))
      .child(div().flex_none().text_color(t.dim).child("Repository"))
      .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(r ? `${r.name} · ${tilde(r.main, this.userHome)}` : "none"))
      .child(link("wt-repo-change", "Change…", (cx) => this.changeRepo(cx)))
      .when(Boolean(r), (el) => el.child(isDefault
        ? div().flex_none().text_size(11.5).text_color(t.dim).child("Default")
        : link("wt-repo-default", "Set as default", (cx) => this.setDefault(cx))));
  }

  removeHeader(t) {
    const r = this.repo;
    return this.header(t, ICON.trash, t.blocked, "Remove worktree?", this.space()?.name || r?.top?.split("/").at(-1) || "");
  }

  // "Uncommitted changes will be lost · 3 files ▸": click to list them (git status letters).
  changedFiles(t) {
    const files = this.changes ?? [];
    const tone = (xy) => (xy === "??" || xy.includes("A") ? t.done : xy.includes("D") ? t.blocked : t.working);
    const file = (line, i) => {
      const path = line.slice(3), open = this.openFile === path;
      return v_flex().gap(4)
        .child(h_flex().id(`wt-file-${i}`).gap(8).items_center().min_w(0).text_size(11.5).rounded(4).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.toggleDiff(line, cx))
          .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).flex_none().size(10).text_color(t.dim))
          .child(div().flex_none().w(18).font_semibold().text_color(tone(line.slice(0, 2))).child(line.slice(0, 2) === "??" ? "U" : line.slice(0, 2).trim()))
          .child(div().flex_1().min_w(0).truncate().text_color(t.muted).tooltip(path).child(path)))
        .when(open, (el) => el.child(this.diffView(t, this.diffs.get(path))));
    };
    return v_flex().gap(6)
      .child(h_flex().id("wt-changes").gap(6).items_center().cursor_pointer().on_click((_e, cx) => { this.showChanges = !this.showChanges; cx.notify(); })
        .child(div().flex_1().child("Uncommitted changes will be lost."))
        .when(files.length > 0, (el) => el
          .child(div().flex_none().text_size(11.5).text_color(t.muted).child(`${files.length} file${files.length === 1 ? "" : "s"}`))
          .child(svg(`mods/workspace-chrome/chevron-${this.showChanges ? "down" : "right"}.svg`).flex_none().size(12).text_color(t.muted))))
      .when(Boolean(this.showChanges), (el) => el.child(v_flex().gap(3).pl(2).children(files.slice(0, 50).map(file))
        .when(files.length > 50, (el) => el.child(div().text_size(11.5).text_color(t.dim).child(`and ${files.length - 50} more`)))));
  }

  // One file's diff against HEAD; an untracked file shows whole, as added.
  toggleDiff(line, cx) {
    const path = line.slice(3);
    this.openFile = this.openFile === path ? null : path;
    cx.notify();
    if (!this.openFile || this.diffs.has(path)) return;
    cx.spawn(async (cx) => {
      const args = line.startsWith("??") ? ["diff", "--no-color", "--no-index", "--", "/dev/null", path] : ["diff", "--no-color", "HEAD", "--", path];
      const r = await git(this.repo.top, args, this.on);
      const lines = r.out.split("\n");
      const hunk = lines.findIndex((l) => l.startsWith("@@"));
      this.diffs.set(path, hunk < 0 ? [r.out ? "Binary or empty file." : r.err || "No changes."] : lines.slice(hunk));
      cx.notify();
    });
  }

  diffView(t, lines) {
    if (!lines) return this.spinner(t, "Reading the diff…");
    const color = (l) => (l.startsWith("@@") ? t.accent : l[0] === "+" ? t.ansi2 : l[0] === "-" ? t.ansi1 : t.muted);
    return v_flex().id("wt-diff").max_h(220).overflow_y_scroll().px(8).py(6).rounded(6).bg(t.background).font_family("Menlo").text_size(11)
      .children(lines.slice(0, 400).map((l) => div().whitespace_nowrap().text_color(color(l)).child(l || " ")))
      .when(lines.length > 400, (el) => el.child(div().text_color(t.dim).child(`… ${lines.length - 400} more lines`)));
  }

  removeBody(t, el) {
    const row = (icon, text, note) => h_flex().gap(8).items_center().min_w(0)
      .child(svg(icon).flex_none().size(13).text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(text))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(note));
    const risks = [
      ...(this.dirty ? [this.changedFiles(t)] : []),
      ...(this.branchUnpushed ? ["The branch has commits on no remote. They will be lost."] : []),
      ...(this.unpushed.length ? [`Submodule ${this.unpushed.join(", ")} has unpushed commits. They will be lost.`] : []),
    ];
    return el
      .child(v_flex().flex_none().gap(8).px(12).py(10).rounded(8).border_1().border_color(t.border).bg(t.raised)
        .child(row(ICON.folder, tilde(this.repo.top, this.userHome), "folder"))
        .when(Boolean(this.branch), (el) => el.child(row(ICON.branch, this.branch, "local branch"))))
      .when(risks.length > 0, (el) => el.child(this.callout(t, risks)));
  }
}
