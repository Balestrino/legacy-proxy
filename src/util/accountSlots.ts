// How many `/jmap` requests of one account are being answered (RFC 8620
// maxConcurrentRequests), with the ones the client has walked away from counted
// apart. Dispatch gets no abort signal, so an abandoned request keeps working
// until it is done; counted with the live ones, a client that timed out and
// retried a long request a few times was refused every other request of the
// account until the abandoned ones finished. They get a budget of their own
// instead: live requests are only refused for live requests, and abandoned work
// is still bounded.

export type AccountSlotRefusal = { ok: false; limit: "account-concurrency" | "account-abandoned"; current: number };
export interface AccountSlot {
  ok: true;
  /** The client closed the connection before the answer: keeps working, no longer counts as live. */
  abandon(): void;
  /** The work is done, answered or not. */
  leave(): void;
}

export class AccountSlots {
  private readonly live = new Map<number, number>();
  private readonly abandoned = new Map<number, number>();

  constructor(readonly max: number) {}

  enter(accountId: number): AccountSlot | AccountSlotRefusal {
    const live = this.live.get(accountId) ?? 0;
    if (live >= this.max) return { ok: false, limit: "account-concurrency", current: live };
    const abandoned = this.abandoned.get(accountId) ?? 0;
    if (abandoned >= this.max) return { ok: false, limit: "account-abandoned", current: abandoned };
    this.live.set(accountId, live + 1);
    let state: "live" | "abandoned" | "left" = "live";
    return {
      ok: true,
      abandon: () => {
        if (state !== "live") return;
        state = "abandoned";
        this.add(this.live, accountId, -1);
        this.add(this.abandoned, accountId, 1);
      },
      leave: () => {
        if (state === "left") return;
        this.add(state === "live" ? this.live : this.abandoned, accountId, -1);
        state = "left";
      },
    };
  }

  private add(map: Map<number, number>, accountId: number, by: number): void {
    const next = (map.get(accountId) ?? 0) + by;
    if (next > 0) map.set(accountId, next);
    else map.delete(accountId);
  }
}
