import type { ImapFlow } from "imapflow";
import type { Credentials } from "../auth/credentials.js";
import type { AppConfig } from "../util/config.js";
import { resolveProvider } from "../auth/providers.js";
import { openAccountCredentials } from "../auth/credentials.js";
import { isCredentialRefusal, isImapConnectionFailure, openImap } from "./client.js";
import { nextStoredAttemptAt, type Store, type AccountRow } from "../state/store.js";
import { log } from "../util/log.js";

interface PoolEntry {
  client: ImapFlow;
  lastUsed: number;
  // When the pool last knew of traffic on the socket: the login, a command
  // (see trackTraffic) or its own NOOP.
  lastProbe: number;
  // True while a caller holds this connection. imapflow serialises commands
  // per socket, so handing one connection to two concurrent callers would
  // queue them behind each other — exactly what the pool exists to avoid.
  busy: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
  // Logged in with credentials that are no longer the account's: closed as
  // soon as its borrower gives it back.
  retired?: boolean;
  /**
   * The account's email state when this session last synced its mailbox view.
   * Dovecot shows a session mail added through another connection only once
   * it syncs, so a connection lent after the state moved gets a NOOP first.
   *
   * The state moves on a write through the proxy and on what IDLE reports for
   * INBOX. Mail the server files into another folder leaves it where it is:
   * a connection with that folder selected syncs at the idle NOOP only.
   */
  emailState: number;
}

// Skip the sanity-NOOP if the connection was used within this window.
// Every JMAP method funnels through acquire, so a per-call NOOP adds one IMAP
// round-trip to every request - visible as multi-second latency on slow links.
// Most servers don't drop idle TCP for tens of seconds, so we only NOOP after
// a meaningful idle gap.
const NOOP_FRESHNESS_MS = 30_000;
const IDLE_RETIRE_MS = 45_000;
// Borrowing a connection counts as using it, but a borrower may answer from
// SQLite and send nothing (cached lists and threads, kept tag counts). A
// connection borrowed that way every few seconds is never retired and never
// probed, and imapflow closes it after 60 s of silence ("Socket timeout").
// So a connection with no known traffic for this long is probed when
// borrowed: with the 45 s retirement that keeps silence under 60 s.
const QUIET_PROBE_MS = 10_000;

// Every imapflow command goes through the connection's exec(). Noting the time
// there spares connections that do real work the extra NOOP; without exec()
// (another client, a test double) only the pool's own probes count.
function trackTraffic(entry: PoolEntry): PoolEntry {
  const client = entry.client as unknown as { exec?: (...args: unknown[]) => unknown };
  if (typeof client.exec !== "function") return entry;
  const exec = client.exec.bind(client);
  client.exec = (...args: unknown[]) => {
    entry.lastProbe = Date.now();
    return exec(...args);
  };
  return entry;
}

// The folder a connection has selected, if any.
function openFolder(entry: PoolEntry): string | undefined {
  const mailbox = entry.client.mailbox;
  return mailbox && typeof mailbox === "object" ? mailbox.path : undefined;
}

// Connection roles per account:
// A free connection is logged out once nobody has borrowed it for this long.
// imapflow keeps a quiet socket in IDLE and servers never time those out, so
// without a reaper every account that touched the proxy once keeps its whole
// pool open for the day — on a shared server that is what fills the global
// login-process limit. The first request after a pause pays one
// TCP+TLS+LOGIN, the same price as after a dropped socket.
const IDLE_MAX_MS = 5 * 60_000;
const REAP_INTERVAL_MS = 60_000;

