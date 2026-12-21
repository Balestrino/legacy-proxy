// Thread/get and Thread/changes.
//
// Threading metadata (Message-ID / In-Reply-To / References → threadId) is
// immutable per (mailbox, uidvalidity, uid), so it lives in the email_cache
// table and is maintained incrementally: each build LISTs the folders with
// their STATUS, SELECTs only those whose (uidvalidity, uidNext, messages) moved
// since the last scan, and only FETCHes headers for UIDs that arrived since.
// The steady state — nothing changed — costs one LIST and zero SELECTs; the
// full-account header scan happens exactly once per account lifetime.

import type { FetchMessageObject, FetchQueryObject, ImapFlow } from "imapflow";
import type { AccountRow, Store, EmailCacheUpsert, ThreadIndexRow } from "../../state/store.js";
import type { ImapPool } from "../../imap/pool.js";
import { decodeEmailId, decodeMailboxId, encodeEmailId } from "../../mapping/ids.js";
import { decodeEmailState, encodeEmailState } from "../../state/states.js";
import { accountNotFound, cannotCalculateChanges } from "../errors.js";
import { withMailbox } from "../../imap/client.js";
import { fetchByUid } from "../../imap/uids.js";
import { listMailboxes, liveMailboxStatus, type LiveMailboxStatus } from "./mailbox.js";
import { parseHeaderBlock, computeThreadIdFromHeaders } from "../../imap/headers.js";
import { THREAD_HEADER_FIELDS, dateMs } from "../../imap/fetcher.js";
import { log } from "../../util/log.js";
import { type ChangesResponse } from "./_shared.js";

export interface ThreadGetArgs {
  accountId: string;
  ids: string[] | null;
}

export interface ThreadJson {
  id: string;
  emailIds: string[];
}

export interface ThreadIndex {
  // threadId -> emailIds in that thread, ordered by receivedAt ascending.
  members: Map<string, string[]>;
  // emailId -> threadId for reverse lookup.
  byEmail: Map<string, string>;
  // emailId -> set of raw IMAP flags (e.g. "\\Seen", "\\Flagged"). Only
  // populated when the caller asked for flags (they're mutable, so they cost
  // a FETCH per folder) — see buildThreadIndex opts.withFlags.
  flagsByEmail: Map<string, Set<string>>;
}

export type ThreadCtx = {
  account: AccountRow;
  store: Store;
} & (
  | { pool: ImapPool; client?: ImapFlow }
  | { pool?: undefined; client: ImapFlow }
);

interface ThreadScan {
  expiresAt: number;
  emailState: number;
  hasFlags: boolean;
  flagsByEmail: Map<string, Set<string>>;
}

const scanCache = new Map<number, ThreadScan>();
const indexCache = new Map<number, { scan: ThreadScan; index: ThreadIndex }>();
const INDEX_TTL_MS = 5_000;
const inflight = new Map<number, Promise<ThreadScan>>();
const BACKGROUND_SCAN_INTERVAL_MS = 60_000;
const nextBackgroundScan = new Map<number, number>();

// Nothing arrived and nothing was expunged since the folder was last scanned.
export function sameAsLastScan(
  live: LiveMailboxStatus,
  scan: { uidvalidity: number; uidnext: number; messages: number },
): boolean {
  return live.uidValidity === scan.uidvalidity && live.uidNext === scan.uidnext && live.messages === scan.messages;
}

// What LIST said of a folder when the scan last opened it and brought it up to
// date. Gmail can count a folder differently in STATUS and in SELECT, and
// lastingly so: on the pilot account the Inbox is 52,377 MESSAGES against
// 52,374 EXISTS, All Mail 253,252 against 252,689. For such a folder the
// comparison with the scan (which holds EXISTS) never matches, and every scan
// opened it again, All Mail included, though nothing had changed; while a
// scan runs, Gmail answers the account's other connections more slowly. A
// STATUS equal to the one of the last visit says the same thing without the
// SELECT. Kept in memory: after a restart each such folder is opened once.
const statusAtScan = new Map<string, LiveMailboxStatus>();

function sameStatus(live: LiveMailboxStatus, then: LiveMailboxStatus | undefined): boolean {
  return then !== undefined && live.uidValidity === then.uidValidity && live.uidNext === then.uidNext && live.messages === then.messages;
}

// What a scan asks about each message. On Gmail its id of the message comes
// with the same FETCH (see emailGet).
function scanQuery(account: AccountRow): FetchQueryObject {
  return {
    uid: true, envelope: true, internalDate: true, headers: THREAD_HEADER_FIELDS,
    ...(account.kind === "gmail" ? { emailId: true } : {}),
  } as FetchQueryObject;
}

