import type { ImapFlow } from "imapflow";
import type { AccountRow, Store, EmailCacheUpsert } from "../../state/store.js";
import type { ImapPool } from "../../imap/pool.js";
import { decodeEmailId, decodeMailboxId, encodeBlobId, encodeEmailId, encodeMailboxId } from "../../mapping/ids.js";
import { encodeEmailState } from "../../state/states.js";
import { dateMs, emailFromRowOfCopy, fetchEmailsBatch, isoDate, wantsBodyValues, type BodyFetchOpts, type JmapEmail } from "../../imap/fetcher.js";
import { withMailbox } from "../../imap/client.js";
import { fetchByUid } from "../../imap/uids.js";
import { JmapError, accountNotFound, invalidArguments, notFound, unsupportedFilter, unsupportedSort } from "../errors.js";
import { compileFilter, filterKeywords, isTagCountQuery, splitFolderChoice, UnsupportedFilter, wantsOnlyUnread, type Filter } from "../../imap/search.js";
import { listMailboxes, liveMailboxStatus, recordMailboxUpdates, refreshMailboxCounts, type LiveMailboxStatus } from "./mailbox.js";
import { log } from "../../util/log.js";
import { mapWithConcurrency } from "../../util/concurrency.js";
import { asMessageIds, parseHeaderBlock, headersToEmailHeaders, projectHeaderProp } from "../../imap/headers.js";
import { buildThreadIndex, copyRankByRole, folderThreadLookup, scannedFolderUids, threadLookup } from "./threads.js";
import { keywordToFlag } from "../../mapping/flags.js";
import { isGmailAccountWideContentSearch } from "../gmailSearch.js";
import { unescapePointerToken } from "../refs.js";
import { buildRfc822, checkEmailCreate, MissingBlobError, type BodyStructurePart, type JmapEmailCreate } from "../../mapping/buildMime.js";
import { readBlob } from "../blobs.js";
import { MAX_SIZE_ATTACHMENTS_PER_EMAIL } from "../capabilities.js";
import {
  changesFromLog,
  changesOrCannotCalculate,
  queryChangesOrCannotCalculate,
  type ChangesResponse,
  type QueryChangesResponse,
  resolveQueryStart,
} from "./_shared.js";
import { decodeCounterState, decodeEmailState } from "../../state/states.js";

// Shared handler context. `pool` is optional (unit tests construct contexts
// without one); when present, long-running scans ride the bulk connection.
interface MailCtx {
  account: AccountRow;
  client: ImapFlow;
  store: Store;
  pool?: ImapPool;
}

export interface EmailQueryArgs {
  accountId: string;
  filter?: Filter;
  sort?: { property: string; isAscending?: boolean }[];
  position?: number;
  limit?: number;
  collapseThreads?: boolean;
  // Anchor-based paging (RFC 8620 §5.5). When `anchor` is set, `position` is
  // ignored — paging starts at the anchor's offset (plus anchorOffset).
  anchor?: string;
  anchorOffset?: number;
  calculateTotal?: boolean;
}

// We honor any of the JMAP-defined sort properties: receivedAt (the fast
// path; equivalent to UID order in single-mailbox queries) plus size, from,
// to, subject, sentAt, hasKeyword. Anything else falls through to
// unsupportedSort. Non-receivedAt sorts trigger a per-match FETCH; that's
// fine for the v0.1 scale but a server-side SORT extension would be the
// long-term win on huge mailboxes.
const SUPPORTED_SORT_PROPS = new Set([
  "receivedAt",
  "size",
  "from",
  "to",
  "subject",
  "sentAt",
  "hasKeyword",
]);

const FETCH_SORT_PROPS = new Set(["size", "from", "to", "subject", "sentAt", "hasKeyword"]);

// Per-mailbox SEARCH-result cache. The same client typically issues
// `Email/query { position: 0, limit: 50 }`, then `position: 50`, then
// `position: 100`, etc., scrolling through a folder. Each one used to
// re-issue an IMAP SEARCH; with this cache they reuse one round trip until
// either the mailbox state moves or the TTL expires.
//
// Cache key includes a stable filter hash + uidvalidity so a new mailbox
// (UIDVALIDITY rolled, e.g. recreate) automatically invalidates entries.
interface SearchCacheEntry {
  uids: number[];
  modseq: number;
  /** The account's Email state when cached: IDLE moves it on new mail. */
  emailState: number;
  expiresAt: number;
}
const searchCache = new Map<string, SearchCacheEntry>();
const SEARCH_CACHE_TTL_MS = 30_000;
const SEARCH_CACHE_MAX = 256;

function searchCacheKey(
  accountId: number,
  mailboxIdx: number,
  uidvalidity: number,
  filter: Filter,
): string {
  return `${accountId}|${mailboxIdx}|${uidvalidity}|${stableHash(filter)}`;
}

// Bulwark's tag counters (isTagCountQuery) ask, for every tag, how many
// messages of the whole account carry it: one SELECT and one SEARCH per folder
// and per counter, 10-50 s per tag on a large Gmail account, repeated at every
// page load. The hits of each folder are therefore kept between requests and
// the folder is searched again only when it changed:
//  - the folder's HIGHESTMODSEQ from LIST-STATUS is the same: nothing changed;
//  - Gmail only (its HIGHESTMODSEQ is one value for the whole account, so it
//    moves with every message anywhere): UIDVALIDITY, UIDNEXT, the message
//    count and the unseen count are the same, for at most
//    FOLDER_COUNT_MAX_AGE_MS. Those four do not see a `$label:` keyword put on
//    a message that was already there, so Email/set drops the kept counts of
//    every label it touches (invalidateFolderCounts). A label changed by
//    another IMAP client is seen when the entry expires.
interface FolderCountEntry {
  found: SortableHit[];
  counts: string;
  modseq?: string;
  labels: string[];
  storedAt: number;
  /** Last time a query of its own read or stored it; a refresh by another counter does not count. */
  lastUsed: number;
  /** What it takes to search the folder again for this entry. */
  scan: FolderScan;
  /** Fresh only while HIGHESTMODSEQ stands: its filter asks about a flag other than read/unread and `$label:`. */
  strict?: boolean;
}

// Marks the kept results of a query over a choice of folders whose filter asks
// about a keyword: any keyword written through Email/set drops them.
const ANY_KEYWORD = "*";

/** Forget the kept results of folder-choice queries that depend on keywords (see ANY_KEYWORD). */
function dropKeptKeywordResults(accountId: number): void {
  const prefix = `${accountId}|`;
  for (const [k, entry] of folderCounts) {
    if (k.startsWith(prefix) && entry.labels.includes(ANY_KEYWORD)) folderCounts.delete(k);
  }
}
const folderCounts = new Map<string, FolderCountEntry>();
const folderCountGeneration = new Map<number, number>();
export const FOLDER_COUNT_MAX_AGE_MS = 30 * 60_000;
const FOLDER_COUNT_MAX = 2000;

// The counters of one page load run one after another, and a folder that
// changed is stale for all of them: each one paid its own SELECT of the same
// folders (0.3-0.6 s each on a large Gmail folder, 14 counters times 3 folders
// for one new message). The counter that selects a changed folder therefore
// also searches it for the other kept counters while it is selected, so they
// find their entry fresh. Only counters asked for in the last
// FOLDER_COUNT_RECENT_MS: a tag that was removed stops costing searches.
export const FOLDER_COUNT_RECENT_MS = 15 * 60_000;
const FOLDER_COUNT_REFRESH_MAX = 64;

function folderCountStamp(live: LiveMailboxStatus): string {
  return `${live.uidValidity}:${live.uidNext}:${live.messages}:${live.unseen ?? "?"}`;
}

function folderCountFresh(entry: FolderCountEntry, live: LiveMailboxStatus, gmail: boolean): boolean {
  if (entry.modseq !== undefined && entry.modseq === live.highestModseq && entry.counts === folderCountStamp(live)) return true;
  // The four counts do not see a flag put on a message that was already there.
  if (entry.strict) return false;
  return gmail && live.unseen !== undefined && entry.counts === folderCountStamp(live) &&
    Date.now() - entry.storedAt < FOLDER_COUNT_MAX_AGE_MS;
}

function keptFolderCount(key: string, live: LiveMailboxStatus, gmail: boolean): SortableHit[] | undefined {
  const entry = folderCounts.get(key);
  if (!entry) return undefined;
  if (folderCountFresh(entry, live, gmail)) {
    entry.lastUsed = Date.now();
    return entry.found;
  }
  folderCounts.delete(key);
  return undefined;
}

function storeFolderCount(key: string, entry: FolderCountEntry): void {
  folderCounts.delete(key);
  folderCounts.set(key, entry);
  // Map keeps insertion order: the oldest entries go first.
  for (const k of folderCounts.keys()) {
    if (folderCounts.size <= FOLDER_COUNT_MAX) break;
    folderCounts.delete(k);
  }
}

// The other kept counts of a folder (`prefix` is the start of their key) that
// `live` shows stale and that were asked for lately, most recently used first.
function staleFolderCounts(
  prefix: string,
  except: string,
  live: LiveMailboxStatus,
  gmail: boolean,
): Array<[string, FolderCountEntry]> {
  const now = Date.now();
  const stale: Array<[string, FolderCountEntry]> = [];
  for (const [k, entry] of folderCounts) {
    if (
      k !== except && k.startsWith(prefix) && now - entry.lastUsed < FOLDER_COUNT_RECENT_MS &&
      !folderCountFresh(entry, live, gmail)
    ) stale.push([k, entry]);
  }
  return stale.sort((a, b) => b[1].lastUsed - a[1].lastUsed).slice(0, FOLDER_COUNT_REFRESH_MAX);
}

function labelKeywords(filter: Filter, out: string[] = []): string[] {
  if ("operator" in filter) for (const c of filter.conditions) labelKeywords(c, out);
  else for (const k of [filter.hasKeyword, filter.notKeyword]) if (k?.startsWith("$label:")) out.push(k);
  return out;
}

/**
 * Forget the kept tag counts of an account: those of the given `$label:`
 * keywords, or all of them. Walks in flight do not store what they found.
 */
export function invalidateFolderCounts(accountId: number, labels?: ReadonlySet<string>): void {
  folderCountGeneration.set(accountId, (folderCountGeneration.get(accountId) ?? 0) + 1);
  const prefix = `${accountId}|`;
  for (const [k, entry] of folderCounts) {
    if (k.startsWith(prefix) && (!labels || entry.labels.some((l) => labels.has(l)))) folderCounts.delete(k);
  }
}

/** The `$label:` keywords an Email/set update writes; null when it replaces `keywords` whole. */
export function updatedLabelKeywords(update: Record<string, unknown> | undefined): Set<string> | null {
  const labels = new Set<string>();
  for (const patch of Object.values(update ?? {})) {
    if (!patch || typeof patch !== "object") continue;
    for (const key of Object.keys(patch)) {
      if (key === "keywords") return null;
      if (key.startsWith("keywords/$label:")) labels.add(key.slice("keywords/".length).replace(/~1/g, "/").replace(/~0/g, "~"));
    }
  }
  return labels;
}

// Deterministic JSON: keys sorted at every level so logically-equal filters
// hash identically regardless of the property order the client used.
function stableHash(value: unknown): string {
  return JSON.stringify(value, (_k, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(v as Record<string, unknown>).sort()) {
        sorted[key] = (v as Record<string, unknown>)[key];
      }
      return sorted;
    }
    return v;
  });
}

function pruneSearchCache(): void {
  if (searchCache.size <= SEARCH_CACHE_MAX) return;
  // Map preserves insertion order; drop the oldest entries first.
  const drop = searchCache.size - SEARCH_CACHE_MAX;
  let i = 0;
  for (const k of searchCache.keys()) {
    if (i++ >= drop) break;
    searchCache.delete(k);
  }
}

// Whether `path` is already selected on the connection, so taking its lock
// sends no SELECT and the connection keeps the view it had.
function isOpen(client: ImapFlow, path: string): boolean {
  return typeof client.mailbox === "object" && client.mailbox !== null && client.mailbox.path === path;
}

/**
 * Before a write to messages of the selected folder: bring the connection up
 * to date when one of them is newer than the folder was when the connection
 * selected it. Such a message is not visible to the connection yet (see
 * emailGet), and a STORE or MOVE for a UID it cannot see changes nothing while
 * the server still answers OK: Email/set would report the message read, moved
 * or deleted when it was not. Opening a message right after it arrives marks
 * it read, which is exactly that case. Costs nothing for older messages.
 */
export async function seeArrivalsBeforeWrite(client: Pick<ImapFlow, "mailbox" | "noop">, uids: number[]): Promise<void> {
  const mailbox = client.mailbox && typeof client.mailbox === "object" ? client.mailbox : null;
  const nextAtSelect = Number((mailbox as { uidNext?: number } | null)?.uidNext ?? 0);
  if (nextAtSelect > 0 && uids.some((uid) => uid >= nextAtSelect)) await client.noop();
}

// The open folder's HIGHESTMODSEQ as imapflow last heard it, 0 without CONDSTORE.
function openModseq(client: ImapFlow): number {
  const status = client.mailbox && typeof client.mailbox === "object" ? client.mailbox : null;
  return Number((status as { highestModseq?: bigint } | null)?.highestModseq ?? 0n);
}

// UID SEARCH through the search cache. A pooled connection that already had
// the folder selected learns about new mail, and the new HIGHESTMODSEQ, only
// with its next command, so the modseq guard alone kept serving the old list.
// A hit therefore also needs the Email state unchanged (IDLE bumps it when
// mail arrives), and a miss on such a connection NOOPs before searching.
async function cachedSearch(
  client: ImapFlow,
  store: Store,
  accountId: number,
  cacheKey: string,
  imapFilter: ReturnType<typeof compileFilter>,
  wasOpen: boolean,
  wholeFolder?: (justSelected: boolean) => Promise<number[] | null>,
  onSearched?: (uids: number[]) => void,
): Promise<number[]> {
  const emailState = store.getState(accountId, "email");
  const cached = searchCache.get(cacheKey);
  if (cached && cached.modseq === openModseq(client) && cached.emailState === emailState && cached.expiresAt > Date.now()) {
    return cached.uids;
  }
  if (wasOpen) await client.noop();
  // A filter that is the whole folder is answered from the scan's rows when
  // they are the folder (see scannedFolderUids); otherwise the server searches.
  let uids = wholeFolder ? await wholeFolder(!wasOpen) : null;
  if (!uids) {
    const searchResult = await client.search(imapFilter, { uid: true });
    uids = Array.isArray(searchResult) ? (searchResult as number[]) : [];
    onSearched?.(uids);
  }
  searchCache.set(cacheKey, {
    uids,
    modseq: openModseq(client),
    emailState,
    expiresAt: Date.now() + SEARCH_CACHE_TTL_MS,
  });
  pruneSearchCache();
  return uids;
}

