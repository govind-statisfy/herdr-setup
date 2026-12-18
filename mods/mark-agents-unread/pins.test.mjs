import test from "node:test";
import assert from "node:assert/strict";
import { functionsFrom } from "../../../../docs/tests/mod-view.mjs";

function load() {
  const store = {};
  const host = { shared: (k) => store[k], setShared: (k, v) => { store[k] = v; } };
  const pins = functionsFrom(new URL("./pins.js", import.meta.url), host, ["KEY", "SHOW_MS", "pending", "pinnedOf", "drawn", "nextExpiry", "toggle", "served"]);
  return { pins, store };
}

test("a click shows the other state at once, and a second click goes back", () => {
  const { pins } = load();
  const a = { address: "t1", pinned: false };
  pins.toggle(a);
  assert.equal(pins.drawn([a])[0].pinned, true);
  pins.toggle(pins.drawn([a])[0]);
  assert.equal(pins.pending().t1.pinned, false);
  assert.equal(pins.drawn([a])[0].pinned, false);
});

test("the instant look runs out after SHOW_MS, written or not", () => {
  const { pins } = load();
  const a = { address: "vps/t7", pinned: false };
  pins.toggle(a);
  const { at } = pins.pending()["vps/t7"];
  assert.equal(pins.nextExpiry(pins.pending(), at), at + pins.SHOW_MS);
  assert.equal(pins.pinnedOf(a, pins.pending(), at + pins.SHOW_MS - 1), true);
  assert.equal(pins.pinnedOf(a, pins.pending(), at + pins.SHOW_MS), false);
  assert.equal(pins.nextExpiry(pins.pending(), at + pins.SHOW_MS), null);
});

test("a request has served once written and echoed, or written and run out", () => {
  const { pins } = load();
  const now = 1000;
  const all = {
    written: { pinned: true, at: now, id: "1", accepted: true },
    echoed: { pinned: true, at: now, id: "2", accepted: true },
    old: { pinned: false, at: now - pins.SHOW_MS, id: "3", accepted: true },
    writing: { pinned: true, at: now - pins.SHOW_MS, id: "4" },
  };
  const core = new Map([["written", false], ["echoed", true], ["old", true], ["writing", false]]);
  assert.deepEqual([...pins.served(all, core, now)].sort(), ["echoed", "old"]);
});
