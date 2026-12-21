// Which of an account's free connections a caller gets. A connection that
// already has the caller's folder selected saves the SELECT, and leaves the
// other connection on the folder it was reading: on Gmail a SELECT costs 0.2
// to 1.5 s, and a single connection used for everything was moved between the
// Inbox and Drafts at every page load (measured 2026-12-01).

import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

const opened: FakeClient[] = [];

class FakeClient extends EventEmitter {
  usable = true;
  mailbox: { path: string } | false = false;
  async noop(): Promise<void> {}
  async logout(): Promise<void> { this.usable = false; }
  close(): void { this.usable = false; }
}

vi.mock("../../src/imap/client.js", () => ({
  isImapConnectionFailure: () => false,
  openImap: vi.fn(async () => {
    const c = new FakeClient();
    opened.push(c);
    return c;
  }),
  withMailbox: vi.fn(),
  isCredentialRefusal: () => false,
}));
vi.mock("../../src/auth/credentials.js", () => ({
  openAccountCredentials: vi.fn(async () => ({ mech: "PLAIN", username: "u", password: "p" })),
  sealCredentials: vi.fn(),
}));
vi.mock("../../src/auth/providers.js", () => ({
  resolveProvider: vi.fn(() => ({ imap: { host: "imap.test", port: 993 } })),
}));

const { ImapPool } = await import("../../src/imap/pool.js");
import type { AccountRow, Store } from "../../src/state/store.js";
import type { AppConfig } from "../../src/util/config.js";

const account = { id: 1, slug: "test:u", kind: "gmail", vault: Buffer.alloc(0), cred_gen: 0 } as AccountRow;
const store = {
  getState: () => 0,
  getAccountById: (id: number) => ({ ...account, id }),
  noteCredentialRefusal: vi.fn(() => false),
  noteCredentialSuccess: vi.fn(),
} as unknown as Store;
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/** Two interactive connections, the first parked on INBOX and the second on Drafts, the second used last. */
async function twoConnections() {
  const pool = new ImapPool({ vaultKey: Buffer.alloc(32) } as AppConfig, store);
  const a = await pool.acquire(account, "interactive");
  const b = await pool.acquire(account, "interactive");
  (a.client as unknown as FakeClient).mailbox = { path: "INBOX" };
  (b.client as unknown as FakeClient).mailbox = { path: "Drafts" };
  a.release();
  await tick();
  b.release();
  await tick();
  return { pool, inbox: a.client, drafts: b.client };
}

beforeEach(() => { opened.length = 0; });

describe("ImapPool: which free connection a caller gets", () => {
  it("the one that already has the caller's folder selected", async () => {
    const { pool, inbox, drafts } = await twoConnections();
    let lease = await pool.acquire(account, "interactive", ["Drafts"]);
    expect(lease.client).toBe(drafts);
    lease.release();
    await tick();
    // Drafts was used last; the Inbox connection is still chosen for the Inbox.
    lease = await pool.acquire(account, "interactive", ["INBOX"]);
    expect(lease.client).toBe(inbox);
    lease.release();
    expect(opened).toHaveLength(2);
    await pool.closeAll();
  });

  it("the earlier of the caller's folders when both are open somewhere", async () => {
    const { pool, inbox, drafts } = await twoConnections();
    let lease = await pool.acquire(account, "interactive", ["Label", "Drafts", "INBOX"]);
    expect(lease.client).toBe(drafts);
    lease.release();
    lease = await pool.acquire(account, "interactive", ["INBOX", "Drafts"]);
    expect(lease.client).toBe(inbox);
    lease.release();
    await pool.closeAll();
  });

  it("for another folder, the connection unused longest, so the folder read last stays open", async () => {
    const { pool, inbox, drafts } = await twoConnections();
    // INBOX was released first: it is the one that gives way.
    let lease = await pool.acquire(account, "interactive", ["Label"]);
    expect(lease.client).toBe(inbox);
    lease.release();
    await tick();
    lease = await pool.acquire(account, "interactive", ["Other"]);
    expect(lease.client).toBe(drafts);
    lease.release();
    await pool.closeAll();
  });

  it("without a folder, the connection unused longest, so a polling client keeps both alive", async () => {
    const { pool, inbox, drafts } = await twoConnections();
    const order: unknown[] = [];
    for (let i = 0; i < 4; i++) {
      const lease = await pool.acquire(account, "interactive");
      order.push(lease.client);
      lease.release();
      await tick();
    }
    expect(order).toEqual([inbox, drafts, inbox, drafts]);
    expect(opened).toHaveLength(2);
    await pool.closeAll();
  });

  it("skips a preferred connection that is busy and never hands one out twice", async () => {
    const { pool, inbox, drafts } = await twoConnections();
    const first = await pool.acquire(account, "interactive", ["INBOX"]);
    const second = await pool.acquire(account, "interactive", ["INBOX"]);
    expect(first.client).toBe(inbox);
    expect(second.client).toBe(drafts);
    first.release();
    second.release();
    await pool.closeAll();
  });

  it("opens a second connection ahead of need when the caller's folder is open nowhere", async () => {
    vi.stubEnv("PILOT_MODE", "1");                       // two interactive connections per account
    try {
      const pool = new ImapPool({ vaultKey: Buffer.alloc(32) } as AppConfig, store);
      // The page: its folder is selected on the connection that is dialled for it.
      const page = await pool.acquire(account, "interactive", ["INBOX"]);
      (page.client as unknown as FakeClient).mailbox = { path: "INBOX" };
      await tick();
      expect(opened).toHaveLength(2);                     // the caller did not wait for the second
      page.release();
      await tick();
      // The Drafts lookup that rides on the page takes the spare, not the Inbox connection.
      const rider = await pool.acquire(account, "interactive", ["Drafts"]);
      expect(rider.client).toBe(opened[1]);
      (rider.client as unknown as FakeClient).mailbox = { path: "Drafts" };
      rider.release();
      await tick();
      // From then on each folder has its connection, and no more are opened.
      for (const [folder, client] of [["INBOX", opened[0]], ["Drafts", opened[1]], ["INBOX", opened[0]]] as const) {
        const lease = await pool.acquire(account, "interactive", [folder]);
        expect(lease.client).toBe(client);
        lease.release();
        await tick();
      }
      const third = await pool.acquire(account, "interactive", ["Label"]);
      third.release();
      await tick();
      expect(opened).toHaveLength(2);                     // at the cap: nothing to warm
      await pool.closeAll();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("opens nothing ahead of need for a caller that names no folder", async () => {
    const pool = new ImapPool({ vaultKey: Buffer.alloc(32) } as AppConfig, store);
    const lease = await pool.acquire(account, "interactive");
    await tick();
    lease.release();
    const bulk = await pool.acquire(account, "bulk");
    await tick();
    bulk.release();
    expect(opened).toHaveLength(2);                       // one each, as asked
    await pool.closeAll();
  });

  it("a Gmail write borrows the free connection that has the message's folder open", async () => {
    const { pool, inbox, drafts } = await twoConnections();
    let lease = await pool.acquire(account, "mutation", ["INBOX"]);
    expect(lease.client).toBe(inbox);
    lease.release();
    lease = await pool.acquire(account, "mutation", ["Drafts"]);
    expect(lease.client).toBe(drafts);
    lease.release();
    expect(opened).toHaveLength(2);
    await pool.closeAll();
  });
});
