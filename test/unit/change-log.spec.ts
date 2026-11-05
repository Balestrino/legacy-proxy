import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Store } from "../../src/state/store.js";

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "changelog-"));
  store = new Store(dir);
});

afterEach(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

// An IDLE arrival bumps the state without log entries. Before, a log that
// still held an earlier Email/set answered Email/changes with an empty diff
// past the arrival, and a client that trusts it never showed the new mail.
it("cannot replay a period that contains an unlogged state move", () => {
  const s0 = store.recordChanges(1, "email", { created: ["a"] });
  expect(store.entriesSince(1, "email", s0 - 1, s0)).toHaveLength(1);
  const s1 = store.bumpState(1, "email");
  expect(store.entriesSince(1, "email", s0, s1)).toBeNull();
  const s2 = store.recordChanges(1, "email", { created: ["b"] });
  expect(store.entriesSince(1, "email", s0, s2)).toBeNull();
  expect(store.entriesSince(1, "email", s1, s2)).toEqual([{ state: s2, action: "created", id: "b" }]);
});

it("replays complete changes after reopening the store", () => {
  const before = store.recordChanges(1, "email", { created: ["a"] });
  const current = store.recordChanges(1, "email", { updated: ["a"], created: ["b"] });
  store.close();
  store = new Store(dir);
  expect(store.entriesSince(1, "email", before, current)).toEqual([
    { state: current, action: "created", id: "b" },
    { state: current, action: "updated", id: "a" },
  ]);
});

it("does not replay a partially retained mutation", () => {
  const first = store.recordChanges(1, "email", { created: Array.from({ length: 1024 }, (_, i) => `a${i}`) });
  const current = store.recordChanges(1, "email", { created: ["new"] });
  expect(store.entriesSince(1, "email", 0, current)).toBeNull();
  expect(store.entriesSince(1, "email", first, current)).toEqual([{ state: current, action: "created", id: "new" }]);
});

it("preserves an unlogged gap across restart without hiding later changes", () => {
  store.recordChanges(1, "email", { created: ["old"] });
  const gap = store.bumpState(1, "email");
  const current = store.recordChanges(1, "email", { created: ["new"] });
  store.close();
  store = new Store(dir);
  expect(store.entriesSince(1, "email", gap - 1, current)).toBeNull();
  expect(store.entriesSince(1, "email", gap, current)).toEqual([{ state: current, action: "created", id: "new" }]);
});

it("refuses a diff across counters advanced by an older proxy", () => {
  const before = store.recordChanges(1, "email", { created: ["a"] });
  store.prep(`UPDATE state_log SET state = state + 2 WHERE account_id = 1 AND kind = 'email'`).run();
  const gap = store.getState(1, "email");
  expect(store.entriesSince(1, "email", before, gap)).toBeNull();
  const current = store.recordChanges(1, "email", { created: ["b"] });
  expect(store.entriesSince(1, "email", before, current)).toBeNull();
  expect(store.entriesSince(1, "email", gap, current)).toEqual([{ state: current, action: "created", id: "b" }]);
});