// Search results of the account-wide Email/query, per folder, kept for as
// long as the folder's HIGHESTMODSEQ in the last LIST-STATUS hasn't moved.
// Unlike searchCache this needs no SELECT to tell a hit, and a change in one
// folder leaves the others' entries alone: a client that counts a keyword
// across the account after every change (label counters) then searches only
// the folders that changed. Servers without CONDSTORE report no modseq and
// never get an entry. The message count and UIDNEXT must match as well: only
// a QRESYNC server has to move HIGHESTMODSEQ on an expunge (RFC 7162 §3.2),
// so on a CONDSTORE-only server a message moved out of the folder would
// otherwise stay in the result.
interface FolderSearchEntry {
  uids: number[];
  modseq: string | number;
  messages: number;
  uidNext: number;
  at: number;
}
const folderSearchCache = new Map<string, FolderSearchEntry>();
const FOLDER_SEARCH_CACHE_MAX = 2048;
// A query with no condition but inMailboxOtherThan returns every UID of every
// folder, so the entry count alone doesn't bound the memory: the UIDs of all
// entries together are kept under this many (about 8 MB).
export const FOLDER_SEARCH_CACHE_MAX_UIDS = 1_000_000;
const FOLDER_SEARCH_CACHE_TTL_MS = 10 * 60_000;
let folderSearchCacheUids = 0;

function dropFolderSearch(key: string): void {
  const e = folderSearchCache.get(key);
  if (!e) return;
  folderSearchCacheUids -= e.uids.length;
  folderSearchCache.delete(key);
}

/** Exported for tests. */
export function folderSearchHit(key: string, live: LiveMailboxStatus): number[] | null {
  if (!live.highestModseq) return null;
  const e = folderSearchCache.get(key);
  if (
    !e ||
    e.modseq !== live.highestModseq ||
    e.messages !== live.messages ||
    e.uidNext !== live.uidNext ||
    Date.now() - e.at > FOLDER_SEARCH_CACHE_TTL_MS
  ) {
    return null;
  }
  return e.uids;
}

/** Exported for tests. */
export function rememberFolderSearch(key: string, live: LiveMailboxStatus, uids: number[]): void {
  dropFolderSearch(key);
  if (!live.highestModseq || uids.length > FOLDER_SEARCH_CACHE_MAX_UIDS) return;
  folderSearchCache.set(key, { uids, modseq: live.highestModseq, messages: live.messages, uidNext: live.uidNext, at: Date.now() });
  folderSearchCacheUids += uids.length;
  // Map preserves insertion order and a stored key is re-inserted: drop the oldest first.
  while (folderSearchCache.size > FOLDER_SEARCH_CACHE_MAX || folderSearchCacheUids > FOLDER_SEARCH_CACHE_MAX_UIDS) {
    dropFolderSearch(folderSearchCache.keys().next().value!);
  }
}

/** Forget every folder search result (tests start each from scratch). */
export function resetFolderSearchCache(): void {
  folderSearchCache.clear();
  searchCache.clear();
  folderCounts.clear();
  folderSearchCacheUids = 0;
}

// Drop every cache entry for an account. Called after we mutate emails
// (Email/set, Email/import, Email/copy) — the next Email/query needs to see
// the new state, and imapflow's cached mailbox.highestModseq isn't always
// advanced on the same connection that did the APPEND, so the modseq guard
// alone can serve a stale answer.
function invalidateSearchCacheForAccount(accountId: number): void {
  const prefix = `${accountId}|`;
  for (const k of [...folderSearchCache.keys()]) if (k.startsWith(prefix)) dropFolderSearch(k);
  for (const k of [...searchCache.keys()]) {
    if (k.startsWith(prefix)) searchCache.delete(k);
  }
}

function findInMailbox(filter: Filter): string | null {
  if ("operator" in filter) {
    if (filter.operator !== "AND") return null;
    for (const c of filter.conditions) {
      const m = findInMailbox(c);
      if (m) return m;
    }
    return null;
  }
  return filter.inMailbox ?? null;
}

// Top-level hasAttachment (RFC 8621 §4.4.4). On non-gmail backends IMAP can't
// answer this directly, so we extract it here and apply it as a post-filter
// against per-message BODYSTRUCTURE.
function findHasAttachment(filter: Filter): boolean | null {
  if ("operator" in filter) {
    if (filter.operator !== "AND") return null;
    for (const c of filter.conditions) {
      const m = findHasAttachment(c);
      if (m !== null) return m;
    }
    return null;
  }
  return (filter as { hasAttachment?: boolean }).hasAttachment ?? null;
}

// Top-level noneInThreadHaveKeyword (RFC 8621 §4.4.4): "include emails whose
// thread contains no message bearing this keyword". We honor it as a post-
// filter against the thread index, so the IMAP search side can ignore it.
function findNoneInThreadHaveKeyword(filter: Filter): string | null {
  if ("operator" in filter) {
    if (filter.operator !== "AND") return null;
    for (const c of filter.conditions) {
      const m = findNoneInThreadHaveKeyword(c);
      if (m) return m;
    }
    return null;
  }
  return (filter as { noneInThreadHaveKeyword?: string }).noneInThreadHaveKeyword ?? null;
}

// Top-level inMailboxOtherThan; only AND trees recurse. RFC 8621 §4.4.4 lets a
// client say "anywhere except in these folders" — which only makes sense in the
// account-wide path, since the single-mailbox path already pins one folder.
function findInMailboxOtherThan(filter: Filter): string[] | null {
  if ("operator" in filter) {
    if (filter.operator !== "AND") return null;
    for (const c of filter.conditions) {
      const m = findInMailboxOtherThan(c);
      if (m) return m;
    }
    return null;
  }
  return filter.inMailboxOtherThan ?? null;
}

// An OR of bare inMailbox conditions, at the top or in an AND tree: "in any of
// these folders", as cross-account views (all unread, all starred) send it.
// IMAP SEARCH has no folder criterion, so the folders choose which ones the
// account-wide path searches and the OR leaves the IMAP filter.
function isInMailboxAny(filter: Filter): filter is { operator: "OR"; conditions: Array<{ inMailbox: string }> } {
  return (
    "operator" in filter &&
    filter.operator === "OR" &&
    filter.conditions.length > 0 &&
    filter.conditions.every(
      (c) => !("operator" in c) && Object.keys(c).length === 1 && typeof c.inMailbox === "string",
    )
  );
}

function findInMailboxAny(filter: Filter): string[] | null {
  if (isInMailboxAny(filter)) return filter.conditions.map((c) => c.inMailbox);
  if ("operator" in filter && filter.operator === "AND") {
    for (const c of filter.conditions) {
      const m = findInMailboxAny(c);
      if (m) return m;
    }
  }
  return null;
}

function withoutInMailboxAny(filter: Filter): Filter {
  if (isInMailboxAny(filter)) return {};
  if ("operator" in filter && filter.operator === "AND") {
    return { operator: "AND", conditions: filter.conditions.map(withoutInMailboxAny) };
  }
  return filter;
}

export async function emailQuery(
  args: EmailQueryArgs,
  ctx: MailCtx,
): Promise<{
  accountId: string;
  queryState: string;
  canCalculateChanges: boolean;
  position: number;
  total: number;
  ids: string[];
}> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const filter = args.filter ?? ({} as Filter);
  // Several folders at once (Bulwark's unified views): each named folder is
  // searched for the rest of the filter. See emailQueryAccountWideFull.
  const choice = splitFolderChoice(filter);
  const searched = choice ? choice.rest : filter;

  let imapFilter;
  try {
    imapFilter = compileFilter(withoutInMailboxAny(searched), {
      dialect: ctx.account.kind === "gmail" ? "gmail" : "generic",
    });
  } catch (e) {
    if (e instanceof UnsupportedFilter) throw unsupportedFilter(e.message);
    throw e;
  }

  for (const s of args.sort ?? []) {
    if (!SUPPORTED_SORT_PROPS.has(s.property)) throw unsupportedSort();
  }
  // Default JMAP order is unspecified; clients usually want newest-first.
  const sort = (args.sort ?? []) as SortSpec[];
  const needsFetch = sort.some((s) => FETCH_SORT_PROPS.has(s.property));
  const ascending = sort[0]?.isAscending === true;
  const lim = Math.min(args.limit ?? 50, 500);

  const inMailbox = choice ? null : findInMailbox(filter);
  let chosen: Set<number> | undefined;
  if (choice) {
    chosen = new Set();
    for (const enc of choice.mailboxes) {
      let m;
      try {
        m = decodeMailboxId(enc);
      } catch {
        throw invalidArguments(`invalid inMailbox id: ${enc}`);
      }
      if (m.accountIdx === ctx.account.id) chosen.add(m.mailboxIdx);
    }
  }
  // Every Gmail message is in All Mail except those in Trash and Spam, so an
  // account-wide search only needs those three folders, minus any the filter
  // excludes.
  let searchScope: Set<number> | null = null;
  const searchPlan =
    !choice && !inMailbox && ctx.account.kind === "gmail" ? isGmailAccountWideContentSearch(filter) : null;
  if (searchPlan) {
    const excludedAreTrashOrJunk = searchPlan.excludedIds.every((id) => {
      try {
        const mailboxIdx = decodeMailboxId(id).mailboxIdx;
        const excluded = ctx.store
          .prep(`SELECT role FROM mailbox WHERE id = ? AND account_id = ?`)
          .get(mailboxIdx, ctx.account.id) as { role: string | null } | undefined;
        return excluded?.role === "trash" || excluded?.role === "junk";
      } catch {
        return false;
      }
    });
    if (excludedAreTrashOrJunk) {
      const scoped = ctx.store
        .prep(`SELECT id, role FROM mailbox WHERE account_id = ? AND role IN ('all', 'trash', 'junk')`)
        .all(ctx.account.id) as { id: number; role: string }[];
      if (scoped.some((m) => m.role === "all")) searchScope = new Set(scoped.map((m) => m.id));
    }
  }
  const full = inMailbox
    ? await emailQuerySingleMailboxFull(ctx, filter, imapFilter, inMailbox, sort, ascending, needsFetch)
    : await emailQueryAccountWideFull(
        ctx, searched, imapFilter, sort, ascending, needsFetch,
        isTagCountQuery(args as unknown as Record<string, unknown>),
        chosen ?? searchScope ?? undefined,
      );

  let orderedIds = full.ids;

  const wantsHasAttachment = findHasAttachment(filter);
  // Gmail text search already compiles hasAttachment into X-GM-RAW. Fetching
  // BODYSTRUCTURE for every hit walks All Mail a second time.
  if (wantsHasAttachment !== null && ctx.account.kind !== "gmail") {
    orderedIds = await postFilterByHasAttachment(ctx, orderedIds, wantsHasAttachment);
  }

  const noneKw = findNoneInThreadHaveKeyword(filter);
  if (noneKw) {
    // Flags are mutable, so the index only carries them on request — this
    // filter is the one consumer that needs them.
    const indexed = await buildThreadIndex(ctx, { withFlags: true });
    let imapFlag: string;
    try {
      imapFlag = keywordToFlag(noneKw);
    } catch {
      imapFlag = noneKw;
    }
    const threadHasKeyword = new Map<string, boolean>();
    for (const [tid, members] of indexed.members) {
      let any = false;
      for (const eid of members) {
        const flags = indexed.flagsByEmail.get(eid);
        if (flags && flags.has(imapFlag)) { any = true; break; }
      }
      threadHasKeyword.set(tid, any);
    }
    orderedIds = orderedIds.filter((id) => {
      const tid = indexed.byEmail.get(id);
      if (!tid) return true; // unknown thread → don't drop
      return !threadHasKeyword.get(tid);
    });
  }

  if (args.collapseThreads === true) {
    // Only the threads of the listed emails are needed, not the account-wide
    // index (see cachedThreadLookup); for a single folder, only that folder
    // has to be current (see folderThreadLookup).
    const folder = inMailbox ? collapseFolder(ctx, inMailbox) : null;
    const threadOf = folder
      ? await folderThreadLookup(ctx, ctx.client, folder.mailboxIdx, folder.name)
      : await threadLookup(ctx);
    const seen = new Set<string>();
    const dedup: string[] = [];
    for (const id of orderedIds) {
      const tid = threadOf(id) ?? id;
      if (seen.has(tid)) continue;
      seen.add(tid);
      dedup.push(id);
    }
    orderedIds = dedup;
  }

  // A client anchors on the copy it was shown, which may not be the All Mail id.
  const anchor =
    searchScope && args.anchor !== undefined && !orderedIds.includes(args.anchor)
      ? orderedIds.find((id) => preferVisibleCopy(ctx, id) === args.anchor) ?? args.anchor
      : args.anchor;
  const start = resolveQueryStart(orderedIds, { ...args, anchor });
  const page = orderedIds.slice(start, start + lim);
  return {
    accountId: args.accountId,
    queryState: full.queryState,
    canCalculateChanges: false,
    position: start,
    total: orderedIds.length,
    ids: searchScope ? page.map((id) => preferVisibleCopy(ctx, id)) : page,
  };
}

function messageIdOf(headersRaw: Buffer | string | null | undefined): string | null {
  if (headersRaw == null) return null;
  const ids = asMessageIds(parseHeaderBlock(headersRaw), "Message-ID");
  return ids && ids.length > 0 ? ids[0]!.toLowerCase() : null;
}

function copyScore(role: string | null): number {
  if (role === "all" || role === "important") return 100;
  if (role === "inbox") return 0;
  if (role === "sent" || role === "drafts") return 1;
  return 10;
}

/** Point an All Mail hit at the same message in a smaller folder, when we know it. */
function preferVisibleCopy(ctx: MailCtx, emailId: string): string {
  let parts: { accountIdx: number; mailboxIdx: number; uidvalidity: number; uid: number };
  try {
    parts = decodeEmailId(emailId);
  } catch {
    return emailId;
  }
  const row = ctx.store
    .prep(
      `SELECT e.thread_id, e.uidvalidity, e.headers_raw FROM email_cache e
       INNER JOIN mailbox m ON m.id = e.mailbox_id AND m.account_id = e.account_id
       WHERE e.account_id = ? AND e.mailbox_id = ? AND e.uid = ? AND e.uidvalidity = ? AND m.role = 'all'`,
    )
    .get(ctx.account.id, parts.mailboxIdx, parts.uid, parts.uidvalidity) as
    | { thread_id: string | null; uidvalidity: number; headers_raw: Buffer | null }
    | undefined;
  const messageId = row ? messageIdOf(row.headers_raw) : null;
  if (!row?.thread_id || !messageId) return emailId;
  const mates = ctx.store
    .prep(
      `SELECT e.mailbox_id, e.uidvalidity, e.uid, e.headers_raw, m.role, m.total
       FROM email_cache e
       INNER JOIN mailbox m ON m.id = e.mailbox_id AND m.account_id = e.account_id
       WHERE e.account_id = ? AND e.thread_id = ?`,
    )
    .all(ctx.account.id, row.thread_id) as {
      mailbox_id: number;
      uidvalidity: number;
      uid: number;
      headers_raw: Buffer | null;
      role: string | null;
      total: number;
    }[];
  const same = mates.filter((mate) => messageIdOf(mate.headers_raw) === messageId);
  if (same.length === 0) return emailId;
  let best = same[0]!;
  for (const mate of same.slice(1)) {
    const better =
      copyScore(mate.role) < copyScore(best.role) ||
      (copyScore(mate.role) === copyScore(best.role) && mate.total < best.total);
    if (better) best = mate;
  }
  return encodeEmailId({
    accountIdx: ctx.account.id,
    mailboxIdx: best.mailbox_id,
    uidvalidity: best.uidvalidity,
    uid: best.uid,
  });
}