// The minimal cache row of a message from a scan FETCH. Null for an answer
// that is not ours: a FLAGS-only FETCH pushed mid-command has no envelope.
function scanRow(
  msg: FetchMessageObject,
  account: AccountRow,
  mailboxId: number,
  uidvalidity: number,
): EmailCacheUpsert | null {
  if (msg.uid == null || !msg.envelope) return null;
  const hb = typeof msg.headers === "string" || Buffer.isBuffer(msg.headers) ? msg.headers : "";
  const headers = parseHeaderBlock(hb);
  const env = msg.envelope as { messageId?: string } | undefined;
  const tid =
    computeThreadIdFromHeaders(headers, env?.messageId ?? null) ??
    encodeEmailId({ accountIdx: account.id, mailboxIdx: mailboxId, uidvalidity, uid: msg.uid });
  return {
    accountId: account.id,
    mailboxId,
    uidvalidity,
    uid: msg.uid,
    threadId: tid,
    internaldate: dateMs(msg.internalDate) ?? 0,
    headersRaw: Buffer.isBuffer(hb) ? hb : Buffer.from(hb), headersFull: false,
    gmMsgid: account.kind === "gmail" && msg.emailId ? String(msg.emailId) : null,
  };
}

/**
 * Every UID of the folder selected on `client`, oldest first, from the cache:
 * what `UID SEARCH ALL` would answer, without asking for all of it. An Inbox
 * of 52,000 messages took Gmail about a second to list, on every page loaded
 * after new mail (measured 2026-12-01).
 *
 * The cache holds a row for every message as of the folder's last scan. What
 * arrived since is read with one FETCH from the scan's UIDNEXT on; a folder
 * selected just now says its UIDNEXT, so when that has not moved nothing is
 * sent at all. With the arrivals added, the rows are the folder exactly when
 * their number is the folder's message count: fewer messages than rows means
 * something was expunged, and then, as for a folder never scanned or with a
 * new UIDVALIDITY, the answer is null and the caller searches (the regular
 * scan drops the rows of what is gone).
 *
 * The connection must know the folder as it is now: selected by this call
 * (`justSelected`), or brought up to date by a NOOP since.
 */
export async function scannedFolderUids(
  client: ImapFlow,
  account: AccountRow,
  mailboxId: number,
  store: Store,
  justSelected: boolean,
): Promise<number[] | null> {
  const open = () => (client.mailbox && typeof client.mailbox === "object" ? client.mailbox : null);
  const mb = open();
  const scan = store.getMailboxScan(account.id, mailboxId);
  if (!mb || !scan) return null;
  const uidvalidity = Number((mb as { uidValidity?: number | bigint }).uidValidity ?? 0);
  if (uidvalidity !== scan.uidvalidity) return null;
  const selectedNext = Number((mb as { uidNext?: number | bigint }).uidNext ?? 0);

  let uidnext = scan.uidnext;
  // A connection that had the folder open learns of arrivals only as a count.
  const mayHaveArrivals = justSelected ? selectedNext !== scan.uidnext : true;
  if (mayHaveArrivals && Number(mb.exists ?? 0) > 0) {
    const rows: EmailCacheUpsert[] = [];
    for await (const msg of client.fetch(`${scan.uidnext}:*`, scanQuery(account), { uid: true })) {
      // `${x}:*` returns the highest-UID message even when x exceeds it.
      if (msg.uid == null || msg.uid < scan.uidnext) continue;
      const row = scanRow(msg, account, mailboxId, uidvalidity);
      if (row) rows.push(row);
    }
    store.upsertEmailCacheRows(rows);
    for (const row of rows) uidnext = Math.max(uidnext, row.uid + 1);
  }

  // The count as the connection has it after the FETCH.
  const exists = Number(open()?.exists ?? 0);
  const uids = store.getEmailCacheUids(account.id, mailboxId);
  if (uids.length !== exists) return null;
  if (justSelected) uidnext = Math.max(uidnext, selectedNext);
  if (uidnext !== scan.uidnext || exists !== scan.messages) {
    store.putMailboxScan({
      account_id: account.id, mailbox_id: mailboxId, uidvalidity, uidnext, messages: exists, scanned_at: Date.now(),
    });
  }
  return uids.sort((a, b) => a - b);
}

// The thread index can catch up from new UIDs; it must not list every UID to
// notice a small count drift.
export const LARGE_MAILBOX_MESSAGES = 20_000;

/** Whether a count mismatch should be repaired with `SEARCH ALL`. An empty folder still reconciles, without a search. */
export function shouldReconcileUidsBySearch(exists: number, cachedCount: number): boolean {
  if (cachedCount === exists) return false;
  if (exists > LARGE_MAILBOX_MESSAGES) return false;
  return true;
}

