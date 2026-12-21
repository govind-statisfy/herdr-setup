# Herdr setup

This repository holds one Herdr desktop setup: a layout, 18 mods, the key bindings, and one program entry.
The folders have the same structure as the Herdr home folder, `~/.config/herdr-app`.

The setup was built and measured on `herdr-app` 0.1.21 and `hc` 0.1.23, on macOS.

## Contents

| Path | What it is |
| --- | --- |
| `layouts/main-govind.json` | The layout. It is a clone of the shipped `main` layout, version 0.1.21. |
| `mods/` | The 19 mods that Herdr does not ship. The layout and the keys use them. |
| `keys.json` | All key bindings, with the keys of the mods. |
| `programs.json` | One program for the New menu: Claude Code with `--dangerously-skip-permissions`. |
| `claude-resume/` | A Claude Code hook and a zsh file. A Claude session in a lost terminal comes back after a restart. |

The repository does not hold the shipped mods (`sheet-side`, `sheet-pane`, `changes`, and others). Each Herdr install has them.

The repository does not hold `gpui-kit.d.ts`. Herdr keeps one copy of this type file in its home folder.
Copy it into a mod folder if your editor must check the types of that mod.

## Requirements

- macOS. The `automations` mod and the system rows of `side-govind` do not work on other systems.
- `herdr-app` 0.1.21 or later, and `hc`.
- Claude Code (`claude`) on the `PATH` of a login shell.
- `gh`, signed in with `gh auth login`. The `ci` and `pr` mods use it.
- `git` and `rg` (ripgrep). The search, the file list, and the Git mods use them.
- `/usr/bin/python3`, the macOS system Python (3.9). The `automations` mod uses it.
- `node`. The `shot-preview` hook uses it.

## Install

The quickest procedure: give the URL of this repository to an agent in Herdr and tell it to add the layout.
Herdr's own instructions (`~/.config/herdr-app/AGENTS.md`, section "Layouts and mods other people made") tell the agent what to do.

The manual procedure:

1. Clone this repository.
2. Copy each folder in `mods/` to `~/.config/herdr-app/mods/`. Do not replace a folder that exists.
3. Copy `layouts/main-govind.json` to `~/.config/herdr-app/layouts/`.
4. Merge `keys.json` into your `~/.config/herdr-app/keys.json`. Do not replace a key that you use.
5. Merge `programs.json` into your `~/.config/herdr-app/programs.json`, if you want that program.
6. Run `herdr-app check <mod folder>` for each mod that you copied.
7. Run `herdr-app do layout.switch '{"name":"main-govind"}'`.
8. Run `herdr-app status` and make sure that it shows no errors.

```bash
H=~/.config/herdr-app
cp -Rn mods/* "$H/mods/"
cp -n layouts/main-govind.json "$H/layouts/"
for m in mods/*; do herdr-app check "$H/mods/$(basename "$m")"; done
herdr-app do layout.switch '{"name":"main-govind"}'
```

Your own layout does not change. `cmd-shift-l` goes to the next layout.

If you change a mod name, change it in three places: the folder, the `mod` values in the layout, and the paths in the mod.
`side-govind` has its own name in three `openOverlay` calls (`main.js`, `spaces.js`, `system.js`).
`side-govind`, `new-menu-govind`, and `tabs-names` open `worktree-govind` and `new-menu-govind` by name.
`tabs-names` looks for the folders `file-editor`, `ci`, and `pr` by name.

### The `shot-preview` hook