function collapseFolder(ctx: MailCtx, inMailbox: string): { mailboxIdx: number; name: string } | null {
  const mailboxIdx = decodeMailboxId(inMailbox).mailboxIdx;
  const row = ctx.store
    .prep(`SELECT name FROM mailbox WHERE id = ? AND account_id = ?`)
    .get(mailboxIdx, ctx.account.id) as { name: string } | undefined;
  return row ? { mailboxIdx, name: row.name } : null;
}

interface SortSpec { property: string; isAscending?: boolean; keyword?: string }
interface SortableHit {
  mailboxIdx: number;
  uidvalidity: number;
  uid: number;
  receivedAt?: number;
  size?: number;
  from?: string;
  to?: string;
  subject?: string;
  sentAt?: number;
  flags?: Set<string>;
}

function sortValue(h: SortableHit, prop: string, kw: string | undefined): number | string | boolean {
  switch (prop) {
    case "receivedAt": return h.receivedAt ?? 0;
    case "size": return h.size ?? 0;
    case "from": return (h.from ?? "").toLowerCase();
    case "to": return (h.to ?? "").toLowerCase();
    case "subject": return (h.subject ?? "").toLowerCase();
    case "sentAt": return h.sentAt ?? 0;
    case "hasKeyword":
      // The hit holds raw IMAP flags. Map the JMAP keyword the client picked
      // through keywordToFlag so $flagged/$seen/etc. compare against \\Flagged
      // / \\Seen rather than missing every time.
      if (!kw || !h.flags) return false;
      try {
        return h.flags.has(keywordToFlag(kw));
      } catch {
        return false;
      }
    default: return 0;
  }
}

function compareHits(a: SortableHit, b: SortableHit, sort: SortSpec[]): number {
  for (const s of sort) {
    const asc = s.isAscending !== false;
    const av = sortValue(a, s.property, s.keyword);
    const bv = sortValue(b, s.property, s.keyword);
    if (av === bv) continue;
    const cmp = av < bv ? -1 : 1;
    return asc ? cmp : -cmp;
  }
  return 0;
}

// Enrich UIDs with whatever metadata the requested sort needs. Non-receivedAt
// sorts FETCH envelope/size/flags from IMAP — batched per mailbox, split into
// bounded UID sets so huge folders don't overflow the server's line limit.
async function fetchSortMetadata(
  client: ImapFlow,
  uids: number[],
  needsFetch: boolean,
): Promise<Map<number, { size?: number; from?: string; to?: string; subject?: string; sentAt?: number; receivedAt?: number; flags?: Set<string> }>> {
  const out = new Map<number, { size?: number; from?: string; to?: string; subject?: string; sentAt?: number; receivedAt?: number; flags?: Set<string> }>();
  if (uids.length === 0) return out;
  const query = needsFetch
    ? { uid: true, internalDate: true, size: true, envelope: true, flags: true }
    : { uid: true, internalDate: true };
  for await (const msg of fetchByUid(client, uids, query)) {
    const uid = Number(msg.uid);
    out.set(uid, {
      receivedAt: dateMs(msg.internalDate) ?? 0,
      size: typeof msg.size === "number" ? msg.size : undefined,
      from: pickFirstAddr((msg.envelope as { from?: { address?: string }[] } | undefined)?.from),
      to: pickFirstAddr((msg.envelope as { to?: { address?: string }[] } | undefined)?.to),
      subject: (msg.envelope as { subject?: string } | undefined)?.subject,
      sentAt: dateMs((msg.envelope as { date?: Date | string } | undefined)?.date) ?? 0,
      flags: msg.flags ? new Set(msg.flags) : undefined,
    });
  }
  return out;
}

function pickFirstAddr(addrs: { address?: string }[] | undefined): string | undefined {
  return addrs?.[0]?.address ?? undefined;
}

// Post-filter emailIds by their bodyStructure-derived hasAttachment flag.
// IMAP doesn't expose attachment presence as a SEARCH criterion (without an
// extension), so this runs an extra FETCH per mailbox group. Performance is
// fine for v1 — clients that page narrowly stay snappy; the slow path is
// only triggered when the filter explicitly asks for hasAttachment.
async function postFilterByHasAttachment(
  ctx: MailCtx,
  ids: string[],
  want: boolean,
): Promise<string[]> {
  if (ids.length === 0) return ids;
  const groups = new Map<number, string[]>();
  for (const id of ids) {
    let parts;
    try { parts = decodeEmailId(id); } catch { continue; }
    if (parts.accountIdx !== ctx.account.id) continue;
    const arr = groups.get(parts.mailboxIdx) ?? [];
    arr.push(id);
    groups.set(parts.mailboxIdx, arr);
  }
  const keep = new Set<string>();
  for (const [mailboxIdx, gids] of groups) {
    const row = ctx.store
      .prep(`SELECT id, name FROM mailbox WHERE id = ? AND account_id = ?`)
      .get(mailboxIdx, ctx.account.id) as { id: number; name: string } | undefined;
    if (!row) continue;
    const uidByEid = new Map<number, string>();
    let uidvalidity = 0;
    for (const id of gids) {
      try {
        const parts = decodeEmailId(id);
        uidByEid.set(parts.uid, id);
        uidvalidity = parts.uidvalidity;
      } catch { /* skip */ }
    }
    if (uidByEid.size === 0) continue;

    // BODYSTRUCTURE is immutable — serve from the cache and only FETCH the
    // gaps (persisting them, so repeat hasAttachment filters are IMAP-free).
    const cachedRows = ctx.store.getEmailCacheRows(
      ctx.account.id, mailboxIdx, uidvalidity, [...uidByEid.keys()],
    );
    const missingUids: number[] = [];
    for (const [uid, eid] of uidByEid) {
      const cached = cachedRows.get(uid);
      if (cached?.bodystructure != null && cached.bodystructure !== "null") {
        try {
          const has = bodyStructureHasAttachment(JSON.parse(cached.bodystructure));
          if (has === want) keep.add(eid);
          continue;
        } catch { /* corrupt row: refetch */ }
      }
      missingUids.push(uid);
    }
    if (missingUids.length === 0) continue;
    try {
      await withMailbox(ctx.client, row.name, async () => {
        const upserts: EmailCacheUpsert[] = [];
        for await (const msg of fetchByUid(ctx.client, missingUids, { uid: true, bodyStructure: true })) {
          const uid = Number(msg.uid);
          const eid = uidByEid.get(uid);
          // A FLAGS-only FETCH pushed mid-command has no structure to judge by.
          if (!eid || !msg.bodyStructure) continue;
          const has = bodyStructureHasAttachment(msg.bodyStructure);
          if (has === want) keep.add(eid);
          upserts.push({
            accountId: ctx.account.id,
            mailboxId: mailboxIdx,
            uidvalidity,
            uid,
            bodystructure: JSON.stringify(msg.bodyStructure),
          });
        }
        ctx.store.upsertEmailCacheRows(upserts);
      });
    } catch {
      // Skip folders we can't open; their candidates fall out of the filter.
    }
  }
  return ids.filter((id) => keep.has(id));
}

// Walk a BODYSTRUCTURE tree and decide whether the message has attachments.
// Definition matches the JMAP convention: a part is an attachment if it has
// a Content-Disposition: attachment, or it isn't a top-level text/* / multipart.
function bodyStructureHasAttachment(bs: unknown): boolean {
  if (!bs || typeof bs !== "object") return false;
  const node = bs as { type?: string; disposition?: string; childNodes?: unknown[]; description?: unknown };
  const type = (node.type ?? "").toLowerCase();
  if (Array.isArray(node.childNodes)) {
    for (const c of node.childNodes) if (bodyStructureHasAttachment(c)) return true;
  }
  if (typeof node.disposition === "string" && node.disposition.toLowerCase() === "attachment") {
    return true;
  }
  // Inline image attachments / unknown leaf parts that aren't text or
  // multipart count as attachments per JMAP convention.
  if (
    !type.startsWith("multipart/") &&
    !type.startsWith("text/") &&
    !Array.isArray(node.childNodes)
  ) {
    return true;
  }
  return false;
}

async function emailQuerySingleMailboxFull(
  ctx: MailCtx,
  filter: Filter,
  imapFilter: ReturnType<typeof compileFilter>,
  inMailbox: string,
  sort: SortSpec[],
  ascending: boolean,
  needsFetch: boolean,
): Promise<{ ids: string[]; queryState: string }> {
  const m = decodeMailboxId(inMailbox);
  const mboxRow = ctx.store
    .prep(`SELECT * FROM mailbox WHERE id = ? AND account_id = ?`)
    .get(m.mailboxIdx, ctx.account.id) as { name: string; uidvalidity: number; noselect: number } | undefined;
  if (!mboxRow) throw invalidArguments("unknown mailbox");
  // A folder that only holds folders can't be SELECTed and holds no mail.
  if (mboxRow.noselect === 1) {
    return {
      ids: [],
      queryState: encodeEmailState({ uidvalidity: 0, modseq: ctx.store.getState(ctx.account.id, "email") }),
    };
  }

  const wasOpen = isOpen(ctx.client, mboxRow.name);
  return await withMailbox(ctx.client, mboxRow.name, async () => {
    const status = ctx.client.mailbox && typeof ctx.client.mailbox === "object" ? ctx.client.mailbox : null;
    const uidvalidity = Number(
      (status as { uidValidity?: number | bigint } | null)?.uidValidity ?? mboxRow.uidvalidity,
    );

    const cacheKey = searchCacheKey(ctx.account.id, m.mailboxIdx, uidvalidity, filter);
    const wholeFolder = Object.keys(filter).length === 1 && "inMailbox" in filter;
    const uids = await cachedSearch(
      ctx.client, ctx.store, ctx.account.id, cacheKey, imapFilter, wasOpen,
      wholeFolder ? (justSelected) => scannedFolderUids(ctx.client, ctx.account, m.mailboxIdx, ctx.store, justSelected) : undefined,
    );
    let orderedUids: number[];
    // Fast path: a pure receivedAt sort (or no sort) is UID order in a single
    // mailbox — SEARCH already returned UIDs ascending, so no FETCH at all.
    // Virtually every client sends `[{property:"receivedAt",isAscending:false}]`,
    // so this is the path folder listing takes.
    const pureReceivedAt =
      sort.length === 0 || (sort.length === 1 && sort[0]!.property === "receivedAt");
    if (pureReceivedAt) {
      // Explicit comparator: RFC 8620 defaults isAscending to true. No
      // comparator at all: keep the legacy newest-first default.
      const uidAscending = sort.length > 0 ? sort[0]!.isAscending !== false : ascending;
      orderedUids = uidAscending ? uids : uids.slice().reverse();
    } else {
      const meta = await fetchSortMetadata(ctx.client, uids, needsFetch);
      const hits: SortableHit[] = uids.map((uid) => ({
        mailboxIdx: m.mailboxIdx,
        uidvalidity,
        uid,
        ...meta.get(uid),
      }));
      hits.sort((a, b) => compareHits(a, b, sort));
      orderedUids = hits.map((h) => h.uid);
    }
    const orderedIds = orderedUids.map((uid) =>
      encodeEmailId({ accountIdx: ctx.account.id, mailboxIdx: m.mailboxIdx, uidvalidity, uid }),
    );
    return {
      ids: orderedIds,
      // queryState is intentionally the account-wide counter rather than the
      // per-mailbox (uidvalidity, modseq) tuple. Email/queryChanges has only
      // the account state to compare against — tying them together lets the
      // "no-change" fast path return an empty diff without recomputing the
      // search server-side. Mailbox-specific staleness still surfaces via
      // the search cache.
      queryState: encodeEmailState({
        uidvalidity: 0,
        modseq: ctx.store.getState(ctx.account.id, "email"),
      }),
    };
  });
}

// What the search of one folder needs besides a connection that has the folder
// selected. Deliberately not the request context: a kept tag count holds on to
// this long after the request that made it.
interface FolderScan {
  store: Store;
  accountId: number;
  mailboxIdx: number;
  /** From the mailbox table, for a connection that does not say the UIDVALIDITY of the open folder. */
  uidvalidity: number;
  filter: Filter;
  searchFilter: ReturnType<typeof compileFilter>;
  needsFetch: boolean;
}

// One folder's share of an account-wide query: the hits of `scan.filter` in the
// folder selected on `client`, with what the cross-folder sort needs.
async function searchSelectedFolder(client: ImapFlow, scan: FolderScan, wasOpen: boolean, liveBefore?: LiveMailboxStatus, remember = false): Promise<SortableHit[]> {
  const { store, accountId, mailboxIdx: idx, filter, needsFetch } = scan;
  const found: SortableHit[] = [];
  const status =
    client.mailbox && typeof client.mailbox === "object" ? client.mailbox : null;
  const uidvalidity = Number(
    (status as { uidValidity?: number | bigint } | null)?.uidValidity ?? scan.uidvalidity,
  );

  const cacheKey = searchCacheKey(accountId, idx, uidvalidity, filter);
  const stamp = liveBefore ? `|${folderCountStamp(liveBefore)}|${liveBefore.highestModseq ?? ""}` : "";
  const uids = await cachedSearch(client, store, accountId, cacheKey + stamp, scan.searchFilter, wasOpen, undefined, (found) => {
    if (remember && liveBefore && liveBefore.uidValidity === uidvalidity) rememberFolderSearch(cacheKey, liveBefore, found);
  });
  if (uids.length === 0) return found;

  // Cross-folder merge needs receivedAt for every hit. Prefer the
  // cached internaldate (populated by the thread scan and Email/get) —
  // for warm accounts this drops the FETCH entirely. Sorts on other
  // properties still need the live envelope/size/flags FETCH.
  const meta = new Map<
    number,
    { size?: number; from?: string; to?: string; subject?: string; sentAt?: number; receivedAt?: number; flags?: Set<string> }
  >();
  let toFetch = uids;
  if (!needsFetch) {
    const dates = store.internalDatesOf(accountId, idx, uidvalidity, uids);
    toFetch = [];
    for (const uid of uids) {
      const date = dates.get(uid);
      if (date !== undefined) meta.set(uid, { receivedAt: date });
      else toFetch.push(uid);
    }
  }
  if (toFetch.length > 0) {
    const fetched = await fetchSortMetadata(client, toFetch, needsFetch);
    for (const [uid, m2] of fetched) meta.set(uid, m2);
    if (!needsFetch) {
      // Remember the dates so the next account-wide query is FETCH-free.
      const upserts: EmailCacheUpsert[] = [];
      for (const [uid, m2] of fetched) {
        if (m2.receivedAt) {
          upserts.push({
            accountId,
            mailboxId: idx,
            uidvalidity,
            uid,
            internaldate: m2.receivedAt,
          });
        }
      }
      store.upsertEmailCacheRows(upserts);
    }
  }
  for (const uid of uids) {
    const m2 = meta.get(uid);
    found.push({ mailboxIdx: idx, uidvalidity, uid, ...m2 });
  }
  return found;
}

// The merged answer of the last queries over a choice of folders, with the
// per-folder hits it was made from (compared by identity: a kept folder
// answers with the same array until it is searched again).
const mergedChoices = new Map<string, { parts: SortableHit[][]; ids: string[] }>();
const MERGED_CHOICES_MAX = 6;