export interface IncrementalScanPlan {
  ranges: Array<{ start: number; end: number | null }>;
  uidnext: number;
}

/**
 * How to catch a folder up. A large folder that already has a scan, and is
 * more than 2,000 UIDs behind, fetches the newest 500 and the next 500 of the
 * backlog. The saved uidnext moves only through the backlog, so a later scan
 * continues into the hole. Expunged UIDs can still linger, because `SEARCH ALL`
 * stays skipped on these folders.
 */
export function incrementalScan(
  exists: number,
  startUid: number,
  uidNext: number,
  hasPriorScan: boolean,
): IncrementalScanPlan {
  const capped = hasPriorScan && exists > LARGE_MAILBOX_MESSAGES && uidNext - startUid > 2_000;
  if (!capped) return { ranges: [{ start: startUid, end: null }], uidnext: uidNext };
  const tail = Math.max(startUid, uidNext - 500);
  const uidnext = Math.min(uidNext, startUid + 500);
  const ranges: IncrementalScanPlan["ranges"] = [{ start: startUid, end: uidnext - 1 }];
  if (tail > uidnext - 1) ranges.push({ start: tail, end: null });
  return { ranges, uidnext };
}


// Bring the email_cache rows for one folder up to date with the live mailbox.
// Assumes the mailbox is already SELECTed on `client`.
async function syncMailboxScan(
  client: ImapFlow,
  account: AccountRow,
  mailboxId: number,
  store: Store,
): Promise<void> {
  const mb = client.mailbox && typeof client.mailbox === "object" ? client.mailbox : null;
  if (!mb) return;
  const uidvalidity = Number((mb as { uidValidity?: number | bigint }).uidValidity ?? 0);
  const uidNext = Number((mb as { uidNext?: number | bigint }).uidNext ?? 0);
  const exists = Number((mb as { exists?: number }).exists ?? 0);

  const scan = store.getMailboxScan(account.id, mailboxId);
  if (scan && scan.uidvalidity === uidvalidity && scan.uidnext === uidNext && scan.messages === exists) {
    return; // nothing arrived, nothing expunged
  }

  let startUid = 1;
  if (scan && scan.uidvalidity === uidvalidity) {
    startUid = Math.max(1, scan.uidnext);
  } else if (scan) {
    // uidvalidity rolled: every cached row for this folder is garbage.
    store.purgeEmailCacheMailbox(account.id, mailboxId);
  }

  const hasPriorScan = scan != null && scan.uidvalidity === uidvalidity;
  const plan = incrementalScan(exists, startUid, uidNext, hasPriorScan);
  if (exists > 0) {
    for (const range of plan.ranges) {
      if (range.end != null && range.end < range.start) continue;
      if (range.end == null && uidNext <= range.start) continue;
      const spec = range.end == null ? `${range.start}:*` : `${range.start}:${range.end}`;
      const upserts: EmailCacheUpsert[] = [];
      for await (const msg of client.fetch(
        spec,
        scanQuery(account),
        { uid: true },
      )) {
        if (msg.uid == null || msg.uid < range.start || (range.end != null && msg.uid > range.end)) continue;
        const row = scanRow(msg, account, mailboxId, uidvalidity);
        if (row) upserts.push(row);
      }
      store.upsertEmailCacheRows(upserts);
    }
  }

  // Reconcile expunges (and self-heal any cache gaps): only when the row
  // count disagrees with EXISTS, ask the server for the live UID set.
  // Count first: the UID list of a large folder is only worth loading when
  // there is something to reconcile.
  if (shouldReconcileUidsBySearch(exists, store.countEmailCacheRows(account.id, mailboxId))) {
    const cachedUids = store.getEmailCacheUids(account.id, mailboxId);
    const searchResult = exists > 0 ? await client.search({ all: true }, { uid: true }) : [];
    const live = new Set(Array.isArray(searchResult) ? (searchResult as number[]) : []);
    const stale = cachedUids.filter((uid) => !live.has(uid));
    store.deleteEmailCacheUids(account.id, mailboxId, stale);
    const cachedSet = new Set(cachedUids);
    const gaps = [...live].filter((uid) => !cachedSet.has(uid));
    if (gaps.length > 0) {
      const upserts: EmailCacheUpsert[] = [];
      for await (const msg of fetchByUid(
        client,
        gaps,
        scanQuery(account),
      )) {
        const row = scanRow(msg, account, mailboxId, uidvalidity);
        if (row) upserts.push(row);
      }
      store.upsertEmailCacheRows(upserts);
    }
  }

  store.putMailboxScan({
    account_id: account.id,
    mailbox_id: mailboxId,
    uidvalidity,
    uidnext: plan.uidnext,
    messages: exists,
    scanned_at: Date.now(),
  });
}

