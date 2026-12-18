// Listening TCP ports and their process's folder. One sh: listeners (`lsof -Fpcn`), "---", then their cwds.
export const LISTENERS = 'l=$(lsof -nP -iTCP -sTCP:LISTEN -Fpcn 2>/dev/null); printf "%s\\n---\\n" "$l"; p=$(printf "%s\\n" "$l" | sed -n "s/^p//p" | paste -sd, -); [ -n "$p" ] && lsof -a -d cwd -Fpn -p "$p" 2>/dev/null; true';

// LISTENERS' output → [{ pid, name, ports: [3000, …], cwd }].
export function listeners(text) {
  const [listen, cwds = ""] = text.split("\n---\n");
  const byPid = new Map();
  let cur = null;
  for (const line of listen.split("\n")) {
    if (line[0] === "p") byPid.set(Number(line.slice(1)), (cur = { pid: Number(line.slice(1)), name: "", ports: [], cwd: "" }));
    else if (line[0] === "c" && cur) cur.name = line.slice(1);
    else if (line[0] === "n" && cur) {
      const port = Number(line.slice(line.lastIndexOf(":") + 1));
      if (port && !cur.ports.includes(port)) cur.ports.push(port);
    }
  }
  cur = null;
  for (const line of cwds.split("\n")) {
    if (line[0] === "p") cur = byPid.get(Number(line.slice(1)));
    else if (line[0] === "n" && cur) cur.cwd = line.slice(1);
  }
  return [...byPid.values()].filter((l) => l.ports.length);
}