/**
 * A Gmail message filed under several of the folders a query walked is a hit
 * in each of them. Keep one hit per message (same X-GM-MSGID, see emailGet),
 * at the place of the first: the copy in the folder that comes first by role,
 * which is also the copy Thread/get lists while those folders are the page
 * (copyRank in threads.ts), so the email a click names is among the thread's.
 * Hits whose row has no id yet are all kept.
 */
function oneCopyPerGmailMessage(hits: SortableHit[], ctx: MailCtx): SortableHit[] {
  const byFolder = new Map<number, number[]>();
  for (const h of hits) {
    const uids = byFolder.get(h.mailboxIdx);
    if (uids) uids.push(h.uid);
    else byFolder.set(h.mailboxIdx, [h.uid]);
  }
  if (byFolder.size < 2) return hits;
  const gmOf = new Map<number, Map<number, string>>();
  for (const [mailboxIdx, uids] of byFolder) gmOf.set(mailboxIdx, ctx.store.gmailIdsOf(ctx.account.id, mailboxIdx, uids));
  const rank = copyRankByRole(ctx.store, ctx.account.id);
  const out: SortableHit[] = [];
  const at = new Map<string, number>();
  for (const h of hits) {
    const gm = gmOf.get(h.mailboxIdx)?.get(h.uid);
    const first = gm === undefined ? undefined : at.get(gm);
    if (gm === undefined || first === undefined) {
      if (gm !== undefined) at.set(gm, out.length);
      out.push(h);
      continue;
    }
    const kept = out[first]!;
    // Two rows of ONE folder are two messages, whatever their ids say.
    if (kept.mailboxIdx === h.mailboxIdx) out.push(h);
    else if (rank(h.mailboxIdx) < rank(kept.mailboxIdx)) out[first] = h;
  }
  return out;
}

// Account-wide Email/query. Spec-compliant fallback for clients that don't pin
// a mailbox; the IMAP SEARCH happens once per folder. Slow on large accounts,
// but the fast path remains pinned-mailbox queries that share the cache.
//
// Sort is by INTERNALDATE across folders. We FETCH internaldate for every
// matching UID (one batched FETCH per folder), then merge; this is the only
// way to honor `receivedAt` ordering without a server-side index. For unfiltered
// scans on huge accounts a future optimisation would be to do a coarse sort by
// per-folder UID descending and only fetch the slice.
// How many folders an account-wide query scans at once. The bulk pool is the
// real ceiling; going one above it keeps a worker queued so a freed
// connection is picked up immediately rather than sitting idle.
const ACCOUNT_SCAN_CONCURRENCY = 3;

async function emailQueryAccountWideFull(
  ctx: MailCtx,
  filter: Filter,
  imapFilter: ReturnType<typeof compileFilter>,
  sort: SortSpec[],
  ascending: boolean,
  needsFetch: boolean,
  keepFolderCounts = false,
  // Only these folders (a query over a choice of folders, see emailQuery).
  // Their hits are kept like those of the tag counters: a view over twenty
  // folders is a SELECT and a SEARCH in each, and its next page or reload
  // should pay only for the folders that changed.
  chosen?: ReadonlySet<number>,
): Promise<{ ids: string[]; queryState: string }> {
  if (chosen) keepFolderCounts = true;
  const keywords = chosen ? filterKeywords(filter) : [];
  const strictKeep = keywords.some((k) => k !== "$seen" && !k.startsWith("$label:"));
  const onlyUnread = chosen !== undefined && wantsOnlyUnread(filter);
  const otherThan = findInMailboxOtherThan(filter);
  const excludedIdxs = new Set<number>();
  if (otherThan) {
    for (const enc of otherThan) {
      try {
        excludedIdxs.add(decodeMailboxId(enc).mailboxIdx);
      } catch {
        throw invalidArguments(`invalid inMailboxOtherThan id: ${enc}`);
      }
    }
  }
  const anyOf = findInMailboxAny(filter);
  let onlyIdxs: Set<number> | null = null;
  if (anyOf) {
    onlyIdxs = new Set();
    for (const enc of anyOf) {
      try {
        onlyIdxs.add(decodeMailboxId(enc).mailboxIdx);
      } catch {
        throw invalidArguments(`invalid inMailbox id: ${enc}`);
      }
    }
  }

  const all = await listMailboxes(ctx.client, ctx.account, ctx.store, { matchEmailState: true });
  type MboxRow = { id: number; name: string; uidvalidity: number; special_use: string | null };
  const rows = ctx.store
    .prep(`SELECT id, name, uidvalidity, special_use FROM mailbox WHERE account_id = ?`)
    .all(ctx.account.id) as MboxRow[];
  const rowById = new Map(rows.map((r) => [r.id, r] as const));

  // Bulwark asks for drafts alongside each message page. Gmail exposes
  // drafts through its special-use folder and X-GM-RAW, but may omit \Draft.
  // Use the real special folder, not a label merely named "Drafts".
  const gmailDraftSearch = ctx.account.kind === "gmail" && isGmailDraftSearch(filter);
  const gmailDraftsId = gmailDraftSearch ? rows.find((r) => r.special_use === "\\Drafts")?.id : undefined;
  const searchFilter = gmailDraftSearch ? { gmraw: "in:drafts" } : imapFilter;

  // Each folder is an independent SELECT + SEARCH (+ maybe FETCH). Walking
  // them one at a time made an account-wide query cost the sum of every
  // folder's round trips; imapflow serialises commands per socket, so the
  // only way to overlap them is to give each folder its own connection.
  // They ride the bulk role -- this is the long scan that role exists for --
  // and the pool bounds how many actually go out at once.
  //
  // Each folder's hits are collected separately and concatenated in
  // listMailboxes order, so the merge below sees exactly the input it saw
  // when this ran serially. The result is identical, only sooner.
  const targets: Array<{ idx: number; row: MboxRow }> = [];
  for (const m of all) {
    const idx = decodeMailboxId(m.id).mailboxIdx;
    if (excludedIdxs.has(idx)) continue;
    if (onlyIdxs && !onlyIdxs.has(idx)) continue;
    if (chosen && !chosen.has(idx)) continue;
    // Nothing unread there, says the LIST of a moment ago.
    if (onlyUnread && m.unreadEmails === 0) continue;
    if (gmailDraftsId !== undefined && idx !== gmailDraftsId) continue;
    // An empty folder can't contribute matches; skip the SELECT + SEARCH
    // round trips. The count comes from the cached LIST STATUS (<=30s stale,
    // the same window the search cache already tolerates).
    if (m.totalEmails === 0) continue;
    const row = rowById.get(idx);
    if (!row) continue;
    targets.push({ idx, row });
  }

  // Reuse a search when the folder is unchanged and
  // every hit's date in the SQLite cache, is answered without a connection.
  const reuseSearch = !keepFolderCounts && !(ctx.account.kind === "gmail" && filterKeywords(filter).some(k => k.startsWith("$label:")));
  const fromCache = (idx: number, row: MboxRow): SortableHit[] | null => {
    // The key carries the UIDVALIDITY the LIST reported, so a recreated
    // folder never matches an entry of the old one.
    if (needsFetch) return null;
    const live = liveMailboxStatus(ctx.account.id, row.name);
    if (!live) return null;
    const uids = folderSearchHit(searchCacheKey(ctx.account.id, idx, live.uidValidity, filter), live);
    if (!uids) return null;
    const cachedRows = ctx.store.getEmailCacheRows(ctx.account.id, idx, live.uidValidity, uids);
    const found: SortableHit[] = [];
    for (const uid of uids) {
      const r = cachedRows.get(uid);
      if (!r || !(r.internaldate > 0)) return null;
      found.push({ mailboxIdx: idx, uidvalidity: live.uidValidity, uid, receivedAt: r.internaldate });
    }
    return found;
  };

  const scanFolder = async (
    scan: FolderScan,
    row: MboxRow,
    client: ImapFlow,
    whileSelected?: (client: ImapFlow, wasOpen: boolean) => Promise<void>,
  ): Promise<SortableHit[]> => {
    // imapflow asks the server about a folder (LIST "" name) before the first
    // SELECT of it on a connection: one more round trip per folder, 0.15 to
    // 0.8 s each on Gmail. One LIST of everything tells it about them all.
    const known = (client as unknown as { folders?: Map<string, unknown> }).folders;
    if (targets.length > 2 && known instanceof Map && !known.has(row.name)) await client.list();
    const wasOpen = isOpen(client, row.name);
    return withMailbox(client, row.name, async () => {
      const liveBefore = liveMailboxStatus(ctx.account.id, row.name);
      const found = await searchSelectedFolder(client, scan, wasOpen, liveBefore, reuseSearch);
      if (whileSelected) await whileSelected(client, wasOpen);
      return found;
    });
  };

  const gmail = ctx.account.kind === "gmail";
  // A walk over a choice of folders also uses the connection this request
  // holds, which would otherwise wait idle for the bulk connection to do them
  // all: two folders at a time instead of one.
  let ownInUse = false;
  const generation = folderCountGeneration.get(ctx.account.id) ?? 0;
  const sameGeneration = (): boolean => (folderCountGeneration.get(ctx.account.id) ?? 0) === generation;
  const perFolder = await mapWithConcurrency(targets, ACCOUNT_SCAN_CONCURRENCY, async (t) => {
    if (reuseSearch) { const cached = fromCache(t.idx, t.row); if (cached) return cached; }
    // Tag counters: the folder as LIST-STATUS last saw it decides whether the
    // hits kept from an earlier request still stand. The stamp is taken before
    // the search, so a change in between only costs one more search later.
    const live = keepFolderCounts ? liveMailboxStatus(ctx.account.id, t.row.name) : undefined;
    const key = live
      ? `${searchCacheKey(ctx.account.id, t.idx, live.uidValidity, filter)}|${JSON.stringify(sort)}`
      : undefined;
    if (key && live) {
      const kept = keptFolderCount(key, live, gmail);
      if (kept) return kept;
    }
    const keep = key && live && (live.highestModseq !== undefined || (gmail && live.unseen !== undefined))
      ? { key, live }
      : undefined;
    const scan: FolderScan = {
      store: ctx.store, accountId: ctx.account.id, mailboxIdx: t.idx, uidvalidity: t.row.uidvalidity,
      filter, searchFilter, needsFetch,
    };
    // The folder had to be selected: search it for the other stale counters
    // too (see FOLDER_COUNT_RECENT_MS). What they get is what their own query
    // would have found now, under the stamp this query uses. A failure here
    // must not cost this query its answer: the entry that failed is dropped,
    // to be searched when it is asked for, and the rest is left for later,
    // since on a broken connection every further attempt can wait for a timeout.
    const refreshed: Array<{ key: string; entry: FolderCountEntry; found: SortableHit[] }> = [];
    const refreshOthers = keep && (async (client: ImapFlow, wasOpen: boolean): Promise<void> => {
      // The start of searchCacheKey: account, folder and UIDVALIDITY.
      const prefix = `${ctx.account.id}|${t.idx}|${keep.live.uidValidity}|`;
      // A folder that was already open may not have been brought up to date:
      // this query's own search can have come from the search cache.
      let synced = !wasOpen;
      for (const [k, entry] of staleFolderCounts(prefix, keep.key, keep.live, gmail)) {
        if (!sameGeneration()) return;
        try {
          if (!synced) await client.noop();
          synced = true;
          refreshed.push({ key: k, entry, found: await searchSelectedFolder(client, entry.scan, false, keep.live) });
        } catch (e) {
          if (folderCounts.get(k) === entry) folderCounts.delete(k);
          log.warn(
            { mailbox: t.row.name, err: (e as Error).message },
            "tag counts: refreshing the other counters of a folder failed",
          );
          return;
        }
      }
    });
    try {
      // Gmail draft markers need only one folder. Use the connection
      // already held by this request so an account-wide index scan on
      // the bulk connection cannot also occupy an interactive slot.
      let found: SortableHit[];
      if (!ctx.pool || gmailDraftsId !== undefined) {
        found = await scanFolder(scan, t.row, ctx.client, refreshOthers);
      } else if (chosen && !ownInUse) {
        ownInUse = true;
        try {
          found = await scanFolder(scan, t.row, ctx.client, refreshOthers);
        } finally {
          ownInUse = false;
        }
      } else {
        found = await ctx.pool.withConnection(ctx.account, "bulk", (client) =>
          scanFolder(scan, t.row, client, refreshOthers),
        );
      }
      if (keep && sameGeneration()) {
        const now = Date.now();
        const stamp = { counts: folderCountStamp(keep.live), modseq: keep.live.highestModseq, storedAt: now };
        const labels = keywords.length > 0 ? [...labelKeywords(filter), ANY_KEYWORD] : labelKeywords(filter);
        storeFolderCount(keep.key, { found, ...stamp, labels, lastUsed: now, scan, ...(strictKeep ? { strict: true } : {}) });
        for (const other of refreshed) {
          // Not if its own query read or replaced it meanwhile: that one has newer hits.
          if (folderCounts.get(other.key) === other.entry) {
            storeFolderCount(other.key, { ...other.entry, found: other.found, ...stamp });
          }
        }
      }
      return found;
    } catch (e) {
      // A folder can disappear between LIST and SELECT (concurrent mutation),
      // and the DB may carry rows for folders the server no longer reports.
      // Skip rather than fail the whole query - pinned-mailbox queries still
      // surface mailbox errors loudly.
      log.warn(
        { mailbox: t.row.name, err: (e as Error).message },
        "account-wide Email/query: skipping mailbox",
      );
      return [] as SortableHit[];
    }
  });
  const queryState = encodeEmailState({ uidvalidity: 0, modseq: ctx.store.getState(ctx.account.id, "email") });
  // The next page or reload of a view over a choice of folders finds the same
  // kept hits in every folder: the merged list of the last time still stands.
  // (Tens of thousands of hits take seconds to sort and tell apart.)
  const mergedKey = chosen
    ? `${ctx.account.id}|${stableHash(filter)}|${JSON.stringify(sort)}|${ascending}|${targets.map((t) => t.idx).join(",")}`
    : undefined;
  const merged = mergedKey ? mergedChoices.get(mergedKey) : undefined;
  if (merged && merged.parts.length === perFolder.length && merged.parts.every((p, i) => p === perFolder[i])) {
    return { ids: merged.ids, queryState };
  }

  let hits: SortableHit[] = perFolder.flat();

  const effectiveSort: SortSpec[] = sort.length
    ? sort
    : [{ property: "receivedAt", isAscending: ascending }];
  hits.sort((a, b) => compareHits(a, b, effectiveSort));
  if (chosen && gmail) hits = oneCopyPerGmailMessage(hits, ctx);
  const orderedIds = hits.map((h) =>
    encodeEmailId({
      accountIdx: ctx.account.id,
      mailboxIdx: h.mailboxIdx,
      uidvalidity: h.uidvalidity,
      uid: h.uid,
    }),
  );
  if (mergedKey) {
    mergedChoices.delete(mergedKey);
    mergedChoices.set(mergedKey, { parts: perFolder, ids: orderedIds });
    for (const k of mergedChoices.keys()) {
      if (mergedChoices.size <= MERGED_CHOICES_MAX) break;
      mergedChoices.delete(k);
    }
  }
  return { ids: orderedIds, queryState };
}