async function refreshThreadScan(ctx: ThreadCtx, wantFlags: boolean): Promise<ThreadScan> {
  const cached = scanCache.get(ctx.account.id);
  const now = Date.now();
  const curState = ctx.store.getState(ctx.account.id, "email");
  if (
    cached &&
    cached.expiresAt > now &&
    cached.emailState === curState &&
    (!wantFlags || cached.hasFlags)
  ) {
    return cached;
  }

  // One build per account at a time: a request that arrives mid-build waits
  // for it rather than walking the same folders again on another connection.
  const running = inflight.get(ctx.account.id);
  if (running) {
    await running.catch(() => {});
    return refreshThreadScan(ctx, wantFlags);
  }
  const build = scanThreadMailboxes(ctx, wantFlags, curState);
  inflight.set(ctx.account.id, build);
  try {
    return await build;
  } finally {
    inflight.delete(ctx.account.id);
  }
}

async function scanThreadMailboxes(
  ctx: ThreadCtx,
  wantFlags: boolean,
  curState: number,
): Promise<ThreadScan> {
  // Long scans ride the bulk connection so they don't queue behind (or hold
  // up) interactive method calls sharing the request-path connection. The
  // lease is held for the whole scan and returned however this exits.
  const lease = ctx.pool ? await ctx.pool.acquire(ctx.account, "bulk") : null;
  const client = lease?.client ?? ctx.client;
  if (!client) throw new Error("thread scan requires an IMAP connection");
  try {

    // A fresh LIST reports every folder's UIDVALIDITY, UIDNEXT and count in one
    // round trip (LIST-STATUS); only folders where those moved get SELECTed.
    // Before, each build SELECTed every non-empty folder, and on Gmail, where
    // every label is a folder, that alone took tens of seconds.
    const all = await listMailboxes(client, ctx.account, ctx.store, { force: true });
    const rows = ctx.store
      .prep(`SELECT id, name, uidvalidity FROM mailbox WHERE account_id = ?`)
      .all(ctx.account.id) as { id: number; name: string; uidvalidity: number }[];
    const rowById = new Map(rows.map((r) => [r.id, r] as const));

    const flagsByEmail = new Map<string, Set<string>>();
    for (const m of all) {
      const mailboxIdx = decodeMailboxId(m.id).mailboxIdx;
      const row = rowById.get(mailboxIdx);
      if (!row) continue;
      const scan = ctx.store.getMailboxScan(ctx.account.id, mailboxIdx);
      if (m.totalEmails === 0 && (scan?.messages ?? 0) === 0) continue;
      // Flags are mutable and not in the scan, so a flags build still reads them.
      const live = liveMailboxStatus(ctx.account.id, row.name);
      const statusKey = `${ctx.account.id}:${mailboxIdx}`;
      if (!wantFlags && live && scan && (sameAsLastScan(live, scan) || (scan.uidnext >= live.uidNext && sameStatus(live, statusAtScan.get(statusKey))))) continue;
      try {
        await withMailbox(client, row.name, async () => {
          await syncMailboxScan(client, ctx.account, mailboxIdx, ctx.store);
          if (wantFlags) {
            const mb = client.mailbox && typeof client.mailbox === "object" ? client.mailbox : null;
            const uidvalidity = Number(
              (mb as { uidValidity?: number | bigint } | null)?.uidValidity ?? row.uidvalidity,
            );
            const exists = Number((mb as { exists?: number } | null)?.exists ?? 0);
            if (exists > 0) {
              for await (const msg of client.fetch("1:*", { uid: true, flags: true }, { uid: true })) {
                if (msg.uid == null) continue;
                const eid = encodeEmailId({
                  accountIdx: ctx.account.id,
                  mailboxIdx,
                  uidvalidity,
                  uid: msg.uid,
                });
                flagsByEmail.set(eid, msg.flags ? new Set(msg.flags) : new Set());
              }
            }
          }
        });
        // The folder is up to date as of this LIST, or later.
        if (live && ctx.store.getMailboxScan(ctx.account.id, mailboxIdx)?.uidnext === live.uidNext) statusAtScan.set(statusKey, live);
      } catch (e) {
        // Skip folders we can't open; the index just won't include them.
        log.warn(
          { mailbox: row.name, err: (e as Error).message },
          "thread scan: skipping mailbox",
        );
      }
    }

    const scan: ThreadScan = {
      expiresAt: Date.now() + INDEX_TTL_MS,
      emailState: curState,
      hasFlags: wantFlags,
      flagsByEmail,
    };
    scanCache.set(ctx.account.id, scan);
    return scan;
  } finally {
    lease?.release();
  }
}

