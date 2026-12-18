#!/usr/bin/python3
"""Scheduled Claude Code prompts for the Herdr app, on macOS.

The panel (main.js) calls this file for every read and write. launchd holds one
job for each enabled automation and starts `run <name> scheduled` at each cron
time. Python 3.9 (the macOS system Python) runs this file.
"""

import json
import os
import plistlib
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timedelta
from itertools import product
from pathlib import Path

HOME = Path.home()
DATA = Path(os.environ.get("HERDR_AUTOMATIONS_HOME", HOME / ".config" / "herdr-automations"))
CONFIG = DATA / "automations.json"
HISTORY = DATA / "history.jsonl"
LOGS = DATA / "logs"
AGENTS = HOME / "Library" / "LaunchAgents"
LABEL = "local.herdr-automation."
APP_SETTINGS = HOME / ".config" / "herdr-app" / "settings.json"

NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")
PERMISSIONS = {
    "ask": [],
    "accept-edits": ["--permission-mode", "acceptEdits"],
    "bypass": ["--dangerously-skip-permissions"],
}
MAX_INTERVALS = 500
WAIT_SLICE = 60
# Claude shows its trust dialog in a folder it does not know and reports no
# status there. After this time with no work, the run fails with a pointer to it.
NEVER_STARTED = 120
# The Herdr app starts its agents with this argv: the interactive login shell
# gives claude the PATH of a normal terminal and stays open when claude exits.
SHELL_WRAP = ["/bin/zsh", "-lic", '"$@"; exec "$0" -li', "/bin/zsh"]


class Problem(Exception):
    """A message for the person: a bad entry or a run that cannot start."""


def now_iso():
    return datetime.now().astimezone().isoformat(timespec="seconds")


# ---- config ----

def load():
    if not CONFIG.exists():
        return {"paused": False, "automations": []}
    cfg = json.loads(CONFIG.read_text())
    cfg.setdefault("paused", False)
    cfg.setdefault("automations", [])
    return cfg


def save(cfg):
    DATA.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(DATA), prefix=".automations-")
    with os.fdopen(fd, "w") as f:
        json.dump(cfg, f, indent=2)
        f.write("\n")
    os.replace(tmp, CONFIG)


def find(cfg, name):
    return next((a for a in cfg["automations"] if a["name"] == name), None)


# ---- cron ----

FIELDS = [("Minute", 0, 59), ("Hour", 0, 23), ("Day", 1, 31), ("Month", 1, 12), ("Weekday", 0, 7)]


def parse_field(text, lo, hi, label):
    values = set()
    for part in text.split(","):
        m = re.fullmatch(r"(\*|\d+(?:-\d+)?)(?:/(\d+))?", part)
        if not m:
            raise Problem(f"cron: cannot read {label.lower()} field {text!r}")
        span, step = m.group(1), int(m.group(2) or 1)
        if step < 1:
            raise Problem(f"cron: a step of 0 in the {label.lower()} field")
        if span == "*":
            a, b = lo, hi
        elif "-" in span:
            a, b = (int(x) for x in span.split("-"))
        else:
            a = int(span)
            b = hi if m.group(2) else a
        if a < lo or b > hi or a > b:
            raise Problem(f"cron: {label.lower()} field {text!r} is outside {lo}-{hi}")
        values.update(range(a, b + 1, step))
    return values


def parse_cron(text):
    """Returns one set of values for each field, or None for an unrestricted field."""
    parts = str(text).split()
    if len(parts) != 5:
        raise Problem("cron: 5 fields are necessary: minute hour day month weekday")
    out = []
    for part, (label, lo, hi) in zip(parts, FIELDS):
        values = parse_field(part, lo, hi, label)
        if label == "Weekday":
            values = {v % 7 for v in values}
            full = len(values) == 7
        else:
            full = len(values) == hi - lo + 1
        out.append(None if full else values)
    if out[2] is not None and out[4] is not None:
        raise Problem("cron: set the day of the month or the weekday, not the two together")
    return out