/**
 * Names of the folders that hold the given emails, the folder with most of
 * them first: what a call tells the pool so that it gets a connection with
 * one of them already selected (see ImapPool.byPreference).
 */
export function foldersOfEmailIds(ids: unknown, account: AccountRow, store: Store): string[] {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  const count = new Map<number, number>();
  for (const id of ids.slice(0, 1000)) {
    if (typeof id !== "string") continue;
    try {
      const { accountIdx, mailboxIdx } = decodeEmailId(id);
      if (accountIdx === account.id) count.set(mailboxIdx, (count.get(mailboxIdx) ?? 0) + 1);
    } catch {
      // not an id of ours: the method answers notFound
    }
  }
  if (count.size === 0) return [];
  const rows = store.prep(`SELECT id, name FROM mailbox WHERE account_id = ?`).all(account.id) as { id: number; name: string }[];
  const name = new Map(rows.map((r) => [r.id, r.name] as const));
  return [...count.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([idx]) => name.get(idx))
    .filter((n): n is string => n !== undefined);
}

/** The folder an Email/query reads when it reads only one, for the same purpose. */
export function folderOfEmailQuery(args: { filter?: unknown } | undefined, account: AccountRow, store: Store): string[] {
  const filter = (args?.filter ?? {}) as Filter;
  if (!filter || typeof filter !== "object") return [];
  const inMailbox = findInMailbox(filter);
  let row: { name: string } | undefined;
  if (inMailbox) {
    try {
      const m = decodeMailboxId(inMailbox);
      row = store.prep(`SELECT name FROM mailbox WHERE id = ? AND account_id = ?`).get(m.mailboxIdx, account.id) as typeof row;
    } catch {
      return [];
    }
  } else if (account.kind === "gmail" && isGmailDraftSearch(filter)) {
    row = store.prep(`SELECT name FROM mailbox WHERE account_id = ? AND special_use = ?`).get(account.id, "\\Drafts") as typeof row;
  }
  return row ? [row.name] : [];
}

/**
 * The folders a client works in, as far as an Email/query or Email/get shows
 * them. `page`: the folder of a message list (a query on one folder that asks
 * for the total, as a page does; a recipient lookup in Sent does not), or the
 * folders of a list over a choice of them. `opened`: the folder of the one
 * message opened with its body. For Thread/get on Gmail, which has to choose a
 * copy of each message without being told a folder (see threads.ts).
 */
export function foldersInUseBy(
  method: "Email/query" | "Email/get",
  args: unknown,
  account: AccountRow,
): { how: "page" | "opened"; mailboxIdxs: number[] } | null {
  const a = (args ?? {}) as Record<string, unknown>;
  const own = (encoded: string): number[] => {
    const m = decodeMailboxId(encoded);
    return m.accountIdx === account.id ? [m.mailboxIdx] : [];
  };
  try {
    if (method === "Email/query") {
      const filter = a.filter;
      if (a.calculateTotal !== true || !filter || typeof filter !== "object") return null;
      const choice = splitFolderChoice(filter as Filter);
      const inMailbox = choice ? null : findInMailbox(filter as Filter);
      const mailboxIdxs = choice ? choice.mailboxes.flatMap(own) : inMailbox ? own(inMailbox) : [];
      return mailboxIdxs.length > 0 ? { how: "page", mailboxIdxs } : null;
    }
    const ids = a.ids;
    if (!Array.isArray(ids) || ids.length !== 1 || typeof ids[0] !== "string") return null;
    if (a.fetchTextBodyValues !== true && a.fetchHTMLBodyValues !== true && a.fetchAllBodyValues !== true) return null;
    const e = decodeEmailId(ids[0]);
    return e.accountIdx === account.id ? { how: "opened", mailboxIdxs: [e.mailboxIdx] } : null;
  } catch {
    return null;
  }
}

// Bulwark asks for the drafts alongside each message page; on Gmail that
// lookup reads the special Drafts folder only (see emailQueryAccountWideFull).
function isGmailDraftSearch(filter: Filter): boolean {
  return "hasKeyword" in filter && filter.hasKeyword === "$draft" && Object.keys(filter).length === 1;
}

interface GetGroup {
  mailboxIdx: number;
  /** The folder's row, undefined when the id names a folder the account does not have. */
  row: { id: number; name: string; uidvalidity: number; highest_modseq: number } | undefined;
  entries: { id: string; uid: number; uidvalidity: number }[];
}

/**
 * Gmail files one message under several labels, and over IMAP every label is a
 * folder: opening a conversation asks for the same message once per folder
 * (Inbox, All Mail, Important ...), each with a SELECT and a FETCH. On the
 * pilot account that was six round trips of 0.15 to 1.5 s each for a message
 * the list had just shown.
 *
 * The copies are one message: same X-GM-MSGID (kept in the cache, see
 * imap/gmailIds.ts), so the same envelope, structure and headers, and the same
 * flags. That flags belong to the message and not to the label was checked
 * read-only on the pilot account: 9,096 messages seen in two or three folders,
 * identical flags in every copy (dev/gmail_flags_across_labels.mjs,
 * 2026-12-01). So one copy is asked of the server and the others are built
 * from its cached row with its keywords.
 *
 * Returns, for each id that will not be asked of the server, the id of the
 * copy that answers for it. `groups` is in the order the folders will be read,
 * so that copy is in the folder read first. Not for a request with body
 * values, and never between two rows of one folder.
 *
 * A copy removed from its folder by another client stays "found" here until
 * the folder's next scan drops its cached row (within a minute while the
 * webmail is open); the conversation index has the same delay.
 */
function sharedGmailCopies(groups: GetGroup[], ctx: MailCtx, bodyOpts: BodyFetchOpts): Map<string, string> {
  const lent = new Map<string, string>();
  if (ctx.account.kind !== "gmail" || groups.length < 2 || wantsBodyValues(bodyOpts)) return lent;
  const asked = new Map<string, { id: string; mailboxIdx: number }>();
  for (const g of groups) {
    if (!g.row) continue;
    for (const uidvalidity of new Set(g.entries.map((e) => e.uidvalidity))) {
      const entries = g.entries.filter((e) => e.uidvalidity === uidvalidity);
      const rows = ctx.store.getEmailCacheRows(ctx.account.id, g.mailboxIdx, uidvalidity, entries.map((e) => e.uid));
      for (const e of entries) {
        const gmMsgid = rows.get(e.uid)?.gm_msgid;
        if (!gmMsgid) continue;
        const first = asked.get(gmMsgid);
        if (!first) asked.set(gmMsgid, { id: e.id, mailboxIdx: g.mailboxIdx });
        else if (first.mailboxIdx !== g.mailboxIdx) lent.set(e.id, first.id);
      }
    }
  }
  return lent;
}

export async function emailGet(
  args: {
    accountId: string;
    ids: string[];
    properties?: string[];
    fetchTextBodyValues?: boolean;
    fetchHTMLBodyValues?: boolean;
    fetchAllBodyValues?: boolean;
    maxBodyValueBytes?: number;
  },
  ctx: MailCtx,
): Promise<{ accountId: string; state: string; list: Record<string, unknown>[]; notFound: string[] }> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const list: JmapEmail[] = [];
  const notFound: string[] = [];
  // If the client picked an explicit property set, skip the preview FETCH
  // unless `preview` was requested. This is the common path for header-only
  // list views and saves one IMAP round trip per Email/get page.
  const wantsPreview =
    args.properties === undefined || args.properties.includes("preview");
  // Only `headers` and `header:*` projections need the complete header block;
  // everything else (references, threading) is covered by the threading-field
  // subset, which is a fraction of the bytes on modern messages.
  const needsFullHeaders =
    args.properties?.some((p) => p === "headers" || p.startsWith("header:")) ?? false;
  const bodyOpts = {
    fetchTextBodyValues: args.fetchTextBodyValues,
    fetchHTMLBodyValues: args.fetchHTMLBodyValues,
    fetchAllBodyValues: args.fetchAllBodyValues,
    maxBodyValueBytes: args.maxBodyValueBytes,
    wantsPreview,
    needsFullHeaders,
  };

  // Group ids by mailbox so we can do one SELECT + one batched FETCH per
  // mailbox, instead of one per id. UI flows (open thread, open folder)
  // typically request many ids in the same mailbox.
  const groups = new Map<number, GetGroup>();
  for (const id of args.ids) {
    let parts;
    try {
      parts = decodeEmailId(id);
    } catch {
      notFound.push(id);
      continue;
    }
    let g = groups.get(parts.mailboxIdx);
    if (!g) {
      const row = ctx.store
        .prep(`SELECT * FROM mailbox WHERE id = ? AND account_id = ?`)
        .get(parts.mailboxIdx, ctx.account.id) as GetGroup["row"];
      g = { mailboxIdx: parts.mailboxIdx, row, entries: [] };
      groups.set(parts.mailboxIdx, g);
    }
    g.entries.push({ id, uid: parts.uid, uidvalidity: parts.uidvalidity });
  }

  const mailboxArg = (g: GetGroup, uidvalidity: number) => ({
    ...g.row!,
    uidvalidity,
    account_id: ctx.account.id,
    parent_id: null,
    delim: "/",
    role: null,
    special_use: null,
    total: 0,
    unread: 0,
    subscribed: 0,
    last_seen: 0,
  }) as never;

  const byId = new Map<string, JmapEmail>();
  // One SELECT (none when the folder is already open) and the FETCHes for the
  // given entries of a folder.
  const fetchLive = async (g: GetGroup, entries: GetGroup["entries"]): Promise<void> => {
    if (!g.row || entries.length === 0) return;
    const name = g.row.name;
    const uids = entries.map((e) => e.uid);
    const wasOpen = isOpen(ctx.client, name);
    const fetched = await withMailbox(ctx.client, name, async () => {
      // Use the live uidvalidity from the SELECTed mailbox so the response
      // ids round-trip with what Email/query returned. The cached value in
      // the mailbox row starts at 0 and is never refreshed by listMailboxes.
      const status = ctx.client.mailbox && typeof ctx.client.mailbox === "object" ? ctx.client.mailbox : null;
      const liveUv = Number(
        (status as { uidValidity?: number | bigint } | null)?.uidValidity ?? g.row!.uidvalidity,
      );
      const mailbox = mailboxArg(g, liveUv);
      const found = await fetchEmailsBatch(ctx.client, ctx.account, mailbox, uids, bodyOpts, ctx.store);
      // A connection that already had the folder selected does not see a
      // message that arrived since: the first FETCH for it comes back empty
      // and only brings the news that the folder grew; the next one finds it
      // (measured on Gmail). Without a second try a message opened right
      // after it arrived was answered notFound once. A folder selected just
      // now with UIDNEXT has a fresh view. Retry if the server omitted UIDNEXT.
      const missing = (wasOpen || !status?.uidNext) ? uids.filter((uid) => !found.has(uid)) : [];
      if (missing.length > 0) {
        await ctx.client.noop();
        const again = await fetchEmailsBatch(ctx.client, ctx.account, mailbox, missing, bodyOpts, ctx.store);
        for (const [uid, email] of again) found.set(uid, email);
      }
      return found;
    });
    for (const e of entries) {
      const email = fetched.get(e.uid);
      if (email) byId.set(e.id, email);
    }
  };

  // Another label's copy of a message that was just read (see sharedGmailCopies).
  const emailFromCopy = (source: JmapEmail, g: GetGroup, e: GetGroup["entries"][number]): JmapEmail | null => {
    let from;
    try {
      from = decodeEmailId(source.id);
    } catch {
      return null;
    }
    const row = ctx.store.getEmailCacheRows(ctx.account.id, from.mailboxIdx, from.uidvalidity, [from.uid]).get(from.uid);
    const email = emailFromRowOfCopy(ctx.account, mailboxArg(g, e.uidvalidity), e.uid, row, bodyOpts);
    if (!email || !row) return null;
    email.preview = source.preview;
    email.keywords = { ...source.keywords };
    // The copy's own row now answers for it too (a later request with bodies
    // then needs no metadata FETCH).
    ctx.store.upsertEmailCacheRows([{
      accountId: ctx.account.id,
      mailboxId: g.mailboxIdx,
      uidvalidity: e.uidvalidity,
      uid: e.uid,
      size: row.size,
      envelope: row.envelope,
      bodystructure: row.bodystructure,
      headersRaw: row.headers_raw,
      headersFull: row.headers_full === 1,
      preview: row.preview,
    }]);
    return email;
  };

  // The folder the connection has open goes first: its messages cost no SELECT.
  const order = [...groups.values()].sort(
    (a, b) => Number(!!b.row && isOpen(ctx.client, b.row.name)) - Number(!!a.row && isOpen(ctx.client, a.row.name)),
  );
  const lent = sharedGmailCopies(order, ctx, bodyOpts);
  for (const g of order) await fetchLive(g, g.entries.filter((e) => !lent.has(e.id)));
  for (const g of lent.size > 0 ? order : []) {
    // What cannot be built from the other copy (it is gone, or its row cannot
    // answer) is asked of the server after all.
    const stillToFetch: GetGroup["entries"] = [];
    for (const e of g.entries) {
      if (!lent.has(e.id)) continue;
      const source = byId.get(lent.get(e.id)!);
      const email = source ? emailFromCopy(source, g, e) : null;
      if (email) byId.set(e.id, email);
      else stillToFetch.push(e);
    }
    await fetchLive(g, stillToFetch);
  }

  // Answer in the order of the request's folders, as before.
  for (const g of groups.values()) {
    for (const e of g.entries) {
      const email = byId.get(e.id);
      if (email) list.push(email);
      else notFound.push(e.id);
    }
  }
  const projected = list.map((e) => projectEmailForGet(e, args.properties));
  return {
    accountId: args.accountId,
    state: accountEmailState(ctx.store, ctx.account.id),
    list: projected,
    notFound,
  };
}

// Build the response object for one Email/get hit. Honors the `properties`
// filter (RFC 8620 §5.1) and resolves `header:Foo[:asForm]` projections from
// the parsed header block we attached during fetch. Strips the internal
// `_headers` field unconditionally.
function projectEmailForGet(
  email: JmapEmail,
  properties: string[] | undefined,
): Record<string, unknown> {
  const headers = email._headers;
  // Default property set per RFC 8621 §4.2 Email/get if the client doesn't
  // pick one. We mirror the upstream test suite's expectations here — id is
  // always present; everything else is included by default.
  const defaultProps = [
    "id", "blobId", "threadId", "mailboxIds", "keywords", "size", "receivedAt",
    "messageId", "inReplyTo", "references", "sender", "from", "to", "cc",
    "bcc", "replyTo", "subject", "sentAt", "hasAttachment", "preview",
    "bodyStructure", "textBody", "htmlBody", "attachments", "bodyValues",
  ];
  const props = properties ?? defaultProps;
  const out: Record<string, unknown> = { id: email.id };
  for (const p of props) {
    if (p === "id") continue;
    if (p.startsWith("header:")) {
      out[p] = projectHeaderProp(headers, p);
      continue;
    }
    if (p === "headers") {
      out.headers = headersToEmailHeaders(headers);
      continue;
    }
    // Plain top-level property; copy through if we have it.
    if (Object.prototype.hasOwnProperty.call(email, p)) {
      out[p] = (email as unknown as Record<string, unknown>)[p];
    }
  }
  return out;
}

