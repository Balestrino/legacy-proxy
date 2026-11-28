import type { ImapFlow } from "imapflow";
import type { Credentials } from "../auth/credentials.js";
import type { AppConfig } from "../util/config.js";
import { resolveProvider } from "../auth/providers.js";
import { openCredentials } from "../auth/credentials.js";
import { isImapConnectionFailure, openImap } from "./client.js";
import type { Store, AccountRow } from "../state/store.js";
import { log } from "../util/log.js";

interface PoolEntry {
  client: ImapFlow;
  lastUsed: number;
  // True while a caller holds this connection. imapflow serialises commands
  // per socket, so handing one connection to two concurrent callers would
  // queue them behind each other — exactly what the pool exists to avoid.
  busy: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
}

// Skip the sanity-NOOP if the connection was used within this window.
// Every JMAP method funnels through acquire, so a per-call NOOP adds one IMAP
// round-trip to every request - visible as multi-second latency on slow links.
// Most servers don't drop idle TCP for tens of seconds, so we only NOOP after
// a meaningful idle gap.
const NOOP_FRESHNESS_MS = 30_000;
const IDLE_RETIRE_MS = 45_000;

// Connection roles per account:
//   - "interactive": JMAP method calls (the latency-sensitive path).
//   - "bulk": blob downloads and thread-index scans — operations that can
//     hold the socket for seconds. Splitting them keeps a 20 MB attachment
//     download or a first-time account scan from freezing every other
//     request for the account.
//   - "background": Gmail tag-count scans, with a single connection.
//   - "mutation": Gmail Email/set writes, with a single connection.
export type PoolRole = "interactive" | "bulk" | "background" | "mutation";

// How many sockets each role may open per account. A browser issues several
// JMAP requests at once (folder list, message list, open message); with a
// single interactive socket they all queued behind one another inside
// imapflow. Kept small so one user cannot exhaust a server's per-account
// connection limit — IMAP servers commonly cap that in the 4-10 range, and
// the push IDLE worker holds one more outside this pool.
const MAX_PER_ROLE: Record<PoolRole, number> = {
  interactive: 3,
  bulk: 2,
  background: 1,
  mutation: 1,
};

/** A borrowed connection. `release` must be called exactly once. */
export interface Lease {
  client: ImapFlow;
  release: () => void;
}

export class ImapPool {
  private entries = new Map<string, PoolEntry[]>();
  private opening = new Map<string, number>();
  private borrowedForMutation = new Set<string>();
  private closing = false;
  // Callers parked waiting for a connection to come free, per pool key.
  private waiters = new Map<string, Array<() => void>>();

  constructor(
    private cfg: AppConfig,
    private store: Store,
  ) {}