def calendar_intervals(fields):
    keys = [label for (label, _, _), v in zip(FIELDS, fields) if v is not None]
    sets = [sorted(v) for v in fields if v is not None]
    count = 1
    for s in sets:
        count *= len(s)
    if count > MAX_INTERVALS:
        raise Problem(f"cron: {count} start times for launchd, the limit is {MAX_INTERVALS}. Use a simpler schedule.")
    return [dict(zip(keys, combo)) for combo in product(*sets)]


def next_runs(fields, count=3, start=None):
    minutes, hours, days, months, weekdays = fields
    minutes = sorted(minutes) if minutes is not None else range(60)
    hours = sorted(hours) if hours is not None else range(24)
    start = start or datetime.now()
    out = []
    day = start.replace(hour=0, minute=0, second=0, microsecond=0)
    for _ in range(366 * 5):
        # cron counts Sunday as 0, Python counts Monday as 0.
        ok = ((months is None or day.month in months) and (days is None or day.day in days)
              and (weekdays is None or (day.weekday() + 1) % 7 in weekdays))
        if ok:
            for h in hours:
                for m in minutes:
                    t = day.replace(hour=h, minute=m)
                    if t > start:
                        out.append(t.astimezone().isoformat(timespec="seconds"))
                        if len(out) == count:
                            return out
        day += timedelta(days=1)
    return out


# ---- launchd ----

def domain():
    return f"gui/{os.getuid()}"


def plist_path(name):
    return AGENTS / f"{LABEL}{name}.plist"


def clean_path():
    # A Claude Code session adds a guard folder for that session only.
    parts = [p for p in os.environ.get("PATH", "").split(os.pathsep) if p and "/.claude/rm-guard/" not in p]
    for extra in (str(HOME / ".local" / "bin"), "/opt/homebrew/bin", "/usr/bin", "/bin"):
        if extra not in parts:
            parts.append(extra)
    return os.pathsep.join(dict.fromkeys(parts))


def plist_for(a):
    return {
        "Label": LABEL + a["name"],
        "ProgramArguments": ["/usr/bin/python3", str(Path(__file__).resolve()), "run", a["name"], "scheduled"],
        "StartCalendarInterval": calendar_intervals(parse_cron(a["cron"])),
        "EnvironmentVariables": {"PATH": clean_path(), "HERDR_AUTOMATIONS_HOME": str(DATA)},
        "StandardOutPath": str(LOGS / f"{a['name']}.log"),
        "StandardErrorPath": str(LOGS / f"{a['name']}.log"),
        # The job only starts the detached runner, which must stay alive after the job ends.
        "AbandonProcessGroup": True,
    }


def launchctl(*args):
    return subprocess.run(["launchctl", *args], capture_output=True, text=True)


def loaded(name):
    return launchctl("print", f"{domain()}/{LABEL}{name}").returncode == 0


def unload(name):
    launchctl("bootout", f"{domain()}/{LABEL}{name}")
    plist_path(name).unlink(missing_ok=True)


def sync(cfg):
    """Makes launchd hold exactly the enabled automations. Returns the problems, by name."""
    LOGS.mkdir(parents=True, exist_ok=True)
    AGENTS.mkdir(parents=True, exist_ok=True)
    problems = {}
    want = {} if cfg["paused"] else {a["name"]: a for a in cfg["automations"] if not a.get("disabled")}
    for path in AGENTS.glob(LABEL + "*.plist"):
        name = path.name[len(LABEL):-len(".plist")]
        if name not in want:
            unload(name)
    for name, a in want.items():
        try:
            content = plistlib.dumps(plist_for(a))
        except Problem as e:
            problems[name] = str(e)
            unload(name)
            continue
        path = plist_path(name)
        if path.exists() and path.read_bytes() == content and loaded(name):
            continue
        launchctl("bootout", f"{domain()}/{LABEL}{name}")
        path.write_bytes(content)
        for _ in range(5):
            r = launchctl("bootstrap", domain(), str(path))
            if r.returncode == 0:
                break
            # bootout is asynchronous: bootstrap fails until the old job is gone.
            time.sleep(0.4)
        else:
            problems[name] = f"launchd refused the job: {r.stderr.strip() or r.stdout.strip()}"
    return problems


# ---- history ----