`shot-preview` shows nothing until Claude Code runs its hook. Add this entry to `~/.claude/settings.json`:

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Read|Bash|Write|Edit|NotebookEdit|Artifact|mcp__.*",
        "hooks": [
          { "type": "command", "command": "node ~/.config/herdr-app/mods/shot-preview/hook/shot-preview.mjs" }
        ]
      }
    ]
  }
}
```

### Resume Claude sessions after a restart

When the core loses a terminal (crash, reboot, logout), Herdr gives it a shell in its last folder and does not run the old program again.
`claude-resume/` makes that shell resume the Claude session with `claude --resume <id> --dangerously-skip-permissions`.

- `hook.sh start` writes the resume command to `~/.herdr/resume/<terminal>` when a session starts.
- `hook.sh end` removes the file when a person exits Claude (`/exit`, Ctrl-D). A signal keeps the file.
- `resume.zsh` runs the command once in the shell that replaces a lost terminal, and removes the file.

1. Copy `claude-resume/` to `~/.config/herdr-app/claude-resume/`.
2. Add this line to the end of `~/.zshrc`:

   ```bash
   source ~/.config/herdr-app/claude-resume/resume.zsh
   ```

3. Add these entries to the `hooks` of `~/.claude/settings.json`:

   ```json
   "SessionStart": [{ "hooks": [{ "type": "command", "command": "~/.config/herdr-app/claude-resume/hook.sh start" }] }],
   "SessionEnd": [{ "hooks": [{ "type": "command", "command": "~/.config/herdr-app/claude-resume/hook.sh end" }] }]
   ```

Sessions that started before the hook have no file and come back as a plain shell.

## The layout

`main-govind` has a sidebar on the left and the work area on the right.

```
+--------------------+-----------------------------------------------+
| sidebar top        | tabs + toolbar (tabs-names)   | back, forward |
+--------------------+-------------------------------+---------------+
| spaces             |                               |               |
| (side-govind)      |  panes of the active tab      |  side panel   |
+--------------------+  (headers: sheet-pane)        |  (one of 4)   |
| agents             |                               |               |
| (mark-agents-      |                               |               |
|  unread)           |                               |               |
+--------------------+                               |               |
| system rows        |                               |               |
| (side-govind)      |                               |               |
+--------------------+                               |               |
| sidebar foot       |                               |               |
+--------------------+-------------------------------+---------------+
```

| Region | Size | Mod |
| --- | --- | --- |
| Sidebar | 268 px, limits 44 to 480 | |
| Sidebar top | 46 px | `sheet-side`, part `top` (shipped) |
| Spaces | half of the free height, minimum 90 px | `side-govind`, part `spaces` |
| Agents | half of the free height, minimum 90 px | `mark-agents-unread` |
| System rows | 88 px | `side-govind`, part `system` |
| Sidebar foot | 32 px | `sheet-side`, part `foot` (shipped) |
| Tab row | 46 px | `tabs-names`, then 76 px for `back-and-forward` |
| Panes | the remaining area | pane headers from `sheet-pane` (shipped), 32 px |
| Side panel | 368 px, limits 280 to 900, hidden at the start | a stack, see below |

The side panel is a stack with four children. Only one shows at a time.

| Child | Mod |
| --- | --- |
| `files` | `file-explorer` |
| `changes` | `changes` (shipped) |
| `search` | `project-search` |
| `automations` | `automations` |

The layout also has a `project-search` block of 0 px height. It holds the search keys when the panel is hidden.
`editor-links` is the link handler of the layout.

The layout options are: pane gaps (off, 4, 8, 12), sidebar button (fold to rail, hide), space marks (color, letter), and helpers (show, folded).

## The mods

### Mods written for this setup

#### `automations`

Scheduled Claude Code prompts. The mod has no daemon: launchd holds one job for each enabled automation.

- `main.js` is the side panel. It calls `auto.py` for each read and each write.
- `auto.py` is the runner and the command-line tool. It uses only the Python standard library.
- The data folder is `~/.config/herdr-automations/`: `automations.json`, `history.jsonl`, and `logs/<name>.log`. `HERDR_AUTOMATIONS_HOME` selects a different folder.
- The launchd files are `~/Library/LaunchAgents/local.herdr-automation.<name>.plist`.

An automation has these fields:

| Field | Values |
| --- | --- |
| Name | Lowercase letters, digits, and dashes. 40 characters maximum. |
| Schedule | A cron expression with 5 fields. The panel has presets: hourly, every morning, weekdays 9:00, Mondays 9:00, Fridays 17:00. |
| Repository | A folder. |
| Runs in | `worktree` (a new worktree on a new branch `auto/<name>-<time>`) or `root` (the repository folder). |
| Base | The commit for the new branch. The default is `HEAD`. |
| Model | Default, Opus, Sonnet, or Haiku. |
| Permissions | `ask`, `accept-edits`, or `bypass`. |
| Prompt | The text for Claude. It cannot start with a dash. |
| Timeout | 1 to 1440 minutes. The default is 60. |

How a run works:

1. launchd starts `auto.py run <name> scheduled` at each cron time.
2. That command starts a detached `auto.py fire` process and stops.
3. `fire` makes the worktree, if the automation uses one. The worktree goes below `~/.herdr/worktrees/<repo>/`, or below the folder in the app setting `worktrees.directory`.
4. `fire` starts Claude with `hc run --bg --keep --no-parent`. The app shows the terminal as a new space.
5. `fire` waits with `hc wait` and writes the result to `history.jsonl`.

A run has one of these results: `done`, `failed`, `cancelled`, or `skipped`.
A run is `skipped` when the previous run of the same automation is not complete.
A run is `cancelled` when you close its space.
The panel shows a toast for each run that fails.

Limits:

- A cron expression cannot set the day of the month and the weekday together.
- A cron expression cannot make more than 500 start times for launchd.
- In a folder that Claude does not trust, Claude shows a dialog and does no work. The run fails after 120 seconds with a pointer to the terminal. Trust applies to the full repository, so worktrees of a trusted repository do not ask.

Commands:

```bash
A=~/.config/herdr-app/mods/automations/auto.py
/usr/bin/python3 $A ls              # all automations and the last 200 runs, as JSON
/usr/bin/python3 $A run <name>      # start a run now
/usr/bin/python3 $A pause <name>    # or: pause --all
/usr/bin/python3 $A resume <name>   # or: resume --all
/usr/bin/python3 $A rm <name>
/usr/bin/python3 $A sync            # make launchd agree with automations.json
```

To remove the mod:

1. Run `auto.py pause --all`. This removes all launchd jobs.
2. Delete `mods/automations/` and `~/.config/herdr-automations/`.
3. Delete the `automations` block from the layout.
4. Delete the `automations` lines from `mods/tabs-names/main.js`.

#### `ci`

GitHub Actions for the space of the tab. The mod opens as a tab, not as a panel.

- **Runs** shows the runs of the branch of the space, or of all branches. You can filter by text and by status.
- A run shows its jobs and the failed lines of the log.
- A run has the buttons Rerun failed jobs, Rerun all jobs, and Cancel run.
- **Dispatch** shows the workflows that have `workflow_dispatch`, with a form for the inputs and a Run workflow button.
- Each button that writes needs two clicks. The first click arms the button for 10 seconds.
- The mod asks GitHub only while its tab shows: each 10 seconds while a run is active, each 60 seconds if not.
- The repository and the branch come from the first terminal of the space.

Props open the tab at one place: `{ run }`, `{ run, job }`, or `{ tab: "dispatch", workflow }`.
`model.js` holds the pure logic. `gh.js` calls the `gh` CLI. The mod keeps no credential.

#### `pr`

The pull requests of the repository of the space. The mod opens as a tab.

- The list shows the open queue (100 maximum) or the last closed pull requests (50 maximum), with labels and review state.
- You can filter the list by text, author, and label.
- One pull request has three views: conversation, checks, and changes.
- A check opens its run in the `ci` mod.
- The buttons Mark ready and Convert to draft need two clicks.
- The list loads each 60 seconds and one pull request each 30 seconds, only while the tab shows. One list query takes approximately 5.6 seconds for 67 pull requests.

Props `{ number }` open one pull request. `{ number, view }` opens it at `checks` or `changes`.
Run the tests of the pure logic with `node --test mods/pr/model.test.mjs`.

#### `side-govind`

A clone of the shipped `sheet-side` (0.1.21). Herdr replaces shipped mods at each start, so all changes are in the clone.

Part `spaces`:

- Each space shows the memory of its programs. The figure is the memory footprint from `top`, added over the process trees of the terminals of the space.
- A space that holds less than 5 % of the machine memory shows no figure. A space that holds 25 % or more has the warning color.
- The sidebar shows no figures when it is narrower than 210 px.
- A worktree row has a plug when a program whose folder is in the worktree listens on a TCP port (`stats.js`, one `lsof` each 5 seconds while Herdr is the front app). Ports from 49152 do not count: Claude Code listens on one of them. A plug with a number shows how many programs listen.
- Move the pointer onto the plug to open a popup with each program, its ports, and Kill. Kill all shows when there is more than one program. Kill sends SIGTERM.
- A worktree row has a cross. The cross opens the Remove worktree dialog of `worktree-govind`.
- The menu of a space opens the New worktree and Open worktree dialogs of `worktree-govind`.

Part `system`:

- Four rows: CPU, memory (the bar has the color of the kernel memory pressure, the value is the swap), free disk, and the app that holds the most memory.
- An alert, such as a low battery, replaces the fourth row.
- A click opens a popup with the detail.

`sample.js` holds one `top` result for the two parts. One `top` run uses approximately 0.85 seconds of CPU.
The mod reads the memory each 30 seconds, and only while Herdr is the front app.

The clone also has a gcloud login button for the `top` part. This layout uses the shipped `sheet-side` for that part, so the button does not show.

#### `worktree-govind`

A clone of the shipped `worktree` (0.1.21). It holds the New worktree, Open worktree, and Remove worktree dialogs.

New worktree:

- The dialog is modal, 540 by 440 px. It has a branch name field and a prompt field for Claude. Under the fields, it shows the folder of the new checkout.
- You give a name, a prompt, or the two together. The Create button stays off until one of them has text.
- With a prompt, the new space starts Claude with `--dangerously-skip-permissions` and the prompt as its first message.
- With a prompt and no name, Claude (model Haiku, no tools) makes the branch name: a prefix `feat/`, `fix/`, or `chore/`, then 2 to 5 words. The first words of the prompt make the name if Claude does not answer.
- A name that you type and that exists is checked out. A name that Claude makes gets a number at its end if the branch exists.
- You can attach files with the Attach files button, with a drop on the dialog, or with a paste of an image from the clipboard. The dialog adds the paths to the prompt as a list.
- A pasted image goes to `~/.herdr/attachments/` as a PNG file.
- The attach functions work only for a repository on this computer.
- `cmd-enter` creates the worktree, `enter` makes a new line in the prompt, `tab` goes to the other field, and `escape` cancels.

Remove worktree:

- The dialog is 600 by 460 px. It shows the folder and the local branch, a Cancel button, and a red Remove button.
- The removal also deletes the local branch (`git branch -D`).
- Warnings show in a red box: uncommitted changes, branch commits that are on no remote, and submodule commits that are not pushed.
- Click "Uncommitted changes" to see the list of changed files. Click a file to see its diff in the dialog (`git diff HEAD`; an untracked file shows as added).
- `enter` also removes the worktree.
- If the folder of the worktree is already deleted, the dialog says so, and Remove closes the space.
- If the worktree changed after the dialog opened, the first Remove gives a warning. A second Remove deletes the worktree.
- On this computer, Remove closes the space and the dialog at once. A detached shell runs `git worktree remove` and `git branch -D`. When it ends, it writes the result to `~/.herdr/worktree-done/` and opens `worktree-done`, which shows the result as a notification. (A mod that closes stops its own code, so the dialog cannot wait.) On a remote machine, the dialog waits for git.

Open worktree is the same as the shipped dialog, 560 by 480 px.

#### `new-menu-govind`

A clone of the shipped `new-menu` (0.1.21). Its rows New worktree and Open worktree open the dialogs of `worktree-govind`.
The New tab button of `tabs-names` opens this menu.

### Claude usage

The setup has no mod for the Claude usage limits. The Claude Code status line shows the 5-hour and 7-day limit use.
The status line is the best place for these figures: it is directly below the Claude prompt box, where you look while you work.

The status line is a Claude Code setting (`statusLine` in `~/.claude/settings.json`), not a part of Herdr.
This repository does not hold a status line script.

### Shipped mods with changes

#### `tabs-names`

A clone of the shipped `sheet-tabs`. The comments that start with `names:` mark each change.

- The toolbar has buttons with icons only. A tooltip gives the name of each button.
- The buttons are: Editor, Files, Search, Git or Changes, Automations, CI runs, and Pull requests.
- The CI runs and Pull requests buttons select the `ci` or `pr` tab of the space, or open one.
- The Editor, CI runs, and Pull requests buttons show only when the folders `file-editor`, `ci`, and `pr` exist.
- A tab that you drag is dimmed, and a mark shows where it will land. Escape stops the drag.
- When the shared value `names.hidden` is on, each tab shows a made-up name (`alias.js`). Use this for screenshots.
- The commands `tabs-names.toggle-editor` and `tabs-names.toggle-git` have keys in `keys.json`.

#### `mark-agents-unread`

A clone of the shipped `agents` (0.1.16). It adds the command Mark Agent Unread / Read.
An idle agent that you mark as unread shows as done until you open it again.
The menu of an agent in a linked worktree has Remove worktree. It opens the dialog of `worktree-govind`.

#### `worktree-done`

A popup of 1 by 1 px that has no frame. The background removal of `worktree-govind` opens it with `herdr-app do mod.open --name worktree-done`. It shows each result file in `~/.herdr/worktree-done/` as a notification, deletes the file, and closes.

#### `file-explorer`

A clone of the shipped `files` (0.1.16). It adds file type icons, a context menu (diff, external apps, rename, duplicate, Trash, new file, new folder), drag to move, drop from Finder, and undo (`cmd-z`).
A click on a file opens it in `file-editor`.

### Mods from other authors

| Mod | Function | Key |
| --- | --- | --- |
| `file-editor` | A text editor pane with one strip of files for each tab, find and replace, and Markdown, CSV, SVG, and HTML preview. | `cmd-shift-e` |
| `project-search` | Search and replace in all files of the project, with ripgrep. | `cmd-shift-f`, `f4`, `shift-f4` |
| `go-to-file` | A popup that finds a file of the project by name. `name:12` goes to a line. | `cmd-o` |
| `git-panel` | The history of the repository as a graph, with branches, remotes, tags, and stashes. | `ctrl-cmd-g` |
| `git-diff` | The diff pane for the selection in `git-panel`. | |
| `editor-links` | `cmd`-click on a file path in a terminal opens the file in `file-editor` at the line. | |
| `back-and-forward` | Back and forward buttons that step through the tabs that you looked at. | `cmd-shift-left`, `cmd-shift-right` |
| `portal` | A dialog that lists the local TCP listeners and UDP sockets by process. | `ctrl-shift-u` |
| `shot-preview` | The images, files, and links that Claude Code agents make. It needs the hook from the Install section. | `cmd-shift-r` |

`git-panel` shows in the side panel only if the `changes` child of the layout uses it. This layout uses the shipped `changes` mod there.

## Keys

`keys.json` is the full binding file of this setup. The table shows the bindings that the mods add.

| Key | Command |
| --- | --- |
| `cmd-o` | Open `go-to-file` |
| `cmd-shift-e` | Open or close the editor of the tab |
| `ctrl-cmd-g` | Show or hide the Git panel |
| `cmd-shift-f` | Show or hide the search panel |
| `f4`, `shift-f4` | Next and previous search result |
| `cmd-shift-left`, `cmd-shift-right` | Back and forward |
| `cmd-z` | Undo the last file operation in `file-explorer` |
| `ctrl-shift-u` | Open `portal` |
| `cmd-shift-r` | Open `shot-preview` |
| `cmd-shift-l` | Go to the next layout |

The sections `mod:file-editor`, `mod:file-explorer`, `mod:project-search`, and `mod:go-to-file` hold the keys that apply inside those mods.
The section `mod:worktree-govind` holds the keys that close its dialogs.

## What each mod reaches

Read this before you install. A Herdr mod runs with your user account.

| Mod | Network | Programs that it runs | Files outside its folder |
| --- | --- | --- | --- |
| `automations` | No | `python3`, `launchctl`, `git`, `hc`, `claude` | `~/.config/herdr-automations/`, `~/Library/LaunchAgents/`, git worktrees |
| `ci`, `pr` | GitHub, through `gh` | `gh` | Workflow files of the repository (read) |
| `side-govind` | No | `top`, `sysctl`, `hc` | No |
| `worktree-govind` | Claude, for the branch name | `git`, `claude`, `osascript`, `sips` | Git worktrees, `~/.herdr/attachments/` |
| `file-explorer`, `file-editor` | A local HTTP server on this computer, for the HTML preview | Shell commands for file operations, `python3` for the HTML preview | The files of the project (read and write) |
| `project-search`, `go-to-file` | No | `rg` | The files of the project (search, and write on replace) |
| `git-panel`, `git-diff` | The git remotes, on fetch, pull, and push | `git` | The repository |
| `portal` | No | Commands that list sockets, and a signal to stop a process | No |
| `shot-preview` | No | The hook runs in Claude Code with `node` | `~/.config/herdr-app/shot-preview/` |

An automation with the permission `bypass` runs Claude with `--dangerously-skip-permissions` and with no person present.

## Work on a mod

- Edit only clones and your own mods. Herdr replaces the shipped mods at each start.
- `herdr-app check <mod folder>` loads a mod one time and reports the errors.
- `herdr-app status` shows what the window shows, and the errors.
- `herdr-app shot <file.png>` saves the current window frame.
- No command opens a popup with props. To see a popup, open the mod in a tab with the props of the popup.
- A terminal from `hc run --bg --keep --no-parent --label herdr.space=sp<32 hex> --label herdr.tab=tb<32 hex>` shows in the app as a new space.
- `hc wait <terminal> --json --timeout N` gives `{ended, reason, status, turn}`. Claude is done when `reason` is `status`, `status` is `done`, and `turn` is 1 or more.

## Licenses

- `back-and-forward` has an MIT license from PostHog Inc. (`mods/back-and-forward/LICENSE`).
- `tabs-names` and `file-explorer` are changed copies of Herdr mods. Their headers name the Apache-2.0 license.
- `side-govind`, `mark-agents-unread`, `worktree-govind`, and `new-menu-govind` are also changed copies of Herdr mods. `worktree-done` is new.
- The other mods from other authors have no license file in this copy. Find the license of each before you publish this repository.
