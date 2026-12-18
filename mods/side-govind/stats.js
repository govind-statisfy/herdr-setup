// CPU/RAM per space from one `ps` call; pure, so stats.check.mjs can run it.

// `ps -axo pid=,ppid=,pcpu=,rss=` + Herdr terminals → [{space, cpu, rssKb}], biggest RAM first.
// Sub-agents (`hc run`) run outside their parent's shell tree, so they count for their parent's space.
export function perSpace(psText, terms) {
  const procs = new Map(), kids = new Map();
  for (const line of psText.split("\n")) {
    const [pid, ppid, cpu, rss] = line.trim().split(/\s+/).map(Number);
    if (!pid) continue;
    procs.set(pid, { cpu, rss });
    if (!kids.has(ppid)) kids.set(ppid, []);
    kids.get(ppid).push(pid);
  }
  const byAddr = new Map(terms.map((t) => [t.address, t]));
  const spaceOf = (t, seen = 0) => t?.labels?.["herdr.space"] ?? (t?.parent && seen < 10 ? spaceOf(byAddr.get(t.parent), seen + 1) : null);
  const out = new Map();
  for (const t of terms) {
    const space = spaceOf(t);
    if (t.state !== "live" || !t.pid || !space || t.address.includes("/")) continue; // remote terminals: not in local ps
    const sum = out.get(space) ?? { space, cpu: 0, rssKb: 0 };
    for (const stack = [t.pid]; stack.length; ) {
      const pid = stack.pop();
      const p = procs.get(pid);
      if (p) { sum.cpu += p.cpu; sum.rssKb += p.rss; }
      stack.push(...(kids.get(pid) ?? []));
    }
    out.set(space, sum);
  }
  return [...out.values()].sort((a, b) => b.rssKb - a.rssKb);
}

export const mem = (kb) => (kb >= 1048576 ? `${(kb / 1048576).toFixed(1)} GB` : `${Math.round(kb / 1024)} MB`);