def record(**event):
    DATA.mkdir(parents=True, exist_ok=True)
    with open(HISTORY, "a") as f:
        f.write(json.dumps(event) + "\n")


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except (OSError, TypeError):
        return False


def runs():
    """Every run, the newest first, from the start, end and seen events."""
    by_id, seen_all = {}, ""
    if HISTORY.exists():
        for line in HISTORY.read_text().splitlines():
            try:
                e = json.loads(line)
            except ValueError:
                continue
            kind = e.pop("event", None)
            if kind == "seen_all":
                seen_all = max(seen_all, e["at"])
                continue
            r = by_id.setdefault(e["run_id"], {"run_id": e["run_id"], "seen": False})
            if kind == "seen":
                r["seen"] = True
            elif kind == "start":
                r.update(e, status="running", started=e["at"])
            elif kind == "end":
                r.update(e)
    out = []
    for r in by_id.values():
        if "status" not in r:
            continue
        if r["status"] == "running" and not alive(r.get("pid")):
            r.update(status="failed", error="The runner stopped before the run ended.")
        if r["at"] <= seen_all:
            r["seen"] = True
        out.append(r)
    out.sort(key=lambda r: r["at"], reverse=True)
    return out


# ---- a run ----

def tool(name):
    return shutil.which(name) or str(HOME / ".local" / "bin" / name)


def hc(*args, timeout=None):
    r = subprocess.run([tool("hc"), *args], capture_output=True, text=True, timeout=timeout)
    try:
        return r.returncode, json.loads(r.stdout)
    except ValueError:
        return r.returncode or 1, {"text": (r.stderr or r.stdout).strip()}


def terminal(address):
    code, t = hc("get", address, "--json")
    return None if code != 0 else t.get("terminal", t)


def git(repo, *args):
    r = subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True)
    if r.returncode != 0:
        raise Problem((r.stderr or r.stdout).strip().splitlines()[-1] if (r.stderr or r.stdout).strip() else "git failed")
    return r.stdout.strip()


def worktrees_dir():
    try:
        d = json.loads(APP_SETTINGS.read_text()).get("worktrees", {}).get("directory")
    except (OSError, ValueError):
        d = None
    return Path(os.path.expanduser(d)) if d else HOME / ".herdr" / "worktrees"


def provision(a, stamp):
    """Returns (cwd, branch). A worktree goes where the app's New worktree puts one,
    so the app nests the new space below the space of its repo."""
    if a["workspace"] == "root":
        return a["repo"], None
    main = Path(git(a["repo"], "rev-parse", "--path-format=absolute", "--git-common-dir")).parent
    branch = f"auto/{a['name']}-{stamp}"
    path = worktrees_dir() / main.name / re.sub(r"[^A-Za-z0-9._-]+", "-", branch).strip("-")
    git(a["repo"], "worktree", "add", "-b", branch, str(path), a.get("base") or "HEAD")
    return str(path), branch


def claude_argv(a):
    argv = ["claude", *PERMISSIONS[a.get("permissions", "ask")]]
    if a.get("model"):
        argv += ["--model", a["model"]]
    return SHELL_WRAP + argv + [a["prompt"]]


def start(a, cwd):
    labels = {"herdr.space": "sp" + secrets.token_hex(16), "herdr.tab": "tb" + secrets.token_hex(16), "automation": a["name"]}
    args = ["run", "--bg", "--keep", "--no-parent", "--json", "--cwd", cwd]
    for k, v in labels.items():
        args += ["--label", f"{k}={v}"]
    code, out = hc(*args, "--", *claude_argv(a))
    if code != 0 or not out.get("address"):
        raise Problem(f"hc run failed: {out.get('text') or out}")
    return out["address"]