export async function buildThreadIndex(
  ctx: ThreadCtx,
  opts: { withFlags?: boolean } = {},
): Promise<ThreadIndex> {
  const scan = await refreshThreadScan(ctx, opts.withFlags === true);
  const cached = indexCache.get(ctx.account.id);
  if (cached?.scan === scan) return cached.index;

  const index: ThreadIndex = {
    members: new Map(),
    byEmail: new Map(),
    flagsByEmail: scan.flagsByEmail,
  };
  // Rows come back ordered by internaldate ascending (RFC 8621 §3 order).
  for (const row of ctx.store.iterateThreadIndexRows(ctx.account.id)) {
    const id = addThreadMember(index.members, ctx.account.id, row);
    index.byEmail.set(id, row.thread_id);
  }
  scan.expiresAt = Date.now() + INDEX_TTL_MS;
  indexCache.set(ctx.account.id, { scan, index });
  return index;
}

// emailId -> threadId without the account-wide index.
//
// buildThreadIndex materialises every cached row of the account in memory. On
// a large mailbox (480,000 rows here) that is several seconds during which the
// process answers nothing, and the result only lives for INDEX_TTL_MS. A
// message list needs the threads of one folder, and Thread/changes those of a
// handful of emails, so read exactly that from the cache table: the first
// lookups in a folder are single-row reads, and a folder that keeps being
// asked about is loaded once (primary-key range, no sort).
const POINT_LOOKUPS_PER_FOLDER = 64;

// A loaded folder is kept until its scan row moves. Thread ids never change
// for a UID, and every arrival or expunge the scan sees rewrites that row, so
// a kept entry is never wrong, at worst incomplete (see the miss handling in
// cachedThreadLookup). A few folders only: the largest one here is 250,000
// entries.
const FOLDER_THREADS_KEPT = 4;
const folderThreads = new Map<string, { stamp: string; byUid: Map<number, string> }>();

function loadFolderThreads(
  store: Store,
  accountId: number,
  mailboxIdx: number,
  uidvalidity: number,
): Map<number, string> {
  const key = `${accountId}:${mailboxIdx}:${uidvalidity}`;
  const scan = store.getMailboxScan(accountId, mailboxIdx);
  const stamp = scan ? `${scan.uidvalidity}:${scan.uidnext}:${scan.messages}:${scan.scanned_at}` : null;
  const kept = folderThreads.get(key);
  if (kept && stamp !== null && kept.stamp === stamp) {
    folderThreads.delete(key);          // most recently used last
    folderThreads.set(key, kept);
    return kept.byUid;
  }
  folderThreads.delete(key);
  const byUid = store.getThreadIdsByUid(accountId, mailboxIdx, uidvalidity);
  if (stamp !== null) {
    folderThreads.set(key, { stamp, byUid });
    while (folderThreads.size > FOLDER_THREADS_KEPT) {
      folderThreads.delete(folderThreads.keys().next().value as string);
    }
  }
  return byUid;
}

export function cachedThreadLookup(
  store: Store,
  accountId: number,
): (emailId: string) => string | undefined {
  const folders = new Map<string, { asked: number; all: Map<number, string> | null }>();
  return (emailId) => {
    let parts;
    try { parts = decodeEmailId(emailId); } catch { return undefined; }
    if (parts.accountIdx !== accountId) return undefined;
    const key = `${parts.mailboxIdx}:${parts.uidvalidity}`;
    let folder = folders.get(key);
    if (!folder) {
      folder = { asked: 0, all: null };
      folders.set(key, folder);
    }
    if (!folder.all && ++folder.asked > POINT_LOOKUPS_PER_FOLDER) {
      folder.all = loadFolderThreads(store, accountId, parts.mailboxIdx, parts.uidvalidity);
    }
    // A kept folder can lack a row that Email/get cached after it was loaded
    // (that path writes thread ids too, without touching the scan row), so a
    // miss is settled by the table.
    return folder.all?.get(parts.uid)
      ?? store.getThreadId(accountId, parts.mailboxIdx, parts.uidvalidity, parts.uid);
  };
}

// Same freshness as buildThreadIndex (the folder scan is brought up to date
// first), without building the index.
export async function threadLookup(ctx: ThreadCtx): Promise<(emailId: string) => string | undefined> {
  await refreshThreadScan(ctx, false);
  return cachedThreadLookup(ctx.store, ctx.account.id);
}

