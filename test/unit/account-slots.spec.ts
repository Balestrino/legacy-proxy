// The per-account count of `/jmap` requests used to include requests whose
// client had gone away but whose work was still running. A webmail that timed
// out on a long request and retried it filled the account's eight slots with
// its own abandoned requests and was then refused everything else.

import { describe, expect, it } from "vitest";
import { AccountSlots, type AccountSlot } from "../../src/util/accountSlots.js";

const enter = (slots: AccountSlots, accountId = 1): AccountSlot => {
  const slot = slots.enter(accountId);
  if (!slot.ok) throw new Error(`refused: ${slot.limit}`);
  return slot;
};

describe("AccountSlots", () => {
  it("admits the configured number of live requests per account", () => {
    const slots = new AccountSlots(2);
    const a = enter(slots);
    enter(slots);
    expect(slots.enter(1)).toEqual({ ok: false, limit: "account-concurrency", current: 2 });
    // Another account has slots of its own.
    enter(slots, 2);
    a.leave();
    enter(slots);
    expect(slots.enter(1)).toMatchObject({ ok: false, limit: "account-concurrency" });
  });

  it("does not count an abandoned request against the live ones", () => {
    const slots = new AccountSlots(3);
    const a = enter(slots);
    const b = enter(slots);
    enter(slots);
    expect(slots.enter(1)).toEqual({ ok: false, limit: "account-concurrency", current: 3 });
    a.abandon();
    b.abandon();
    // Both still work, but the client has two of its three slots again.
    enter(slots);
    enter(slots);
    expect(slots.enter(1)).toEqual({ ok: false, limit: "account-concurrency", current: 3 });
  });

  it("still bounds abandoned work", () => {
    const slots = new AccountSlots(2);
    const abandoned = [enter(slots), enter(slots)];
    for (const slot of abandoned) slot.abandon();
    expect(slots.enter(1)).toEqual({ ok: false, limit: "account-abandoned", current: 2 });
    abandoned[0]!.leave();
    enter(slots);
  });

  it("counts each request once, whatever order the calls come in", () => {
    const slots = new AccountSlots(1);
    const a = enter(slots);
    a.leave();
    a.abandon();          // the response's close, after the answer went out
    a.leave();
    const b = enter(slots);
    b.abandon();
    b.abandon();
    b.leave();
    b.leave();
    // Nothing left counted on either side.
    const c = enter(slots);
    c.abandon();
    expect(slots.enter(1)).toEqual({ ok: false, limit: "account-abandoned", current: 1 });
    c.leave();
    enter(slots);
  });
});