def wait(address, timeout_s):
    """Returns (status, error). Claude counts a turn when it starts to work, so a
    done or idle status counts only after a turn or a working status."""
    began = time.time()
    deadline = began + timeout_s
    turn, worked = 0, False
    while True:
        remaining = deadline - time.time()
        if remaining <= 0:
            return "failed", f"Claude was still working after {timeout_s // 60} minutes. The terminal stays open."
        slice_s = int(max(1, min(WAIT_SLICE, remaining)))
        code, w = hc("wait", address, "--json", "--timeout", str(slice_s), timeout=slice_s + 30)
        if "reason" not in w:
            # The terminal is gone: the person closed the space of the run.
            return "cancelled", None
        turn = max(turn, w.get("turn") or 0)
        status = w.get("status")
        worked = worked or status in ("working", "blocked")
        if w["reason"] == "exit":
            t = terminal(address)
            if not t or t.get("reason") == "killed":
                return "cancelled", None
            return "failed", f"The terminal exited with code {t.get('exit_code')} before Claude finished."
        if w["reason"] == "status":
            if status == "error":
                return "failed", "Claude reported an error."
            if status in ("done", "idle") and (turn > 0 or worked):
                return "done", None
        if turn == 0 and not worked and time.time() - began > NEVER_STARTED:
            t = terminal(address) or {}
            if ((t.get("status") or {}).get("state")) not in ("working", "blocked"):
                return "failed", f"Claude never started to work. Open {address} and look for a dialog (trust this folder?)."
        if w.get("ended"):
            # blocked, or idle before the prompt landed: hc answers at once.
            time.sleep(2)


def fire(name, trigger):
    cfg = load()
    a = find(cfg, name)
    if not a:
        return
    if trigger == "scheduled" and (cfg["paused"] or a.get("disabled")):
        return
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    run_id = f"{name}-{stamp}"
    base = {"run_id": run_id, "automation": name, "trigger": trigger}
    if any(r["automation"] == name and r["status"] == "running" for r in runs()):
        record(event="end", status="skipped", at=now_iso(), error="The previous run is still working.", **base)
        return
    began = time.time()
    try:
        cwd, branch = provision(a, stamp)
        address = start(a, cwd)
    except (Problem, OSError, subprocess.SubprocessError) as e:
        record(event="end", status="failed", at=now_iso(), error=str(e), **base)
        return
    record(event="start", at=now_iso(), pid=os.getpid(), terminal=address, cwd=cwd, branch=branch, **base)
    try:
        status, error = wait(address, int(a.get("timeout_minutes", 60)) * 60)
    except Exception as e:  # a run must always get its end record
        status, error = "failed", f"The runner failed: {e}"
    record(event="end", status=status, at=now_iso(), seconds=int(time.time() - began), error=error, **base)


def detach(name, trigger):
    """Starts the runner in its own session, so the launchd job or the panel's call ends at once."""
    LOGS.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ, PATH=clean_path())
    with open(LOGS / f"{name}.log", "a") as log:
        subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "fire", name, trigger],
                         stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True, env=env)


# ---- commands for the panel ----

def validate(entry, cfg, original):
    a = {
        "name": str(entry.get("name", "")).strip(),
        "cron": " ".join(str(entry.get("cron", "")).split()),
        "repo": os.path.expanduser(str(entry.get("repo", "")).strip()),
        "workspace": entry.get("workspace", "worktree"),
        "base": str(entry.get("base", "")).strip(),
        "model": str(entry.get("model", "")).strip(),
        "permissions": entry.get("permissions", "ask"),
        "prompt": str(entry.get("prompt", "")).strip(),
        "disabled": bool(entry.get("disabled", False)),
    }
    if not NAME_RE.match(a["name"]):
        raise Problem("Name: lowercase letters, digits and dashes, 40 characters maximum.")
    if a["name"] != original and find(cfg, a["name"]):
        raise Problem(f"An automation with the name {a['name']} exists.")
    fields = parse_cron(a["cron"])
    calendar_intervals(fields)
    if not a["repo"]:
        raise Problem("Choose the repository.")
    if not os.path.isdir(a["repo"]):
        raise Problem(f"{a['repo']} is not a folder.")
    if a["workspace"] not in ("worktree", "root"):
        raise Problem("Runs in: worktree or root.")
    if a["workspace"] == "worktree":
        try:
            git(a["repo"], "rev-parse", "--git-dir")
        except Problem:
            raise Problem(f"{a['repo']} is not a git repository. Use Repo root, or choose a repository.")
        if a["base"]:
            try:
                git(a["repo"], "rev-parse", "--verify", "--quiet", a["base"] + "^{commit}")
            except Problem:
                raise Problem(f"Base: {a['base']} is not a commit in this repository.")
    else:
        a["base"] = ""
    if a["permissions"] not in PERMISSIONS:
        raise Problem("Permissions: ask, accept-edits or bypass.")
    if not a["prompt"]:
        raise Problem("Write the prompt.")
    if a["prompt"].startswith("-"):
        raise Problem("The prompt cannot start with a dash: claude reads it as an option.")
    try:
        a["timeout_minutes"] = int(entry.get("timeout_minutes", 60))
    except (TypeError, ValueError):
        raise Problem("Timeout: a number of minutes.")
    if not 1 <= a["timeout_minutes"] <= 1440:
        raise Problem("Timeout: 1 to 1440 minutes.")
    return a, fields