// Thread ids for a message list of ONE folder.
//
// A thread id is derived from the message's own headers, so collapsing a
// folder's list needs that folder's rows and nothing else. The account-wide
// scan behind threadLookup starts with a LIST-STATUS of every folder, which
// Gmail answers in one to three seconds; here the folder is already selected
// by the search that produced the list, so "did anything arrive" is a
// comparison with no round trip, and new mail costs one header FETCH of the
// new UIDs. Membership across folders (Thread/get) keeps its own refresh.
//
// A folder that was never scanned, or whose UIDVALIDITY changed, still takes
// the full scan: its first header walk belongs on the bulk connection.
export async function folderThreadLookup(
  ctx: ThreadCtx,
  client: ImapFlow,
  mailboxIdx: number,
  mailboxName: string,
): Promise<(emailId: string) => string | undefined> {
  const scan = ctx.store.getMailboxScan(ctx.account.id, mailboxIdx);
  let synced = false;
  if (scan) {
    try {
      await withMailbox(client, mailboxName, async () => {
        const mb = client.mailbox && typeof client.mailbox === "object" ? client.mailbox : null;
        const uidvalidity = Number((mb as { uidValidity?: number | bigint } | null)?.uidValidity ?? 0);
        if (!mb || uidvalidity !== scan.uidvalidity) return;
        await syncMailboxScan(client, ctx.account, mailboxIdx, ctx.store);
        synced = true;
      });
    } catch (e) {
      log.warn({ mailbox: mailboxName, err: (e as Error).message }, "folder thread sync failed, using the full scan");
    }
  }
  if (!synced) return threadLookup(ctx);
  return cachedThreadLookup(ctx.store, ctx.account.id);
}

function addThreadMember(
  members: Map<string, string[]>,
  accountId: number,
  row: { thread_id: string; mailbox_id: number; uidvalidity: number; uid: number },
): string {
  const id = encodeEmailId({
    accountIdx: accountId,
    mailboxIdx: row.mailbox_id,
    uidvalidity: row.uidvalidity,
    uid: row.uid,
  });
  const thread = members.get(row.thread_id);
  if (thread) thread.push(id);
  else members.set(row.thread_id, [id]);
  return id;
}

function refreshThreadScanInBackground(ctx: ThreadCtx): void {
  const id = ctx.account.id;
  const now = Date.now();
  // A detached scan needs its own bulk lease. Coalesce page loads and allow
  // a new attempt after the interval even if the last refresh failed.
  if (!ctx.pool || inflight.has(id) || now < (nextBackgroundScan.get(id) ?? 0)) return;
  nextBackgroundScan.set(id, now + BACKGROUND_SCAN_INTERVAL_MS);
  void refreshThreadScan(ctx, false).catch((err: unknown) => {
    log.warn({ accountId: id, err }, "background thread scan failed");
  });
}

function accountHasBeenScanned(ctx: ThreadCtx): boolean {
  const missing = ctx.store
    .prep(
      `SELECT COUNT(*) AS n FROM mailbox m
       LEFT JOIN mailbox_scan s ON s.account_id = m.account_id AND s.mailbox_id = m.id
       WHERE m.account_id = ? AND m.total > 0 AND s.mailbox_id IS NULL`,
    )
    .get(ctx.account.id) as { n: number };
  const scans = ctx.store
    .prep(`SELECT COUNT(*) AS n FROM mailbox_scan WHERE account_id = ?`)
    .get(ctx.account.id) as { n: number };
  return scans.n > 0 && missing.n === 0;
}

export async function threadGet(
  args: ThreadGetArgs,
  ctx: ThreadCtx,
  options: { fromMessageList?: boolean } = {},
): Promise<{ accountId: string; state: string; list: ThreadJson[]; notFound: string[] }> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const list: ThreadJson[] = [];
  const notFound: string[] = [];
  const ids = args.ids ?? [];
  const gmail = ctx.account.kind === "gmail";
  let byThread = readThreadMembers(ctx, ids);
  if (ids.length > 0 && !gmail && (!accountHasBeenScanned(ctx) || ids.some(id => !byThread.has(id)))) {
    await refreshThreadScan(ctx, false);
    byThread = readThreadMembers(ctx, ids);
  }
  if (gmail && ids.length > 0) {
    // Email/get caches the current message. A known conversation can open
    // while its cross-folder membership catches up on the bulk connection.
    // A direct lookup for an unknown conversation still gets one live scan.
    if (!options.fromMessageList && ids.some((id) => !byThread.has(id))) {
      await refreshThreadScan(ctx, false);
      byThread = readThreadMembers(ctx, ids);
    } else {
      refreshThreadScanInBackground(ctx);
    }
  }
  for (const id of ids) {
    const members = byThread.get(id);
    if (members && members.length > 0) {
      list.push({ id, emailIds: members });
      continue;
    }
    // Backwards-compat: an emailId-shaped id from the old "thread of one"
    // fallback still resolves to a degenerate thread containing that email.
    try {
      const parts = decodeEmailId(id);
      if (parts.accountIdx === ctx.account.id) {
        list.push({ id, emailIds: [id] });
        continue;
      }
    } catch { /* not a valid email id */ }
    notFound.push(id);
  }
  return {
    accountId: args.accountId,
    state: encodeEmailState({ uidvalidity: 0, modseq: ctx.store.getState(ctx.account.id, "email") }),
    list,
    notFound,
  };
}