// Two connection roles per account:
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
  private borrowedForMutation = new Set<string>();
  private closing = false;
  // Callers parked waiting for a connection to come free, per pool key.
  private waiters = new Map<string, Array<() => void>>();
  // Connections being opened, per pool key.
  private opening = new Map<string, number>();
  // Accounts whose stored credentials opened a connection in this process,
  // and the chain of dials for those that have not (see takeFree).
  private verified = new Set<number>();
  private dialLocks = new Map<number, Promise<void>>();
  // Pool keys with a connection being opened ahead of need (see warmAnother).
  private warming = new Set<string>();
  private reaper: NodeJS.Timeout;

  constructor(
    private cfg: AppConfig,
    private store: Store,
  ) {
    this.reaper = setInterval(() => this.reapIdle(), REAP_INTERVAL_MS);
    // A pool with nothing in it must not keep the process alive.
    this.reaper.unref();
  }

  /**
   * Borrow a connection for the duration of `fn`. The connection returns to
   * the pool whether `fn` resolves or throws.
   */
  async withConnection<T>(
    account: AccountRow,
    role: PoolRole,
    fn: (client: ImapFlow) => Promise<T>,
    retryRead = false,
    prefer?: readonly string[],
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const lease = await this.acquire(account, role, prefer);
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
   *
   * `prefer` names the folders the caller is about to read (see byPreference).
   */
  async acquire(account: AccountRow, role: PoolRole = "interactive", prefer?: readonly string[]): Promise<Lease> {
    const key = `${account.id}:${role}`;
    const requestedAt = Date.now();
    for (;;) {
      if (this.closing) throw new Error("IMAP pool is closing");
      if (role === "mutation" && this.connectionCount(key) === 0) {
        const warm = this.borrowForMutation(account.id, key, prefer);
        if (warm) return warm;
      }
      const entry = await this.takeFree(account, key, role, requestedAt, prefer);
      if (entry) {
        if (prefer?.length && !prefer.includes(openFolder(entry) ?? "")) this.warmAnother(account, key, role);
        return this.leaseFor(key, entry);
      }
      // At the cap with everything busy: park until someone releases, then
      // re-run the whole selection (the freed entry may have died meanwhile).
      // A release may have happened while awaiting takeFree's null result.
      if (this.canAcquire(key, role)) continue;
      await this.waitForRelease(key);
    }
  }

  /** Save a Gmail login when a foreground socket is already free and fresh. */
  private borrowForMutation(accountId: number, mutationKey: string, prefer?: readonly string[]): Lease | undefined {
    const interactiveKey = `${accountId}:interactive`;
    const now = Date.now();
    const entry = this.byPreference(this.entries.get(interactiveKey) ?? [], prefer).find((candidate) =>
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
   * Returns null when every slot is taken. `requestedAt` is when the request
   * asked for the connection (see nextStoredAttemptAt).
   */
  private async takeFree(
    account: AccountRow,
    key: string,
    role: PoolRole,
    requestedAt: number,
    prefer?: readonly string[],
    dialOnly = false,
  ): Promise<PoolEntry | null> {
    const list = dialOnly ? [] : this.byPreference(this.entries.get(key) ?? [], prefer);
    for (const entry of list) {
      if (entry.busy) continue;
      if (!entry.client.usable) {
        this.drop(key, entry);
        continue;
      }
      entry.busy = true;
      clearTimeout(entry.idleTimer);
      const idleMs = Date.now() - entry.lastUsed;
      const unprobedMs = Date.now() - entry.lastProbe;
      entry.lastUsed = Date.now();
      const emailState = this.store.getState(account.id, "email");
      if (idleMs < NOOP_FRESHNESS_MS && unprobedMs < QUIET_PROBE_MS && entry.emailState === emailState) return entry;
      try {
        await entry.client.noop();
        entry.emailState = emailState;
        entry.lastProbe = Date.now();
        return entry;
      } catch {
        // Dead despite looking usable; drop it and keep looking.
        entry.busy = false;
        this.drop(key, entry);
      }
    }

    // Connections still being opened count against the cap too. Reserve before
    // the first await: concurrent callers otherwise all see the same free slot
    // and exceed the cap during decrypt/TLS/login.
    if (this.connectionCount(key) >= this.roleLimit(role)) return null;
    this.opening.set(key, (this.opening.get(key) ?? 0) + 1);
    let unlock: (() => void) | null = null;
    try {
      // Until the stored credentials have worked in this process, and again
      // after the server refused them, the account's dials go one at a time:
      // each one sees the refusals of the one before, so requests that arrive
      // together cannot send more logins than the refused mark allows.
      if (!this.verified.has(account.id)) unlock = await this.lockDials(account.id);

      // Dial with the credentials the row holds now, not the ones the request
      // started with, and not at all once the mail server refused them: the
      // next successful login clears that mark.
      const current = this.store.getAccountById(account.id);
      if (!current || current.cred_refused) throw new Error("stored credentials refused by the mail server");
      // After a refusal the next try waits its turn, except once for a request
      // made after it (see nextStoredAttemptAt).
      if (Date.now() < nextStoredAttemptAt(current, requestedAt)) {
        throw new Error("stored credentials refused by the mail server; trying again later");
      }
      const provider = resolveProvider(this.cfg, current.kind);
      const creds: Credentials = await openAccountCredentials(this.cfg.vaultKey, current);
      let client: ImapFlow;
      try {
        client = await openImap({ provider, creds });
      } catch (e) {
        if (isCredentialRefusal(e)) {
          this.verified.delete(account.id);
          this.store.noteCredentialRefusal(current.id, current.cred_gen);
        }
        throw e;
      }
      if (this.closing) {
        client.close();
        throw new Error("IMAP pool is closing");
      }
      if (current.cred_refusals > 0) this.store.noteCredentialSuccess(current.id);
      this.verified.add(account.id);
      const emailState = this.store.getState(account.id, "email");
      const entry: PoolEntry = trackTraffic({ client, lastUsed: Date.now(), lastProbe: Date.now(), busy: true, emailState });
      this.attach(account, key, entry);
      return entry;
    } finally {
      unlock?.();
      const left = (this.opening.get(key) ?? 1) - 1;
      if (left > 0) this.opening.set(key, left);
      else this.opening.delete(key);
      // A slot reserved for a dial that failed is free again; after a
      // successful one a parked caller re-checks the cap.
      this.wake(key);
    }
  }

  /**
   * A caller that named its folder got a connection that has to SELECT it: the
   * role has no connection on that folder. While there is room under the cap,
   * open one more in the background, so that the next folder does not take
   * this one away again. A webmail page reads the folder and then the Drafts
   * folder at every load; on one connection that is two SELECTs per page and a
   * third for the message opened next. The caller does not wait for the dial.
   *
   * Only once the account's credentials have opened a connection in this
   * process: a login that may be refused is left to the callers that wait for
   * it (see takeFree).
   */
  private warmAnother(account: AccountRow, key: string, role: PoolRole): void {
    if (this.closing || this.warming.has(key) || !this.verified.has(account.id)) return;
    if (this.connectionCount(key) >= this.roleLimit(role)) return;
    this.warming.add(key);
    void this.takeFree(account, key, role, Date.now(), undefined, true)
      .then((entry) => {
        if (!entry) return;
        entry.busy = false;
        this.retireWhenIdle(key, entry);
        this.wake(key);
      })
      // The dial accounted for its own failure; the next caller dials when it needs to.
      .catch(() => {})
      .finally(() => this.warming.delete(key));
  }

  /**
   * The order in which a role's connections are offered to a caller.
   *
   * First one that already has a folder the caller will read selected (the
   * earlier in `prefer`, the better): that call sends no SELECT, which Gmail
   * answers in 0.2 to 1.5 s, and the other connection stays on its own folder
   * instead of both being moved back and forth (the Inbox page, the Drafts
   * lookup that rides on it, the page again).
   *
   * Then, and for a caller that names no folder, the one unused longest: a
   * call for another folder displaces the folder read least recently, and a
   * client that polls keeps the account's connections alive in turn rather
   * than one of them only.
   */
  private byPreference(entries: readonly PoolEntry[], prefer?: readonly string[]): PoolEntry[] {
    const rank = (entry: PoolEntry): number => {
      const open = openFolder(entry);
      const i = prefer && open !== undefined ? prefer.indexOf(open) : -1;
      return i < 0 ? Number.MAX_SAFE_INTEGER : i;
    };
    return [...entries].sort((a, b) => rank(a) - rank(b) || a.lastUsed - b.lastUsed);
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

  /** Wait for the account's previous dial to finish; returns the release for this one. */
  private async lockDials(accountId: number): Promise<() => void> {
    const previous = this.dialLocks.get(accountId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    const tail = previous.then(() => mine);
    this.dialLocks.set(accountId, tail);
    await previous;
    return () => {
      release();
      if (this.dialLocks.get(accountId) === tail) this.dialLocks.delete(accountId);
    };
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
        else if (entry.retired) this.dismiss(key, entry);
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
    this.attach(account, key, trackTraffic({ client, lastUsed: Date.now(), lastProbe: Date.now(), busy: false, emailState: this.store.getState(account.id, "email") }));
    this.wake(key);
  }

  /**
   * Close every connection of the account: idle ones now, borrowed ones when
   * they are given back. Called when the account's credentials change, so no
   * connection logged in with the old ones keeps serving requests.
   */
  retire(accountId: number): void {
    // The new credentials have not opened a connection yet.
    this.verified.delete(accountId);
    for (const role of Object.keys(MAX_PER_ROLE) as PoolRole[]) {
      const key = `${accountId}:${role}`;
      for (const entry of [...(this.entries.get(key) ?? [])]) {
        if (entry.busy) {
          entry.retired = true;
          continue;
        }
        this.dismiss(key, entry);
      }
      this.wake(key);
    }
  }

  /** Log out every free connection that nobody has borrowed for IDLE_MAX_MS. */
  reapIdle(): void {
    const cutoff = Date.now() - IDLE_MAX_MS;
    for (const [key, list] of this.entries) {
      for (const entry of [...list]) {
        if (entry.busy || entry.lastUsed > cutoff) continue;
        // Out of the pool before the LOGOUT round-trip, so no caller can
        // borrow a socket that is on its way out.
        this.dismiss(key, entry);
      }
    }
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
      this.dismiss(key, entry);
      this.wake(key);
    }, IDLE_RETIRE_MS);
    entry.idleTimer.unref();
  }

  private drop(key: string, entry: PoolEntry): void {
    if (this.remove(key, entry)) entry.client.close();
  }

  /** Take a healthy connection out of the pool and end it with LOGOUT; the socket closes either way. */
  private dismiss(key: string, entry: PoolEntry): void {
    if (!this.remove(key, entry)) return;
    entry.client.logout().catch(() => {}).finally(() => entry.client.close());
  }

  private remove(key: string, entry: PoolEntry): boolean {
    const list = this.entries.get(key);
    const i = list ? list.indexOf(entry) : -1;
    if (!list || i < 0) return false;
    list.splice(i, 1);
    clearTimeout(entry.idleTimer);
    if (list.length === 0) this.entries.delete(key);
    return true;
  }

  async closeAll(): Promise<void> {
    this.closing = true;
    clearInterval(this.reaper);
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