def cmd_ls():
    cfg = load()
    # The panel watches this folder, so it must exist before the first automation.
    DATA.mkdir(parents=True, exist_ok=True)
    all_runs = runs()
    out = []
    for a in cfg["automations"]:
        item = dict(a)
        try:
            item["next"] = (next_runs(parse_cron(a["cron"]), 1) or [None])[0]
        except Problem as e:
            item["next"], item["problem"] = None, str(e)
        active = not cfg["paused"] and not a.get("disabled")
        if active and not item.get("problem") and not loaded(a["name"]):
            item["problem"] = "launchd does not hold this automation. Save it again."
        item["last"] = next((r for r in all_runs if r["automation"] == a["name"] and r["status"] != "skipped"), None)
        out.append(item)
    return {"paused": cfg["paused"], "automations": out, "runs": all_runs[:200], "dir": str(DATA)}


def cmd_put(args):
    original = args[args.index("--original") + 1] if "--original" in args else None
    entry = json.loads(args[args.index("--entry") + 1])
    cfg = load()
    try:
        a, fields = validate(entry, cfg, original)
    except Problem as e:
        return {"problem": str(e)}
    if "--dry-run" in args:
        return {"next": next_runs(fields)}
    old = find(cfg, original) if original else None
    if old:
        a["disabled"] = old.get("disabled", False)
        cfg["automations"][cfg["automations"].index(old)] = a
        if original != a["name"]:
            unload(original)
    else:
        cfg["automations"].append(a)
    save(cfg)
    problems = sync(cfg)
    return {"problem": problems[a["name"]]} if a["name"] in problems else {"next": next_runs(fields)}


def cmd_toggle(args, disabled):
    cfg = load()
    if args[0] == "--all":
        cfg["paused"] = disabled
    else:
        a = find(cfg, args[0])
        if not a:
            raise Problem(f"No automation with the name {args[0]}.")
        a["disabled"] = disabled
    save(cfg)
    return {"problems": sync(cfg)}


def main(argv):
    cmd, args = (argv[0] if argv else "ls"), argv[1:]
    if cmd == "fire":
        fire(args[0], args[1] if len(args) > 1 else "manual")
        return
    if cmd == "ls":
        out = cmd_ls()
    elif cmd == "put":
        out = cmd_put(args)
    elif cmd == "rm":
        cfg = load()
        cfg["automations"] = [a for a in cfg["automations"] if a["name"] != args[0]]
        save(cfg)
        unload(args[0])
        out = {}
    elif cmd == "pause":
        out = cmd_toggle(args, True)
    elif cmd == "resume":
        out = cmd_toggle(args, False)
    elif cmd == "run":
        if not find(load(), args[0]):
            raise Problem(f"No automation with the name {args[0]}.")
        detach(args[0], args[1] if len(args) > 1 else "manual")
        out = {}
    elif cmd == "seen":
        if args[0] == "--all":
            record(event="seen_all", at=now_iso())
        else:
            record(event="seen", run_id=args[0])
        out = {}
    elif cmd == "sync":
        out = {"problems": sync(load())}
    else:
        raise Problem(f"Unknown command {cmd}.")
    print(json.dumps(out))


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Problem as e:
        print(str(e), file=sys.stderr)
        sys.exit(1)