// The folders the webmail is showing, per account: those of the page it last
// listed, and the folder of the message it opened a moment ago (see
// noteFolderInUse).
const foldersInUse = new Map<number, { page: ReadonlySet<number>; opened?: { mailboxIdx: number; at: number } }>();
// A click sends the message's Email/get and the conversation's Thread/get at
// the same time. The folder of an opened message counts for that long: later
// it is the folder of an earlier click, not of this one.
const OPENED_FOR_MS = 3000;

/**
 * Record the folders a client is working in. Thread/get carries no folder, and
 * on Gmail it has to choose one copy of each message (see readThreadMembers).
 * `page`: the folder, or the folders, of the message list it just loaded.
 * `opened`: the folder of the one message it just opened.
 */
export function noteFolderInUse(accountId: number, how: "page" | "opened", mailboxIdxs: readonly number[]): void {
  if (mailboxIdxs.length === 0) return;
  if (how === "page") foldersInUse.set(accountId, { page: new Set(mailboxIdxs) });
  else {
    const was = foldersInUse.get(accountId);
    foldersInUse.set(accountId, { page: was?.page ?? new Set(), opened: { mailboxIdx: mailboxIdxs[0]!, at: Date.now() } });
  }
}

// Which copy of a Gmail message stands for it, when the message is in no
// folder the client is using: the folder a person would look for it in first.
// A label of the user's comes before Gmail's own views.
const COPY_ORDER: (string | null)[] = ["inbox", "sent", "drafts", null, "archive", "important", "flagged", "all", "junk", "trash"];

/**
 * The order of preference among the folders a Gmail message is filed under,
 * lowest first, by the folder's role alone: what a list over several folders
 * uses to show one copy of each message (emailQuery), and what Thread/get
 * falls back on.
 */
export function copyRankByRole(store: Store, accountId: number): (mailboxIdx: number) => number {
  const rows = store.prep(`SELECT id, role FROM mailbox WHERE account_id = ?`).all(accountId) as { id: number; role: string | null }[];
  const rank = new Map(rows.map((r) => {
    const i = COPY_ORDER.indexOf(r.role);
    return [r.id, i < 0 ? COPY_ORDER.indexOf(null) : i] as const;
  }));
  return (mailboxIdx) => rank.get(mailboxIdx) ?? COPY_ORDER.length;
}

// For Thread/get: the folder of the message opened a moment ago first, then
// the folders of the page (among several, by role: the copy the page itself
// lists), then by role.
function copyRank(ctx: ThreadCtx): (mailboxIdx: number) => number {
  const byRole = copyRankByRole(ctx.store, ctx.account.id);
  const inUse = foldersInUse.get(ctx.account.id);
  const opened = inUse?.opened && Date.now() - inUse.opened.at < OPENED_FOR_MS ? inUse.opened.mailboxIdx : undefined;
  return (mailboxIdx) =>
    mailboxIdx === opened ? -200 : inUse?.page.has(mailboxIdx) ? byRole(mailboxIdx) - 100 : byRole(mailboxIdx);
}

/**
 * The emails of each thread, oldest first.
 *
 * Gmail files one message under several labels and over IMAP each label is a
 * folder, so the cache has a row per folder for it and a conversation listed
 * every message once per folder: three times for one in Inbox, All Mail and
 * Important. Rows with the same X-GM-MSGID are one message (see emailGet);
 * one of them is listed.
 *
 * Which one matters to the webmail. Bulwark opens a conversation with a
 * Thread/get that names no folder and then looks for the message that was
 * clicked among the thread's emails by id; when it is not there it shows that
 * message alone. Moving a conversation likewise takes the thread's emails that
 * are in the folder it is moved from. So the copy listed is the one in the
 * folder the client is using (see copyRank), and otherwise the one in the
 * folder that comes first in COPY_ORDER. A client with two folders of one
 * Gmail account open at once (two tabs) can be answered for the other folder
 * when the Thread/get arrives before the message's own Email/get; a
 * conversation then opens on the clicked message alone.
 *
 * Rows without the id yet (see imap/gmailIds.ts) are all listed, as before.
 * Other servers: every row is its own message.
 */
