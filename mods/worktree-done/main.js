// worktree-govind's background remove opens this when git ends: each result file
// (level, title, body lines) becomes a toast, then the invisible popup closes.
import { View, div } from "gpui-kit";
import { props, closeOverlay, notify, exec, home, checking } from "herdr";

const TAKE = 'for f in "$1"/*.done; do [ -f "$f" ] && cat "$f" && printf "\\0" && rm -f "$f"; done; true';

export default class WorktreeDone extends View {
  init(_props, cx) {
    if (checking()) return;
    cx.spawn(async () => {
      try {
        const r = await exec("sh", ["-c", TAKE, "sh", `${home()}/.herdr/worktree-done`]);
        for (const record of (r.stdout ?? "").split("\0").filter(Boolean)) {
          const [level, title, ...body] = record.split("\n");
          notify({ title, body: body.join("\n").trim(), level });
        }
      } finally { closeOverlay(props().overlay); }
    });
  }
  render() { return div(); }
}