  /**
   * Borrow a connection for the duration of `fn`. The connection returns to
   * the pool whether `fn` resolves or throws.
   */
  async withConnection<T>(
    account: AccountRow,
    role: PoolRole,
    fn: (client: ImapFlow) => Promise<T>,
    retryRead = false,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const lease = await this.acquire(account, role);
      try {
        return await fn(lease.client);
      } catch (error) {
        // Reads can safely resume on a fresh socket after a WAN change.
        // Mutations and submissions must never be replayed automatically.
        if (!retryRead || attempt !== 0 || !isImapConnectionFailure(error)) throw error;
        lease.client.close();
      } finally {
        lease.release();
      }
    }
  }

  /**
   * Borrow a connection with an explicit release. Prefer `withConnection`;
   * this exists for callers whose use outlives a single async scope, such as
   * the blob download route streaming a response body.
   */
  async acquire(account: AccountRow, role: PoolRole = "interactive"): Promise<Lease> {
    const key = `${account.id}:${role}`;
    for (;;) {
      if (this.closing) throw new Error("IMAP pool is closing");
      if (role === "mutation" && this.connectionCount(key) === 0) {
        const warm = this.borrowForMutation(account.id, key);
        if (warm) return warm;
      }
      const entry = await this.takeFree(account, key, role);
      if (entry) return this.leaseFor(key, entry);
      // At the cap with everything busy: park until someone releases, then
      // re-run the whole selection (the freed entry may have died meanwhile).
      // A release may have happened while awaiting takeFree's null result.
      if (this.canAcquire(key, role)) continue;
      await this.waitForRelease(key);
    }
  }

  /** Save a Gmail login when a foreground socket is already free and fresh. */
  private borrowForMutation(accountId: number, mutationKey: string): Lease | undefined {
    const interactiveKey = `${accountId}:interactive`;
    const now = Date.now();
    const entry = this.entries.get(interactiveKey)?.find((candidate) =>
      !candidate.busy && candidate.client.usable && now - candidate.lastUsed < NOOP_FRESHNESS_MS,
    );
    if (!entry) return undefined;
    entry.busy = true;
    clearTimeout(entry.idleTimer);
    this.borrowedForMutation.add(mutationKey);
    const lease = this.leaseFor(interactiveKey, entry);
    let released = false;
    return {
      client: lease.client,
      release: () => {
        if (released) return;
        released = true;
        this.borrowedForMutation.delete(mutationKey);
        lease.release();
        this.wake(mutationKey);
      },
    };
  }

  /**
   * Claim a usable idle connection, or open one if the role is under its cap.
   * Returns null when every slot is taken.
   */
  private async takeFree(
    account: AccountRow,
    key: string,
    role: PoolRole,
  ): Promise<PoolEntry | null> {
    const list = [...(this.entries.get(key) ?? [])];
    for (const entry of list) {
      if (entry.busy) continue;
      if (!entry.client.usable) {
        this.drop(key, entry);
        continue;
      }
      entry.busy = true;
      clearTimeout(entry.idleTimer);
      const idleMs = Date.now() - entry.lastUsed;
      entry.lastUsed = Date.now();
      if (idleMs < NOOP_FRESHNESS_MS) return entry;
      try {
        await entry.client.noop();
        return entry;
      } catch {
        // Dead despite looking usable; drop it and keep looking.
        entry.busy = false;
        this.drop(key, entry);
      }
    }

    if (this.connectionCount(key) >= this.roleLimit(role)) return null;
    // Reserve before the first await: concurrent callers otherwise all see
    // the same free slot and exceed the cap during decrypt/TLS/login.
    this.opening.set(key, (this.opening.get(key) ?? 0) + 1);
    try {
      const provider = resolveProvider(this.cfg, account.kind);
      const creds: Credentials = await openCredentials(this.cfg.vaultKey, account.vault);
      const client = await openImap({ provider, creds });
      if (this.closing) {
        client.close();
        throw new Error("IMAP pool is closing");
      }
      const entry: PoolEntry = { client, lastUsed: Date.now(), busy: true };
      this.attach(account, key, entry);
      return entry;
    } finally {
      const remaining = (this.opening.get(key) ?? 1) - 1;
      if (remaining) this.opening.set(key, remaining);
      else this.opening.delete(key);
      this.wake(key);
    }
  }

  private roleLimit(role: PoolRole): number {
    // Leave room for fresh authentication and the user's other clients on
    // providers with a ten-connection limit, such as Lundax.
    return process.env.PILOT_MODE === "1" ? (role === "interactive" ? 2 : 1) : MAX_PER_ROLE[role];
  }

  private connectionCount(key: string): number {
    return (this.entries.get(key)?.length ?? 0) + (this.opening.get(key) ?? 0) + Number(this.borrowedForMutation.has(key));
  }

  private canAcquire(key: string, role: PoolRole): boolean {
    return this.closing || this.connectionCount(key) < this.roleLimit(role) || (this.entries.get(key) ?? []).some(e => !e.busy);
  }

  private leaseFor(key: string, entry: PoolEntry): Lease {
    let released = false;
    return {
      client: entry.client,
      release: () => {
        if (released) return;
        released = true;
        entry.busy = false;
        entry.lastUsed = Date.now();
        // A caller that killed the socket (or found it dead) must not leave a
        // corpse in the pool for the next borrower to trip over.
        if (!entry.client.usable) this.drop(key, entry);
        else this.retireWhenIdle(key, entry);
        this.wake(key);
      },
    };
  }

  private waitForRelease(key: string): Promise<void> {
    return new Promise<void>((resolve) => {
      const queue = this.waiters.get(key) ?? [];
      queue.push(resolve);
      this.waiters.set(key, queue);
    });
  }

  private wake(key: string): void {
    const queue = this.waiters.get(key);
    if (!queue || queue.length === 0) return;
    const next = queue.shift()!;
    if (queue.length === 0) this.waiters.delete(key);
    next();
  }

  // Hand a live, already-authenticated connection to the pool. The auth paths
  // open a probe connection to validate credentials; adopting it saves the
  // immediately-following JMAP request from paying a second TCP+TLS+LOGIN
  // handshake. If the interactive role is already at its cap the probe is
  // logged out.
  adopt(account: AccountRow, client: ImapFlow): void {
    const key = `${account.id}:interactive`;
    if (this.closing || this.connectionCount(key) >= this.roleLimit("interactive")) {
      client.logout().catch(() => client.close());
      return;
    }
    this.attach(account, key, { client, lastUsed: Date.now(), busy: false });
    this.wake(key);
  }

  private attach(account: AccountRow, key: string, entry: PoolEntry): void {
    entry.client.on("close", () => {
      if (!this.entries.get(key)?.includes(entry)) return;
      log.warn({ account: account.slug, key }, "imap connection closed");
      this.drop(key, entry);
      // A slot just opened up, so let a parked caller dial a replacement.
      this.wake(key);
    });
    entry.client.on("error", (err: Error) => {
      if (!this.entries.get(key)?.includes(entry)) return;
      log.warn({ account: account.slug, key, err: err.message }, "imap connection error");
      this.drop(key, entry);
      this.wake(key);
    });
    const list = this.entries.get(key) ?? [];
    list.push(entry);
    this.entries.set(key, list);
    if (!entry.busy) this.retireWhenIdle(key, entry);
  }

  private retireWhenIdle(key: string, entry: PoolEntry): void {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (entry.busy) return;
      this.drop(key, entry);
      this.wake(key);
    }, IDLE_RETIRE_MS);
    entry.idleTimer.unref();
  }

  private drop(key: string, entry: PoolEntry): void {
    const list = this.entries.get(key);
    if (!list) return;
    const i = list.indexOf(entry);
    if (i >= 0) {
      list.splice(i, 1);
      clearTimeout(entry.idleTimer);
      if (list.length === 0) this.entries.delete(key);
      entry.client.close();
    }
  }

  async closeAll(): Promise<void> {
    this.closing = true;
    // Logout emits close, which mutates the pool. Iterate a snapshot so no
    // socket is skipped when the array shrinks under the loop.
    const all = [...this.entries.values()].flat();
    for (const entry of all) clearTimeout(entry.idleTimer);
    await Promise.allSettled(all.map(async e => {
      try { await e.client.logout(); }
      finally { e.client.close(); }
    }));
    this.entries.clear();
    // Nobody is coming back for these; unblock anyone still parked.
    for (const queue of this.waiters.values()) for (const resolve of queue) resolve();
    this.waiters.clear();
  }
}