// Account-wide email state used by Email/get and Email/set. Bumped by Email/set
// (and by submission). Email/query's `queryState` is intentionally a different
// shape: it encodes (uidvalidity, modseq) of the queried mailbox so refresh
// can be cheaper than a full counter compare.
function accountEmailState(store: Store, accountId: number): string {
  return encodeEmailState({ uidvalidity: 0, modseq: store.getState(accountId, "email") });
}

// --- Email/set ------------------------------------------------------------

interface MailboxLookup {
  id: number;
  name: string;
  uidvalidity: number;
}

export interface EmailSetArgs {
  accountId: string;
  ifInState?: string | null;
  create?: Record<string, Record<string, unknown>> | null;
  update?: Record<string, Record<string, unknown>> | null;
  destroy?: string[] | null;
}

interface SetError {
  type: string;
  description?: string;
  properties?: string[];
}

export interface EmailSetResponse {
  accountId: string;
  oldState: string;
  newState: string;
  created: Record<string, unknown> | null;
  notCreated: Record<string, SetError> | null;
  updated: Record<string, unknown | null> | null;
  notUpdated: Record<string, SetError> | null;
  destroyed: string[] | null;
  notDestroyed: Record<string, SetError> | null;
}

export async function emailSet(
  args: EmailSetArgs,
  ctx: MailCtx,
): Promise<EmailSetResponse> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();

  const oldState = accountEmailState(ctx.store, ctx.account.id);
  if (args.ifInState != null && args.ifInState !== oldState) {
    throw new JmapError("stateMismatch", "ifInState does not match current Email state");
  }

  const created: Record<string, unknown> = {};
  const notCreated: Record<string, SetError> = {};
  const updated: Record<string, unknown | null> = {};
  const notUpdated: Record<string, SetError> = {};
  const destroyed: string[] = [];
  const notDestroyed: Record<string, SetError> = {};

  const touchedMailboxes = new Set<number>();

  for (const [cid, payload] of Object.entries(args.create ?? {})) {
    try {
      const res = await applyEmailCreate(payload as Record<string, unknown>, ctx);
      created[cid] = res;
      try { touchedMailboxes.add(decodeEmailId(res.id).mailboxIdx); } catch { /* opaque id */ }
    } catch (e) {
      notCreated[cid] = toSetError(e);
    }
  }

  await applyEmailUpdatesBatched(args.update ?? {}, ctx, { updated, notUpdated, touchedMailboxes });
  await applyEmailDestroysBatched(args.destroy ?? [], ctx, { destroyed, notDestroyed, touchedMailboxes });

  const mutated =
    Object.keys(created).length > 0 ||
    Object.keys(updated).length > 0 ||
    destroyed.length > 0;
  if (mutated) {
    invalidateSearchCacheForAccount(ctx.account.id);
    const labels = updatedLabelKeywords(args.update as Record<string, unknown> | undefined);
    if (!labels || labels.size > 0) invalidateFolderCounts(ctx.account.id, labels ?? undefined);
    const writesKeywords = Object.values(args.update ?? {}).some((patch) =>
      !!patch && typeof patch === "object" && Object.keys(patch).some((k) => k === "keywords" || k.startsWith("keywords/")));
    if (writesKeywords || destroyed.length > 0) dropKeptKeywordResults(ctx.account.id);
    ctx.store.recordChanges(ctx.account.id, "email", {
      created: Object.entries(created).map(([, r]) => (r as { id: string }).id),
      updated: Object.keys(updated),
      destroyed: [...destroyed],
    });
    recordMailboxUpdates(ctx.store, ctx.account.id, touchedMailboxes);
    // Gmail returns updated counts via LIST-STATUS at the next Mailbox/get.
    // Its separate STATUS commands for the source and destination can hold
    // up confirmation of an already completed write.
    if (ctx.account.kind !== "gmail") {
      await refreshMailboxCounts(ctx.client, ctx.account, ctx.store, [...touchedMailboxes]).catch(() => {});
    }
  }

  return {
    accountId: args.accountId,
    oldState,
    newState: accountEmailState(ctx.store, ctx.account.id),
    created: Object.keys(created).length ? created : null,
    notCreated: Object.keys(notCreated).length ? notCreated : null,
    updated: Object.keys(updated).length ? updated : null,
    notUpdated: Object.keys(notUpdated).length ? notUpdated : null,
    destroyed: destroyed.length ? destroyed : null,
    notDestroyed: Object.keys(notDestroyed).length ? notDestroyed : null,
  };
}

function toSetError(e: unknown): SetError {
  if (e instanceof JmapError) return e.toMethodError() as SetError;
  return { type: "serverFail", description: (e as Error).message };
}

function lookupMailboxByIdx(
  store: Store,
  accountId: number,
  mailboxIdx: number,
): MailboxLookup | null {
  const row = store
    .prep(`SELECT id, name, uidvalidity FROM mailbox WHERE id = ? AND account_id = ?`)
    .get(mailboxIdx, accountId) as MailboxLookup | undefined;
  return row ?? null;
}

function lookupMailboxByEncodedId(
  store: Store,
  accountId: number,
  encodedId: string,
): MailboxLookup {
  let parts;
  try {
    parts = decodeMailboxId(encodedId);
  } catch {
    throw new JmapError("invalidProperties", `unknown mailboxId: ${encodedId}`, {
      properties: ["mailboxIds"],
    });
  }
  if (parts.accountIdx !== accountId) {
    throw new JmapError("invalidProperties", "mailboxId belongs to a different account", {
      properties: ["mailboxIds"],
    });
  }
  const row = lookupMailboxByIdx(store, accountId, parts.mailboxIdx);
  if (!row) {
    throw new JmapError("invalidProperties", `unknown mailboxId: ${encodedId}`, {
      properties: ["mailboxIds"],
    });
  }
  return row;
}

interface ResolvedPatch {
  // Full replacement for mailboxIds (the `mailboxIds: {...}` form). null = no change.
  mailboxFull: string[] | null;
  // Partial patch entries (`mailboxIds/X = true | null | false`).
  mailboxAdd: Set<string>;
  mailboxRemove: Set<string>;
  keywordSet: Record<string, true> | null; // full replacement; null = no change
  keywordAdd: Set<string>;
  keywordRemove: Set<string>;
  // Properties the client tried to write that the IMAP backend can't change
  // in place. We return these in the SetError if they were the *only* fields
  // in the patch — otherwise we ignore them silently and let the writable
  // parts succeed (clients often resubmit the whole Email object).
  rejectedProperties: string[];
}

// IMAP-mutable JMAP Email properties (RFC 8621 §4.1). Anything else in a
// patch is server-derived (id, blobId, size, …) or part of the RFC822
// envelope, which we can't rewrite without re-APPENDing.
const WRITABLE_KEYS = new Set(["mailboxIds", "keywords"]);

function resolvePatch(patch: Record<string, unknown>): ResolvedPatch {
  const out: ResolvedPatch = {
    mailboxFull: null,
    mailboxAdd: new Set(),
    mailboxRemove: new Set(),
    keywordSet: null,
    keywordAdd: new Set(),
    keywordRemove: new Set(),
    rejectedProperties: [],
  };
  for (const [k, v] of Object.entries(patch)) {
    if (k === "mailboxIds") {
      if (v === null || typeof v !== "object") {
        throw invalidArguments("mailboxIds must be an object");
      }
      out.mailboxFull = Object.keys(v as Record<string, unknown>).filter(
        (id) => (v as Record<string, unknown>)[id] === true,
      );
    } else if (k.startsWith("mailboxIds/")) {
      // A patch key is a JSON Pointer (RFC 8620 §5.3): a "/" inside the
      // member name arrives as "~1", a "~" as "~0".
      const id = unescapePointerToken(k.slice("mailboxIds/".length));
      if (v === true) out.mailboxAdd.add(id);
      else if (v === null || v === false) out.mailboxRemove.add(id);
    } else if (k === "keywords") {
      if (v === null || typeof v !== "object") {
        throw invalidArguments("keywords must be an object");
      }
      const set: Record<string, true> = {};
      for (const [kw, val] of Object.entries(v as Record<string, unknown>)) {
        if (val === true) set[kw] = true;
      }
      out.keywordSet = set;
    } else if (k.startsWith("keywords/")) {
      const kw = unescapePointerToken(k.slice("keywords/".length));
      if (v === true) out.keywordAdd.add(kw);
      else if (v === null || v === false) out.keywordRemove.add(kw);
    } else {
      const root = k.split("/")[0]!;
      if (!WRITABLE_KEYS.has(root)) out.rejectedProperties.push(k);
    }
  }
  return out;
}

// Compute the final set of mailbox ids the client wants the message to live in,
// given the patch and the current single-mailbox membership. Returns null if
// the patch did not touch mailboxIds.
function computeNewMailboxIds(
  resolved: ResolvedPatch,
  currentEncodedId: string,
): string[] | null {
  if (resolved.mailboxFull !== null) return resolved.mailboxFull;
  if (resolved.mailboxAdd.size === 0 && resolved.mailboxRemove.size === 0) return null;
  const next = new Set<string>([currentEncodedId]);
  for (const id of resolved.mailboxAdd) next.add(id);
  for (const id of resolved.mailboxRemove) next.delete(id);
  return [...next];
}

interface UpdateOp {
  id: string;
  patch: Record<string, unknown>;
  uid: number;
  srcMbox: MailboxLookup;
  resolved: ResolvedPatch;
  destMbox: MailboxLookup | null;
}

// Identical flag/move operations against the same source mailbox share one
// IMAP command: "mark 200 as read" is a single UID STORE instead of 200.
function updateOpSignature(op: UpdateOp): string {
  return JSON.stringify({
    set: op.resolved.keywordSet ? Object.keys(op.resolved.keywordSet).sort() : null,
    add: [...op.resolved.keywordAdd].sort(),
    rem: [...op.resolved.keywordRemove].sort(),
    dest: op.destMbox?.id ?? null,
  });
}

async function applyEmailUpdatesBatched(
  updates: Record<string, Record<string, unknown>>,
  ctx: MailCtx,
  out: {
    updated: Record<string, unknown | null>;
    notUpdated: Record<string, SetError>;
    touchedMailboxes: Set<number>;
  },
): Promise<void> {
  const groups = new Map<string, UpdateOp[]>();
  for (const [id, patch] of Object.entries(updates)) {
    // Per-id validation mirrors applyEmailUpdate; anything invalid fails just
    // that id, exactly as the sequential path did.
    try {
      const parts = decodeEmailIdSafe(id);
      if (parts.accountIdx !== ctx.account.id) throw notFound();
      const srcMbox = lookupMailboxByIdx(ctx.store, ctx.account.id, parts.mailboxIdx);
      if (!srcMbox) throw notFound();
      const resolved = resolvePatch(patch as Record<string, unknown>);
      const writableTouched =
        resolved.mailboxFull !== null ||
        resolved.mailboxAdd.size > 0 ||
        resolved.mailboxRemove.size > 0 ||
        resolved.keywordSet !== null ||
        resolved.keywordAdd.size > 0 ||
        resolved.keywordRemove.size > 0;
      if (!writableTouched && resolved.rejectedProperties.length > 0) {
        throw new JmapError(
          "invalidProperties",
          "the IMAP backend cannot edit these fields in place; only mailboxIds and keywords are mutable",
          { properties: resolved.rejectedProperties },
        );
      }
      const currentEncodedId = encodeMailboxId({
        accountIdx: ctx.account.id,
        mailboxIdx: srcMbox.id,
      });
      const newMailboxIds = computeNewMailboxIds(resolved, currentEncodedId);
      let destMbox: MailboxLookup | null = null;
      if (newMailboxIds !== null) {
        if (newMailboxIds.length === 0) {
          // Empty mailboxIds = removed from all mailboxes ⇒ destroy. Rare;
          // apply individually.
          await applyEmailDestroy(id, ctx);
          out.updated[id] = null;
          out.touchedMailboxes.add(srcMbox.id);
          continue;
        }
        if (newMailboxIds.length > 1) {
          throw new JmapError(
            "invalidProperties",
            "multi-mailbox membership is not supported by the IMAP backend",
            { properties: ["mailboxIds"] },
          );
        }
        const [first] = newMailboxIds;
        if (!first) throw invalidArguments("mailboxIds entry missing");
        const target = lookupMailboxByEncodedId(ctx.store, ctx.account.id, first);
        if (target.id !== srcMbox.id) destMbox = target;
      }
      const op: UpdateOp = { id, patch: patch as Record<string, unknown>, uid: parts.uid, srcMbox, resolved, destMbox };
      const key = `${srcMbox.id}|${updateOpSignature(op)}`;
      const arr = groups.get(key) ?? [];
      arr.push(op);
      groups.set(key, arr);
    } catch (e) {
      out.notUpdated[id] = toSetError(e);
    }
  }

  for (const ops of groups.values()) {
    const { srcMbox, resolved, destMbox } = ops[0]!;
    const uids = ops.map((o) => o.uid);
    try {
      await withMailbox(ctx.client, srcMbox.name, async () => {
        await seeArrivalsBeforeWrite(ctx.client, uids);
        // Flag changes precede the move: after MOVE the source UIDs are gone.
        if (resolved.keywordSet !== null) {
          const flags = Object.keys(resolved.keywordSet).map(keywordToFlag);
          await ctx.client.messageFlagsSet(uids, flags, { uid: true });
        } else {
          if (resolved.keywordAdd.size > 0) {
            const flags = [...resolved.keywordAdd].map(keywordToFlag);
            await ctx.client.messageFlagsAdd(uids, flags, { uid: true });
          }
          if (resolved.keywordRemove.size > 0) {
            const flags = [...resolved.keywordRemove].map(keywordToFlag);
            await ctx.client.messageFlagsRemove(uids, flags, { uid: true });
          }
        }
        if (destMbox) {
          const moved = await ctx.client.messageMove(uids, destMbox.name, { uid: true });
          if (!moved) {
            throw new JmapError("serverFail", `MOVE to "${destMbox.name}" failed`);
          }
        }
      });
      if (destMbox) {
        // Source rows are gone; the copies in destMbox have new UIDs that the
        // next scan / Email/get will cache under their own ids.
        ctx.store.deleteEmailCacheUids(ctx.account.id, srcMbox.id, uids);
      }
      for (const op of ops) out.updated[op.id] = null;
      out.touchedMailboxes.add(srcMbox.id);
      if (destMbox) out.touchedMailboxes.add(destMbox.id);
    } catch {
      // The batched command failed as a unit — retry each id individually so
      // per-id success/error reporting stays exact.
      for (const op of ops) {
        try {
          await applyEmailUpdate(op.id, op.patch, ctx);
          out.updated[op.id] = null;
          out.touchedMailboxes.add(op.srcMbox.id);
          if (op.destMbox) out.touchedMailboxes.add(op.destMbox.id);
        } catch (e) {
          out.notUpdated[op.id] = toSetError(e);
        }
      }
    }
  }
}

