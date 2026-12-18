// Run: node ~/.config/herdr-app/mods/side-govind/stats.check.mjs
import assert from "node:assert";
import { perSpace, mem } from "./stats.js";

// Shell 10 → claude 11 → node 12 in space A; sub-agent 20 (parent t1) counts for A; space B shell 30.
const ps = ` 10 1 0.0 1000\n 11 10 50.0 200000\n 12 11 10.0 300000\n 20 5 5.0 100\n 30 1 1.0 2000\n 99 1 90.0 999999`;
const terms = [
  { address: "t1", pid: 10, state: "live", labels: { "herdr.space": "A" } },
  { address: "t2", pid: 20, state: "live", parent: "t1", labels: {} },
  { address: "t3", pid: 30, state: "live", labels: { "herdr.space": "B" } },
  { address: "m/t4", pid: 11, state: "live", labels: { "herdr.space": "B" } },
];
assert.deepEqual(perSpace(ps, terms), [{ space: "A", cpu: 65, rssKb: 501100 }, { space: "B", cpu: 1, rssKb: 2000 }]);

assert.equal(mem(2 * 1048576), "2.0 GB");
console.log("ok");