function readThreadMembers(ctx: ThreadCtx, ids: string[]): Map<string, string[]> {
  const members = new Map<string, string[]>();
  if (ctx.account.kind !== "gmail") {
    for (const row of ctx.store.iterateThreadMembers(ctx.account.id, ids)) {
      addThreadMember(members, ctx.account.id, row);
    }
    return members;
  }
  let rank: ((mailboxIdx: number) => number) | null = null;
  const threads = new Map<string, ThreadIndexRow[]>();
  const listedAt = new Map<string, number>();
  for (const row of ctx.store.iterateThreadMembers(ctx.account.id, ids)) {
    let list = threads.get(row.thread_id);
    if (!list) threads.set(row.thread_id, (list = []));
    const key = row.gm_msgid ? `${row.thread_id}\n${row.gm_msgid}` : null;
    const at = key === null ? undefined : listedAt.get(key);
    if (key === null || at === undefined) {
      if (key !== null) listedAt.set(key, list.length);
      list.push(row);
      continue;
    }
    const listed = list[at]!;
    // Two rows of ONE folder are two messages, whatever their ids say.
    if (listed.mailbox_id === row.mailbox_id) list.push(row);
    else if ((rank ??= copyRank(ctx))(row.mailbox_id) < rank(listed.mailbox_id)) list[at] = row;
  }
  for (const list of threads.values()) {
    for (const row of list) addThreadMember(members, ctx.account.id, row);
  }
  return members;
}

// Surface for Email/query collapseThreads.
export function getCachedThreadIndex(accountId: number): ThreadIndex | null {
  const c = indexCache.get(accountId);
  return c ? c.index : null;
}

// Thread/changes is derived from the email-level change log: any email-level
// mutation lifts to a thread-level event for the affected thread. We resolve
// each email id to its threadId via the thread index — built on demand and
// cached for a few seconds. When the log can't reach back to sinceState, we
// fall back to `cannotCalculateChanges` rather than guessing.
export async function threadChanges(
  args: { accountId: string; sinceState: string },
  ctx: ThreadCtx,
): Promise<ChangesResponse> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const currentNumeric = ctx.store.getState(ctx.account.id, "email");
  const currentRaw = encodeEmailState({ uidvalidity: 0, modseq: currentNumeric });
  if (args.sinceState === currentRaw) {
    return {
      accountId: args.accountId,
      oldState: currentRaw,
      newState: currentRaw,
      hasMoreChanges: false,
      created: [], updated: [], destroyed: [],
    };
  }
  const decoded = (() => {
    try { return decodeEmailState(args.sinceState).modseq; } catch { return null; }
  })();
  if (decoded === null) throw cannotCalculateChanges();
  const entries = ctx.store.entriesSince(ctx.account.id, "email", decoded, currentNumeric);
  if (!entries) throw cannotCalculateChanges();

  const threadOf = await threadLookup(ctx);
  const created = new Set<string>();
  const updated = new Set<string>();
  const destroyed = new Set<string>();
  // Track whether each affected thread had members BEFORE the window — for
  // the simple "thread didn't exist before" → "created" classification.
  // Without snapshotting the index pre-window we approximate: a thread is
  // created if its CURRENT membership equals the set of created emails seen
  // in this window; otherwise it's updated.
  const threadsTouched = new Map<string, { hadCreate: boolean; hadDestroy: boolean }>();
  for (const e of entries) {
    let tid = threadOf(e.id);
    if (!tid) {
      // Email destroyed and no longer in the index — fall back to using its
      // own id as the thread id (matches the degenerate single-message
      // thread case). Safe because the upstream tests just check membership.
      tid = e.id;
    }
    const t = threadsTouched.get(tid) ?? { hadCreate: false, hadDestroy: false };
    if (e.action === "created") t.hadCreate = true;
    if (e.action === "destroyed") t.hadDestroy = true;
    threadsTouched.set(tid, t);
  }
  const liveCounts = ctx.store.countThreadMembers(ctx.account.id, [...threadsTouched.keys()]);
  for (const [tid, t] of threadsTouched) {
    const liveCount = liveCounts.get(tid) ?? 0;
    if (liveCount === 0 && t.hadDestroy) destroyed.add(tid);
    else if (t.hadCreate && liveCount > 0) {
      // If we logged a `created` and the thread now exists, treat it as a
      // newly-visible thread from the client's perspective. This is the
      // correct call when `liveCount === 1` (the new email IS the thread)
      // and a defensible approximation when we appended to an existing
      // thread (the spec lets `created` imply "newly visible").
      if (liveCount === 1) created.add(tid);
      else updated.add(tid);
    } else {
      updated.add(tid);
    }
  }
  return {
    accountId: args.accountId,
    oldState: args.sinceState,
    newState: currentRaw,
    hasMoreChanges: false,
    created: [...created],
    updated: [...updated],
    destroyed: [...destroyed],
  };
}