async function applyEmailDestroysBatched(
  ids: string[],
  ctx: MailCtx,
  out: {
    destroyed: string[];
    notDestroyed: Record<string, SetError>;
    touchedMailboxes: Set<number>;
  },
): Promise<void> {
  const groups = new Map<number, { mbox: MailboxLookup; entries: { id: string; uid: number }[] }>();
  for (const id of ids) {
    try {
      const parts = decodeEmailIdSafe(id);
      if (parts.accountIdx !== ctx.account.id) throw notFound();
      const mbox = lookupMailboxByIdx(ctx.store, ctx.account.id, parts.mailboxIdx);
      if (!mbox) throw notFound();
      let g = groups.get(mbox.id);
      if (!g) {
        g = { mbox, entries: [] };
        groups.set(mbox.id, g);
      }
      g.entries.push({ id, uid: parts.uid });
    } catch (e) {
      out.notDestroyed[id] = toSetError(e);
    }
  }
  for (const g of groups.values()) {
    const uids = g.entries.map((e) => e.uid);
    try {
      await withMailbox(ctx.client, g.mbox.name, async () => {
        await seeArrivalsBeforeWrite(ctx.client, uids);
        await ctx.client.messageDelete(uids, { uid: true });
      });
      ctx.store.deleteEmailCacheUids(ctx.account.id, g.mbox.id, uids);
      for (const e of g.entries) out.destroyed.push(e.id);
      out.touchedMailboxes.add(g.mbox.id);
    } catch {
      for (const e of g.entries) {
        try {
          await applyEmailDestroy(e.id, ctx);
          out.destroyed.push(e.id);
          out.touchedMailboxes.add(g.mbox.id);
        } catch (err) {
          out.notDestroyed[e.id] = toSetError(err);
        }
      }
    }
  }
}

export async function applyEmailUpdate(
  id: string,
  patch: Record<string, unknown>,
  ctx: MailCtx,
): Promise<void> {
  const parts = decodeEmailIdSafe(id);
  if (parts.accountIdx !== ctx.account.id) throw notFound();

  const srcMbox = lookupMailboxByIdx(ctx.store, ctx.account.id, parts.mailboxIdx);
  if (!srcMbox) throw notFound();

  const resolved = resolvePatch(patch);
  // If every key in the patch was a non-writable JMAP Email property (subject,
  // from, headers/*, ...), there's nothing for us to do — but silently
  // succeeding would lie to the client. Surface invalidProperties.
  const writableTouched =
    resolved.mailboxFull !== null ||
    resolved.mailboxAdd.size > 0 ||
    resolved.mailboxRemove.size > 0 ||
    resolved.keywordSet !== null ||
    resolved.keywordAdd.size > 0 ||
    resolved.keywordRemove.size > 0;
  if (!writableTouched && resolved.rejectedProperties.length > 0) {
    throw new JmapError(
      "invalidProperties",
      "the IMAP backend cannot edit these fields in place; only mailboxIds and keywords are mutable",
      { properties: resolved.rejectedProperties },
    );
  }

  const currentEncodedId = encodeMailboxId({
    accountIdx: ctx.account.id,
    mailboxIdx: srcMbox.id,
  });
  const newMailboxIds = computeNewMailboxIds(resolved, currentEncodedId);

  // Resolve mailbox move target (we only support single-mailbox membership).
  let destMbox: MailboxLookup | null = null;
  if (newMailboxIds !== null) {
    if (newMailboxIds.length === 0) {
      // Empty mailboxIds = email removed from all mailboxes ⇒ destroy.
      await applyEmailDestroy(id, ctx);
      return;
    }
    if (newMailboxIds.length > 1) {
      throw new JmapError(
        "invalidProperties",
        "multi-mailbox membership is not supported by the IMAP backend",
        { properties: ["mailboxIds"] },
      );
    }
    const [first] = newMailboxIds;
    if (!first) throw invalidArguments("mailboxIds entry missing");
    const target = lookupMailboxByEncodedId(ctx.store, ctx.account.id, first);
    if (target.id !== srcMbox.id) destMbox = target;
  }

  // Apply flag changes in the source mailbox first, then move. After MOVE the
  // UID in the source is gone, so flag operations must precede the move.
  await withMailbox(ctx.client, srcMbox.name, async () => {
    if (resolved.keywordSet !== null) {
      const flags = Object.keys(resolved.keywordSet).map(keywordToFlag);
      await ctx.client.messageFlagsSet(`${parts.uid}`, flags, { uid: true });
    } else {
      if (resolved.keywordAdd.size > 0) {
        const flags = [...resolved.keywordAdd].map(keywordToFlag);
        await ctx.client.messageFlagsAdd(`${parts.uid}`, flags, { uid: true });
      }
      if (resolved.keywordRemove.size > 0) {
        const flags = [...resolved.keywordRemove].map(keywordToFlag);
        await ctx.client.messageFlagsRemove(`${parts.uid}`, flags, { uid: true });
      }
    }
    if (destMbox) {
      const moved = await ctx.client.messageMove(`${parts.uid}`, destMbox.name, { uid: true });
      if (!moved) {
        throw new JmapError("serverFail", `MOVE to "${destMbox.name}" failed`);
      }
    }
  });
}

/**
 * Each blob buildRfc822 writes for a create, with the number of parts that
 * carry it. Like buildRfc822, `attachments` is read only without a
 * `bodyStructure`.
 */
function referencedBlobIds(create: JmapEmailCreate): Map<string, number> {
  const out = new Map<string, number>();
  const walk = (p: BodyStructurePart): void => {
    if (p.blobId) out.set(p.blobId, (out.get(p.blobId) ?? 0) + 1);
    p.subParts?.forEach(walk);
  };
  if (create.bodyStructure) walk(create.bodyStructure);
  else create.attachments?.forEach(walk);
  return out;
}

interface CreatedEmailResult {
  id: string;
  blobId: string;
  threadId: string;
  size: number;
}

async function applyEmailCreate(
  payload: Record<string, unknown>,
  ctx: MailCtx,
): Promise<CreatedEmailResult> {
  // Resolve target mailbox (single-membership only).
  const mailboxIds = payload.mailboxIds;
  if (!mailboxIds || typeof mailboxIds !== "object") {
    throw new JmapError("invalidProperties", "mailboxIds is required", {
      properties: ["mailboxIds"],
    });
  }
  const ids = Object.entries(mailboxIds as Record<string, unknown>)
    .filter(([, v]) => v === true)
    .map(([k]) => k);
  if (ids.length === 0) {
    throw new JmapError("invalidProperties", "mailboxIds must contain at least one entry", {
      properties: ["mailboxIds"],
    });
  }
  if (ids.length > 1) {
    throw new JmapError("invalidProperties", "multi-mailbox membership is not supported", {
      properties: ["mailboxIds"],
    });
  }
  const target = lookupMailboxByEncodedId(ctx.store, ctx.account.id, ids[0]!);

  const keywords = (payload.keywords ?? {}) as Record<string, unknown>;
  const flags: string[] = [];
  for (const [kw, v] of Object.entries(keywords)) {
    if (v === true) {
      try {
        flags.push(keywordToFlag(kw));
      } catch (e) {
        throw new JmapError("invalidProperties", (e as Error).message, {
          properties: ["keywords"],
        });
      }
    }
  }

  // Before any blob is read: blobIds and bodyValues must be strings.
  checkEmailCreate(payload);

  // buildRfc822 looks blobs up synchronously, so load them first. Besides
  // uploads these can be parts of existing mail: a re-opened draft or a
  // forward references its attachments by their part blobIds.
  const blobs = new Map<string, { body: Buffer; ctype: string }>();
  let total = 0;
  for (const [blobId, parts] of referencedBlobIds(payload as JmapEmailCreate)) {
    // No more of a mail part is fetched than still fits, plus the one byte
    // that shows it does not.
    const blob = await readBlob(blobId, ctx, MAX_SIZE_ATTACHMENTS_PER_EMAIL - total);
    if (!blob) continue;
    // A blob named by several parts is written into the message once per part.
    total += blob.body.length * parts;
    if (total > MAX_SIZE_ATTACHMENTS_PER_EMAIL) {
      throw new JmapError("tooLarge", `attachments exceed ${MAX_SIZE_ATTACHMENTS_PER_EMAIL} octets`);
    }
    blobs.set(blobId, blob);
  }

  let mime: Buffer;
  try {
    mime = await buildRfc822(
      payload as JmapEmailCreate,
      ctx.account.host || "localhost",
      (blobId) => blobs.get(blobId) ?? null,
    );
  } catch (e) {
    // RFC 8621 §4.6: a part referencing an unknown blob fails the create.
    if (e instanceof MissingBlobError) {
      throw new JmapError("blobNotFound", e.message, { notFound: [e.blobId] });
    }
    throw e;
  }

  const idate = typeof payload.receivedAt === "string" ? new Date(payload.receivedAt) : undefined;
  const res = await ctx.client.append(target.name, mime, flags.length ? flags : undefined, idate);
  if (!res) {
    throw new JmapError("serverFail", `APPEND to "${target.name}" failed`);
  }

  // UIDPLUS gives us the new UID; without it we can't form a stable JMAP id.
  // Most modern servers (Stalwart, Dovecot, Cyrus) advertise it.
  if (res.uid == null) {
    throw new JmapError("serverFail", "server did not return UID for APPEND (no UIDPLUS)");
  }
  const uidvalidity = res.uidValidity != null ? Number(res.uidValidity) : target.uidvalidity;
  const emailId = encodeEmailId({
    accountIdx: ctx.account.id,
    mailboxIdx: target.id,
    uidvalidity,
    uid: res.uid,
  });
  return {
    id: emailId,
    blobId: encodeBlobId(emailId),
    threadId: emailId,
    size: mime.length,
  };
}

async function applyEmailDestroy(
  id: string,
  ctx: MailCtx,
): Promise<void> {
  const parts = decodeEmailIdSafe(id);
  if (parts.accountIdx !== ctx.account.id) throw notFound();
  const mbox = lookupMailboxByIdx(ctx.store, ctx.account.id, parts.mailboxIdx);
  if (!mbox) throw notFound();
  await withMailbox(ctx.client, mbox.name, async () => {
    await ctx.client.messageDelete(`${parts.uid}`, { uid: true });
  });
}

function decodeEmailIdSafe(id: string): ReturnType<typeof decodeEmailId> {
  try {
    return decodeEmailId(id);
  } catch {
    throw notFound();
  }
}

// Distinct mailbox indexes referenced by a set of email ids; undecodable ids
// are skipped (they can't correspond to a folder we track anyway).
function mailboxIdxsOf(emailIds: string[]): number[] {
  const out = new Set<number>();
  for (const id of emailIds) {
    try {
      out.add(decodeEmailId(id).mailboxIdx);
    } catch { /* opaque id */ }
  }
  return [...out];
}

// --- Email/parse, Email/import --------------------------------------------

interface ParsedEmail {
  // RFC 8621 §4.10 mandates these as null for not-stored emails.
  id: null;
  threadId: null;
  mailboxIds: null;
  keywords: null;
  blobId: string;
  size: number;
  receivedAt: string | null;
  messageId: string[] | null;
  inReplyTo: string[] | null;
  references: string[] | null;
  from: { name: string | null; email: string }[] | null;
  to: { name: string | null; email: string }[] | null;
  cc: { name: string | null; email: string }[] | null;
  bcc: { name: string | null; email: string }[] | null;
  replyTo: { name: string | null; email: string }[] | null;
  subject: string | null;
  sentAt: string | null;
  textBody: { partId: string; type: string }[] | null;
  htmlBody: { partId: string; type: string }[] | null;
  bodyValues: Record<string, { value: string; isEncodingProblem: false; isTruncated: false }> | null;
}

// Email/parse: turn a previously-uploaded RFC822 blob into a JMAP Email
// projection. Useful for the "preview a forwarded message" flow before
// importing it into a mailbox. We use mailparser (already a dep), which also
// handles QP/base64 transfer encoding for body parts internally.
export async function emailParse(
  args: { accountId: string; blobIds: string[] },
  ctx: { account: AccountRow; store: Store },
): Promise<{ accountId: string; parsed: Record<string, ParsedEmail>; notParsable: string[]; notFound: string[] }> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const { simpleParser } = await import("mailparser");
  const parsed: Record<string, ParsedEmail> = {};
  const notFound: string[] = [];
  const notParsable: string[] = [];
  for (const blobId of args.blobIds ?? []) {
    if (!blobId.startsWith("U")) {
      notFound.push(blobId);
      continue;
    }
    const upload = ctx.store.getUpload(blobId, ctx.account.id);
    if (!upload) {
      notFound.push(blobId);
      continue;
    }
    try {
      // Without the text-to-HTML step (it linkifies the text, which costs far
      // more than the size of the text). Email/parse returns `text` and
      // `html`, not mailparser's `textAsHtml`.
      const m = await simpleParser(upload.body, { skipTextToHtml: true });
      const collect = (
        f: { value?: { name?: string; address?: string }[] }
          | { value?: { name?: string; address?: string }[] }[]
          | undefined,
      ) => {
        if (!f) return null;
        const arr = Array.isArray(f) ? f : [f];
        const out: { name: string | null; email: string }[] = [];
        for (const v of arr) for (const a of v.value ?? []) {
          if (a.address) out.push({ name: a.name?.trim() || null, email: a.address });
        }
        return out.length ? out : null;
      };
      // mailparser surfaces the decoded plain-text and HTML bodies as `text`
      // and `html`. We project these into JMAP's textBody/htmlBody/bodyValues
      // shape so the conformance suite can read them. Multi-part bodies in
      // RFC 8621 ride on partId — we synthesize a single root part per kind
      // (1, 2) which is what most clients expect for a parsed preview.
      const textBody: { partId: string; type: string }[] = [];
      const htmlBody: { partId: string; type: string }[] = [];
      const bodyValues: Record<string, { value: string; isEncodingProblem: false; isTruncated: false }> = {};
      if (typeof m.text === "string" && m.text.length > 0) {
        textBody.push({ partId: "1", type: "text/plain" });
        bodyValues["1"] = { value: m.text, isEncodingProblem: false, isTruncated: false };
      }
      if (typeof m.html === "string" && m.html.length > 0) {
        htmlBody.push({ partId: "2", type: "text/html" });
        bodyValues["2"] = { value: m.html, isEncodingProblem: false, isTruncated: false };
      }
      parsed[blobId] = {
        id: null,
        threadId: null,
        mailboxIds: null,
        keywords: null,
        blobId,
        size: upload.body.length,
        receivedAt: isoDate(m.date),
        messageId: m.messageId ? [m.messageId.replace(/^<|>$/g, "")] : null,
        inReplyTo: m.inReplyTo ? [m.inReplyTo.replace(/^<|>$/g, "")] : null,
        references: Array.isArray(m.references)
          ? m.references.map((r) => r.replace(/^<|>$/g, ""))
          : m.references
            ? [m.references.replace(/^<|>$/g, "")]
            : null,
        from: collect(m.from),
        to: collect(m.to),
        cc: collect(m.cc),
        bcc: collect(m.bcc),
        replyTo: collect(m.replyTo),
        subject: m.subject ?? null,
        sentAt: isoDate(m.date),
        textBody: textBody.length ? textBody : null,
        htmlBody: htmlBody.length ? htmlBody : null,
        bodyValues: Object.keys(bodyValues).length ? bodyValues : null,
      };
    } catch {
      notParsable.push(blobId);
    }
  }
  return { accountId: args.accountId, parsed, notParsable, notFound };
}

