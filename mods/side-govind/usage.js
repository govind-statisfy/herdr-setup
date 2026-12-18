// What each space's programs hold: the process trees under its terminals, from one `top`.
// Nothing here touches the app, so it runs under node.

const UNIT = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3 };

// `top -l 1 -stats pid,ppid,mem,command` → Map(pid → { ppid, mem (bytes), name }). top's MEM is
// the memory footprint, which counts compressed and swapped pages; `ps` rss leaves them out and
// reads far too low for a large program on a machine under memory pressure. top cuts the name
// at 16 characters.
export function parseTop(text) {
  const procs = new Map();
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)([BKMG])[+-]?\s*(.*?)\s*$/.exec(line);
    if (m) procs.set(Number(m[1]), { ppid: Number(m[2]), mem: Number(m[3]) * UNIT[m[4]], name: m[5] });
  }
  return procs;
}

// `roots`: Map(key → pids). → Map(key → { mem, count }) over every process under those pids.
// A process that left its tree (a daemon re-parented to launchd) is not counted.
export function treeTotals(procs, roots) {
  const kids = new Map();
  for (const [pid, p] of procs) {
    if (!kids.has(p.ppid)) kids.set(p.ppid, []);
    kids.get(p.ppid).push(pid);
  }
  const out = new Map();
  for (const [key, pids] of roots) {
    const seen = new Set();
    const total = { mem: 0, count: 0 };
    const stack = pids.filter((pid) => procs.has(pid));
    while (stack.length) {
      const pid = stack.pop();
      if (seen.has(pid)) continue;
      seen.add(pid);
      const p = procs.get(pid);
      total.mem += p.mem;
      total.count += 1;
      for (const kid of kids.get(pid) ?? []) stack.push(kid);
    }
    out.set(key, total);
  }
  return out;
}

const GB = 1024 ** 3, MB = 1024 ** 2;
// "1.2G", "12G", "340M".
export function size(bytes) {
  if (bytes >= 10 * GB) return `${Math.round(bytes / GB)}G`;
  if (bytes >= GB) return `${(bytes / GB).toFixed(1)}G`;
  return `${Math.round(bytes / MB)}M`;
}

// ---- the machine ------------------------------------------------------------

// One read of the machine with macOS's own tools, a section per tool.
export const SYSTEM_SCRIPT = `echo '#ps'; ps -A -o pid=,pcpu=,comm=
echo '#sys'; sysctl -n hw.ncpu hw.memsize vm.loadavg vm.swapusage kern.memorystatus_vm_pressure_level
echo '#vm'; vm_stat
echo '#df'; df -k /System/Volumes/Data
echo '#batt'; pmset -g batt
echo '#therm'; pmset -g therm`;

// "Google Chrome Helper (Renderer)" → "Google Chrome": an app's helpers count as the app.
const appName = (name) => name.replace(/ Helper(?: \(.*\))?$/, "");

// [{ name, value }] summed by name → the `top` largest as [{ name, value, count }].
export function groups(items, top = 5) {
  const by = new Map();
  for (const { name, value } of items) {
    const g = by.get(name) ?? { name, value: 0, count: 0 };
    g.value += value;
    g.count += 1;
    by.set(name, g);
  }
  return [...by.values()].sort((a, b) => b.value - a.value).slice(0, top);
}

// → { cpu (percent of all cores), cores, load: [1m, 5m, 15m], topCpu: [{ name, value (percent of
// one core), count }], names: Map(pid → app name), ram, used, compressed, mem (percent), swap,
// pressure: "ok" | "tight" | "high", disk: { total, free, pct (used) } | null,
// battery: { pct, charging } | null, speedLimit (percent, 100 when not throttled) } or null.
export function parseSystem(text) {
  const part = (name) => new RegExp(`^#${name}\\n([\\s\\S]*?)(?=^#\\w+$|(?![\\s\\S]))`, "m").exec(text)?.[1] ?? "";
  const sys = part("sys").split("\n");
  const cores = Number(sys[0]), ram = Number(sys[1]);
  const vm = part("vm");
  const page = Number(/page size of (\d+) bytes/.exec(vm)?.[1]);
  if (!cores || !ram || !page) return null;

  const names = new Map(), busy = [];
  let total = 0;
  for (const line of part("ps").split("\n")) {
    const m = /^\s*(\d+)\s+([\d.]+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const name = appName(m[3].split("/").pop());
    names.set(Number(m[1]), name);
    total += Number(m[2]);
    // `top` and `ps` are this reading's own tools.
    if (Number(m[2]) > 0 && name !== "top" && name !== "ps") busy.push({ name, value: Number(m[2]) });
  }

  const pages = (name) => Number(new RegExp(`^${name}:\\s+(\\d+)\\.`, "m").exec(vm)?.[1] ?? 0);
  const compressed = pages("Pages occupied by compressor") * page;
  // Activity Monitor's "Memory Used": app memory (anonymous, less purgeable), wired and compressed.
  const used = (pages("Anonymous pages") - pages("Pages purgeable") + pages("Pages wired down")) * page + compressed;
  const swap = /used = ([\d.]+)M/.exec(sys[3] ?? "");

  const df = part("df").trim().split("\n").pop()?.split(/\s+/) ?? [];
  const diskTotal = Number(df[1]) * 1024, diskFree = Number(df[3]) * 1024;
  const batt = /(\d+)%;\s*([a-z ]+);/i.exec(part("batt"));
  const limit = /CPU_Speed_Limit\s*=\s*(\d+)/.exec(part("therm"));
  return {
    // `ps` gives each process a percent of one core, averaged over about the last minute.
    cpu: Math.min(100, total / cores),
    cores,
    load: (sys[2] ?? "").replace(/[{}]/g, "").trim().split(/\s+/).map(Number),
    topCpu: groups(busy),
    names,
    ram, used, compressed,
    mem: 100 * used / ram,
    swap: swap ? Number(swap[1]) * 1024 ** 2 : 0,
    // macOS fills memory on purpose, so the kernel's own pressure level (1 normal, 2 warning,
    // 4 critical) says when it is short, not the share used.
    pressure: { 2: "tight", 4: "high" }[(sys[4] ?? "").trim()] ?? "ok",
    disk: diskTotal > 0 ? { total: diskTotal, free: diskFree, pct: 100 * (diskTotal - diskFree) / diskTotal } : null,
    battery: batt ? { pct: Number(batt[1]), charging: !/discharging/i.test(batt[2]) && /AC Power/.test(part("batt")) } : null,
    speedLimit: limit ? Number(limit[1]) : 100,
  };
}

// The largest memory holders by app. `names` (from `ps`) has the whole name that top cuts.
export function memoryGroups(procs, names, top = 5) {
  return groups([...procs].map(([pid, p]) => ({ name: names?.get(pid) ?? appName(p.name), value: p.mem })), top);
}

export const cpuLevel = (pct) => (pct >= 85 ? "high" : pct >= 70 ? "tight" : "ok");
// Short of disk: under 10% or under 20 GB free.
export const diskLevel = (disk) => (disk.free < 20 * GB || disk.pct > 90 ? (disk.free < 8 * GB ? "high" : "tight") : "ok");

// What needs the person now, most urgent first: [{ level, text }].
export function alerts(x) {
  const out = [];
  if (x.speedLimit < 100) out.push({ level: "high", text: `CPU throttled to ${x.speedLimit}%` });
  if (x.battery && !x.battery.charging && x.battery.pct <= 20) out.push({ level: x.battery.pct <= 10 ? "high" : "tight", text: `Battery ${x.battery.pct}%` });
  return out;
}
