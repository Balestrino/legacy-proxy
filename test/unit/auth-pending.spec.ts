import { expect, it } from "vitest";
import { PendingChecks } from "../../src/auth/pending.js";

it("shares a pending result across a burst of identical auth requests", async () => {
  const checks = new PendingChecks<string>();
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const results = Array.from({ length: 8 }, () => checks.run("same-header", async () => {
    calls++;
    await gate;
    return "validated";
  }));
  await Promise.resolve();
  expect(calls).toBe(1);
  release();
  expect(await Promise.all(results)).toEqual(Array(8).fill("validated"));
});

it("does not share checks for different credentials and clears failures", async () => {
  const checks = new PendingChecks<string>();
  await expect(checks.run("bad", async () => { throw new Error("denied"); })).rejects.toThrow("denied");
  expect(await checks.run("bad", async () => "retry")).toBe("retry");
  expect(await checks.run("different", async () => "different result")).toBe("different result");
});