export interface EmailImportArgs {
  accountId: string;
  ifInState?: string | null;
  emails: Record<
    string,
    { blobId: string; mailboxIds: Record<string, boolean>; keywords?: Record<string, boolean>; receivedAt?: string }
  >;
}

// Email/import: APPEND an uploaded RFC822 blob into a mailbox.
export async function emailImport(
  args: EmailImportArgs,
  ctx: MailCtx,
): Promise<{
  accountId: string;
  oldState: string;
  newState: string;
  created: Record<string, { id: string; blobId: string; threadId: string; size: number }> | null;
  notCreated: Record<string, SetError> | null;
}> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const oldState = accountEmailState(ctx.store, ctx.account.id);
  if (args.ifInState != null && args.ifInState !== oldState) {
    throw new JmapError("stateMismatch", "ifInState does not match current Email state");
  }
  const created: Record<string, { id: string; blobId: string; threadId: string; size: number }> = {};
  const notCreated: Record<string, SetError> = {};
  for (const [cid, payload] of Object.entries(args.emails ?? {})) {
    try {
      created[cid] = await applyEmailImport(payload, ctx);
    } catch (e) {
      notCreated[cid] = toSetError(e);
    }
  }
  if (Object.keys(created).length > 0) {
    invalidateSearchCacheForAccount(ctx.account.id);
    ctx.store.recordChanges(ctx.account.id, "email", {
      created: Object.values(created).map((c) => c.id),
    });
    const touched = mailboxIdxsOf(Object.values(created).map((c) => c.id));
    recordMailboxUpdates(ctx.store, ctx.account.id, touched);
    await refreshMailboxCounts(ctx.client, ctx.account, ctx.store, touched).catch(() => {});
  }
  return {
    accountId: args.accountId,
    oldState,
    newState: accountEmailState(ctx.store, ctx.account.id),
    created: Object.keys(created).length ? created : null,
    notCreated: Object.keys(notCreated).length ? notCreated : null,
  };
}

async function applyEmailImport(
  payload: {
    blobId: string;
    mailboxIds: Record<string, boolean>;
    keywords?: Record<string, boolean>;
    receivedAt?: string;
  },
  ctx: MailCtx,
): Promise<{ id: string; blobId: string; threadId: string; size: number }> {
  if (typeof payload.blobId !== "string" || !payload.blobId.startsWith("U")) {
    // RFC-wise this could be either invalidProperties (malformed reference) or
    // blobNotFound (the resource isn't there). The conformance suite expects
    // invalidProperties when the blobId can't possibly resolve in this
    // accountId — which matches our scheme: only "U…" ids exist. Reserve
    // blobNotFound for the structurally-valid-but-expired case below.
    throw new JmapError("invalidProperties", "blobId must reference a prior upload", {
      properties: ["blobId"],
    });
  }
  const upload = ctx.store.getUpload(payload.blobId, ctx.account.id);
  if (!upload) throw new JmapError("blobNotFound", "uploaded blob has expired or does not exist");

  const targetIds = Object.entries(payload.mailboxIds ?? {})
    .filter(([, v]) => v === true)
    .map(([k]) => k);
  if (targetIds.length === 0) {
    throw new JmapError("invalidProperties", "mailboxIds must contain at least one entry", {
      properties: ["mailboxIds"],
    });
  }
  if (targetIds.length > 1) {
    throw new JmapError("invalidProperties", "multi-mailbox membership is not supported", {
      properties: ["mailboxIds"],
    });
  }
  const target = lookupMailboxByEncodedId(ctx.store, ctx.account.id, targetIds[0]!);
  const flags: string[] = [];
  for (const [kw, v] of Object.entries(payload.keywords ?? {})) {
    if (v === true) {
      try {
        flags.push(keywordToFlag(kw));
      } catch (e) {
        throw new JmapError("invalidProperties", (e as Error).message, { properties: ["keywords"] });
      }
    }
  }
  const idate = payload.receivedAt ? new Date(payload.receivedAt) : undefined;
  const res = await ctx.client.append(target.name, upload.body, flags.length ? flags : undefined, idate);
  if (!res || res.uid == null) {
    throw new JmapError("serverFail", "APPEND did not return a UID (no UIDPLUS)");
  }
  const uidvalidity = res.uidValidity != null ? Number(res.uidValidity) : target.uidvalidity;
  const emailId = encodeEmailId({
    accountIdx: ctx.account.id,
    mailboxIdx: target.id,
    uidvalidity,
    uid: res.uid,
  });
  return {
    id: emailId,
    blobId: encodeBlobId(emailId),
    threadId: emailId,
    size: upload.body.length,
  };
}

// --- SearchSnippet/get ----------------------------------------------------

// SearchSnippet/get returns the matching text fragments for a Filter, used
// by webmail UIs to highlight hits in result rows. IMAP SEARCH does not give
// us back the matching offsets, so the only conforming response is `null`
// snippets per RFC 8621 §3.4 — clients fall back to their own highlighter.
//
// Note: RFC 8621 §5 makes notFound an Id[]|null (null when every id resolved),
// not the standard String[] used elsewhere. We don't actually look the email
// up in IMAP here — the client just passed us ids — so we use a structural
// check on the id format to decide "found vs notFound".
export async function searchSnippetGet(
  args: { accountId: string; filter?: unknown; emailIds: string[] },
  ctx: { account: AccountRow },
): Promise<{
  accountId: string;
  list: { emailId: string; subject: null; preview: null }[];
  notFound: string[] | null;
}> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const list: { emailId: string; subject: null; preview: null }[] = [];
  const notFound: string[] = [];
  for (const emailId of args.emailIds ?? []) {
    let valid = false;
    try {
      const parts = decodeEmailId(emailId);
      valid = parts.accountIdx === ctx.account.id;
    } catch {
      valid = false;
    }
    if (valid) list.push({ emailId, subject: null, preview: null });
    else notFound.push(emailId);
  }
  return {
    accountId: args.accountId,
    list,
    notFound: notFound.length ? notFound : null,
  };
}

// --- Email/changes, Email/queryChanges, Email/copy ------------------------

// Email/changes is answered from the persistent change log when sinceState
// falls inside the retained window. Outside that window or across a gap
// we degrade to `cannotCalculateChanges` honestly — we never fabricate a diff.
export async function emailChanges(
  args: { accountId: string; sinceState: string },
  ctx: { account: AccountRow; store: Store },
): Promise<ChangesResponse> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const currentNumeric = ctx.store.getState(ctx.account.id, "email");
  const currentRaw = accountEmailState(ctx.store, ctx.account.id);
  let sinceNumeric: number;
  try {
    sinceNumeric = decodeEmailState(args.sinceState).modseq;
  } catch {
    return changesOrCannotCalculate(args.accountId, args.sinceState, currentRaw);
  }
  return changesFromLog({
    accountId: args.accountId,
    store: ctx.store,
    numericAccountId: ctx.account.id,
    kind: "email",
    sinceStateRaw: args.sinceState,
    sinceStateNumeric: sinceNumeric,
    currentStateRaw: currentRaw,
    currentStateNumeric: currentNumeric,
  });
}

export async function emailQueryChanges(
  args: EmailQueryArgs & { sinceQueryState: string; upToId?: string | null },
  ctx: MailCtx,
): Promise<QueryChangesResponse> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const currentNumeric = ctx.store.getState(ctx.account.id, "email");
  const currentRaw = accountEmailState(ctx.store, ctx.account.id);
  if (args.sinceQueryState === currentRaw) {
    return queryChangesOrCannotCalculate(args.accountId, args.sinceQueryState, currentRaw);
  }

  let sinceNumeric: number;
  try {
    sinceNumeric = decodeEmailState(args.sinceQueryState).modseq;
  } catch {
    throw new JmapError("cannotCalculateChanges", "unparseable sinceQueryState");
  }
  const entries = ctx.store.entriesSince(ctx.account.id, "email", sinceNumeric, currentNumeric);
  if (!entries) throw new JmapError("cannotCalculateChanges", "out-of-window");

  // Re-run the query to know which ids the client should currently see.
  // The diff is then: removed = (destroyed ∪ updated-and-no-longer-matches);
  // added = (created-now-matches ∪ updated-now-matches). For an MVP we only
  // surface destroyed and created against the live result set — that covers
  // the after-add and after-remove conformance cases without claiming more
  // accuracy than the log gives us.
  const fresh = await emailQuery(args, ctx);
  const liveSet = new Set(fresh.ids);
  const removed: string[] = [];
  const added: { id: string; index: number }[] = [];
  const seenRemoved = new Set<string>();
  const seenAdded = new Set<string>();
  for (const e of entries) {
    if (e.action === "destroyed" && !seenRemoved.has(e.id) && !liveSet.has(e.id)) {
      seenRemoved.add(e.id);
      removed.push(e.id);
    } else if (e.action === "created" && liveSet.has(e.id) && !seenAdded.has(e.id)) {
      seenAdded.add(e.id);
      const index = fresh.ids.indexOf(e.id);
      added.push({ id: e.id, index });
    }
  }
  return {
    accountId: args.accountId,
    oldQueryState: args.sinceQueryState,
    newQueryState: currentRaw,
    total: fresh.total,
    removed,
    added,
  };
}

export interface EmailCopyArgs {
  fromAccountId: string;
  accountId: string;
  ifFromInState?: string | null;
  ifInState?: string | null;
  create: Record<string, { id: string; mailboxIds: Record<string, boolean>; keywords?: Record<string, boolean> }>;
  onSuccessDestroyOriginal?: boolean;
  destroyFromIfInState?: string | null;
}

export interface EmailCopyResponse {
  fromAccountId: string;
  accountId: string;
  oldState: string;
  newState: string;
  created: Record<string, { id: string; blobId: string; threadId: string; size: number }> | null;
  notCreated: Record<string, SetError> | null;
}

// Cross-account copy is not supported: providers don't share IMAP namespaces.
// Within the same account we copy with IMAP COPY, which preserves UIDs only
// on UIDPLUS-aware servers (the same UIDPLUS dependency Email/set already
// has — see applyEmailCreate).
export async function emailCopy(
  args: EmailCopyArgs,
  ctx: MailCtx,
): Promise<EmailCopyResponse> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  if (args.fromAccountId !== args.accountId) {
    throw new JmapError(
      "fromAccountNotFound",
      "cross-account Email/copy is not supported by the IMAP backend",
    );
  }
  const oldState = accountEmailState(ctx.store, ctx.account.id);
  if (args.ifInState != null && args.ifInState !== oldState) {
    throw new JmapError("stateMismatch", "ifInState does not match current Email state");
  }
  if (args.ifFromInState != null && args.ifFromInState !== oldState) {
    throw new JmapError("stateMismatch", "ifFromInState does not match current Email state");
  }

  const created: Record<string, { id: string; blobId: string; threadId: string; size: number }> = {};
  const notCreated: Record<string, SetError> = {};
  const successfulOriginals: string[] = [];

  for (const [cid, payload] of Object.entries(args.create ?? {})) {
    try {
      const result = await applyEmailCopy(payload, ctx);
      created[cid] = result;
      successfulOriginals.push(payload.id);
    } catch (e) {
      notCreated[cid] = toSetError(e);
    }
  }

  if (args.onSuccessDestroyOriginal === true) {
    for (const id of successfulOriginals) {
      try {
        await applyEmailDestroy(id, ctx);
      } catch {
        // best effort - the copy already succeeded
      }
    }
  }

  if (Object.keys(created).length > 0) {
    invalidateSearchCacheForAccount(ctx.account.id);
    ctx.store.recordChanges(ctx.account.id, "email", {
      created: Object.values(created).map((c) => c.id),
      destroyed: args.onSuccessDestroyOriginal ? successfulOriginals : [],
    });
    const touched = mailboxIdxsOf([
      ...Object.values(created).map((c) => c.id),
      ...(args.onSuccessDestroyOriginal ? successfulOriginals : []),
    ]);
    recordMailboxUpdates(ctx.store, ctx.account.id, touched);
    await refreshMailboxCounts(ctx.client, ctx.account, ctx.store, touched).catch(() => {});
  }

  return {
    fromAccountId: args.fromAccountId,
    accountId: args.accountId,
    oldState,
    newState: accountEmailState(ctx.store, ctx.account.id),
    created: Object.keys(created).length ? created : null,
    notCreated: Object.keys(notCreated).length ? notCreated : null,
  };
}

async function applyEmailCopy(
  payload: { id: string; mailboxIds: Record<string, boolean>; keywords?: Record<string, boolean> },
  ctx: MailCtx,
): Promise<{ id: string; blobId: string; threadId: string; size: number }> {
  const srcParts = decodeEmailIdSafe(payload.id);
  if (srcParts.accountIdx !== ctx.account.id) throw notFound();
  const srcMbox = lookupMailboxByIdx(ctx.store, ctx.account.id, srcParts.mailboxIdx);
  if (!srcMbox) throw notFound();

  const targetIds = Object.entries(payload.mailboxIds ?? {})
    .filter(([, v]) => v === true)
    .map(([k]) => k);
  if (targetIds.length === 0) {
    throw new JmapError("invalidProperties", "mailboxIds must contain at least one entry", {
      properties: ["mailboxIds"],
    });
  }
  if (targetIds.length > 1) {
    throw new JmapError("invalidProperties", "multi-mailbox membership is not supported", {
      properties: ["mailboxIds"],
    });
  }
  const target = lookupMailboxByEncodedId(ctx.store, ctx.account.id, targetIds[0]!);

  const copyResult = await withMailbox(ctx.client, srcMbox.name, async () => {
    return ctx.client.messageCopy(`${srcParts.uid}`, target.name, { uid: true });
  });
  if (!copyResult) {
    throw new JmapError("serverFail", `COPY to "${target.name}" failed`);
  }
  // imapflow returns `uidMap` (src UID → dst UID) when UIDPLUS is advertised.
  const newUid = copyResult.uidMap?.get(srcParts.uid) ?? null;
  if (newUid == null) {
    throw new JmapError("serverFail", "server did not return UID for COPY (no UIDPLUS)");
  }
  const uidvalidity =
    copyResult.uidValidity != null ? Number(copyResult.uidValidity) : target.uidvalidity;

  // Apply keyword changes on the new copy if requested.
  const keywords = payload.keywords ?? {};
  const flags: string[] = [];
  for (const [kw, v] of Object.entries(keywords)) {
    if (v === true) flags.push(keywordToFlag(kw));
  }
  if (flags.length > 0) {
    await withMailbox(ctx.client, target.name, async () => {
      await ctx.client.messageFlagsSet(`${newUid}`, flags, { uid: true });
    });
  }

  const newId = encodeEmailId({
    accountIdx: ctx.account.id,
    mailboxIdx: target.id,
    uidvalidity,
    uid: newUid,
  });
  // Without fetching the MIME we don't know the size; report 0 rather than
  // the source size (which may differ if server adds trailing markers).
  // Clients that need size will issue Email/get on the new id.
  return { id: newId, blobId: encodeBlobId(newId), threadId: newId, size: 0 };
}

// Test surface — kept private from production code paths but exposed under a
// reserved name so unit specs can exercise patch resolution without spinning
// up an IMAP connection.
export const __test = { resolvePatch, computeNewMailboxIds };
