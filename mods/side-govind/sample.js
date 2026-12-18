// The memory footprint of every process, read once for every copy of this mod: one `top` costs
// close to a second of CPU, so the spaces list and the system widget share a reading.

import { exec } from "herdr";
import { parseTop } from "./usage.js";

const memo = { at: 0, value: null, pending: null };

// → { ram (bytes), procs: Map(pid → { ppid, mem, name }) }, at most `maxAge` ms old.
export function footprints(maxAge = 25_000) {
  if (memo.value && Date.now() - memo.at < maxAge) return Promise.resolve(memo.value);
  if (memo.pending) return memo.pending;
  memo.pending = (async () => {
    try {
      const r = await exec("sh", ["-c", "sysctl -n hw.memsize; top -l 1 -n 5000 -stats pid,ppid,mem,command"], { timeout: 15_000 });
      if (r.code !== 0) throw new Error(r.stderr || "top failed");
      const at = r.stdout.indexOf("\n");
      memo.value = { ram: Number(r.stdout.slice(0, at)) || 0, procs: parseTop(r.stdout.slice(at + 1)) };
      memo.at = Date.now();
      return memo.value;
    } finally {
      memo.pending = null;
    }
  })();
  return memo.pending;
}
