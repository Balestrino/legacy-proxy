// Bulwark's unified views ("all", "unread", "starred" over several folders at
// once) send Email/query with OR of inMailbox conditions. The proxy knew a
// query's folder only alone or under AND: for this filter it walked every
// folder of the account with a search that has an empty OR branch, which Gmail
// answers "BAD Could not parse command": a minute of work and an empty view
// (seen in production on 2026-12-02). The named folders are now searched for
// the rest of the filter; on Gmail a message filed under several of them is
// listed once.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { Store, type AccountRow } from "../../src/state/store.js";
import { emailQuery, invalidateFolderCounts } from "../../src/jmap/methods/email.js";
import { listMailboxes } from "../../src/jmap/methods/mailbox.js";
import { compileFilter, splitFolderChoice, UnsupportedFilter } from "../../src/imap/search.js";
import { decodeEmailId, encodeMailboxId } from "../../src/mapping/ids.js";

let dir: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "choice-"));
  store = new Store(dir);
});
afterEach(() => {
  vi.restoreAllMocks();
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

// A message: its UID in the folder, its flags, Gmail's id of it.
type Message = { uid: number; flags: string[]; gm: string };
type Folder = { messages: Message[]; modseq: bigint };

function fakeServer(folders: Record<string, Folder>) {
  const log = { selects: [] as string[], searches: [] as string[] };
  let held: Promise<void> = Promise.resolve();
  const client = {
    mailbox: null as unknown,
    capabilities: new Map([["CONDSTORE", true]]),
    list: async () => Object.entries(folders).map(([p, f]) => ({
      path: p, name: p, delimiter: "/", subscribed: true,
      status: {
        messages: f.messages.length, uidValidity: 1n, uidNext: Math.max(0, ...f.messages.map((m) => m.uid)) + 1,
        unseen: f.messages.filter((m) => !m.flags.includes("\\Seen")).length, highestModseq: f.modseq,
      },
    })),
    getMailboxLock: async (p: string) => {
      const before = held;
      let release = () => {};
      held = new Promise<void>((resolve) => { release = resolve; });
      await before;
      log.selects.push(p);
      client.mailbox = { path: p, exists: folders[p]!.messages.length, uidValidity: 1n, highestModseq: folders[p]!.modseq };
      return { release };
    },
    noop: async () => {},
    fetch: async function* () {},
    search: async (q: Record<string, unknown>) => {
      const open = (client.mailbox as { path: string }).path;
      // An empty OR branch is what Gmail could not parse.
      if (Array.isArray(q.or) && q.or.some((t) => Object.keys(t as object).length === 0)) throw new Error("BAD Could not parse command");
      log.searches.push(`${open} ${JSON.stringify(q)}`);
      return folders[open]!.messages
        .filter((m) => (!(q.unseen || q.seen === false) || !m.flags.includes("\\Seen")) && (!q.flagged || m.flags.includes("\\Flagged")))
        .map((m) => m.uid);
    },
  };
  return { client: client as unknown as ImapFlow, log };
}

// Message A (unread) is in the Inbox, Important and the label Clients; B
// (unread) only under Clients and Important; C is read; D (unread, starred) is
// in the Inbox and Starred. All Mail has everything; Sent has one message.
function gmailFolders(): Record<string, Folder> {
  const seen = ["\\Seen"];
  return {
    "[Gmail]/All Mail": { modseq: 1n, messages: [{ uid: 11, flags: [], gm: "A" }, { uid: 12, flags: [], gm: "B" }, { uid: 13, flags: seen, gm: "C" }, { uid: 14, flags: ["\\Flagged"], gm: "D" }, { uid: 15, flags: [], gm: "S" }] },
    "[Gmail]/Important": { modseq: 1n, messages: [{ uid: 21, flags: [], gm: "A" }, { uid: 22, flags: [], gm: "B" }] },
    INBOX: { modseq: 1n, messages: [{ uid: 1, flags: [], gm: "A" }, { uid: 3, flags: seen, gm: "C" }, { uid: 4, flags: ["\\Flagged"], gm: "D" }] },
    Clients: { modseq: 1n, messages: [{ uid: 31, flags: [], gm: "A" }, { uid: 32, flags: [], gm: "B" }] },
    Read: { modseq: 1n, messages: [{ uid: 41, flags: seen, gm: "C" }] },
    "[Gmail]/Starred": { modseq: 1n, messages: [{ uid: 51, flags: ["\\Flagged"], gm: "D" }] },
    "[Gmail]/Sent Mail": { modseq: 1n, messages: [{ uid: 61, flags: [], gm: "S" }] },
  };
}
// Arrival order: A, B, C, D, S.
const DATE: Record<string, number> = { A: 1000, B: 2000, C: 3000, D: 4000, S: 5000 };

let epoch = 0;
async function setup(kind = "gmail") {
  // The search cache and the kept results outlive a test's store: a range of its own.
  epoch += 1_000_000;
  const folders = gmailFolders();
  for (const f of Object.values(folders)) f.modseq += BigInt(epoch);
  const { client, log } = fakeServer(folders);
  const account = store.upsertAccount({ slug: "u", kind, host: "h", username: "u", vault: Buffer.from("v") }) as AccountRow;
  invalidateFolderCounts(account.id);
  const relist = async () => { await listMailboxes(client, account, store, { force: true }); };
  await relist();
  const boxes = store.prep(`SELECT id, name FROM mailbox WHERE account_id = ?`).all(account.id) as { id: number; name: string }[];
  const idx = Object.fromEntries(boxes.map((b) => [b.name, b.id]));
  const nameOf = new Map(boxes.map((b) => [b.id, b.name]));
  // What the scans leave: a row per message with its date and Gmail's id.
  store.upsertEmailCacheRows(Object.entries(folders).flatMap(([name, f]) => f.messages.map((m) => ({
    accountId: account.id, mailboxId: idx[name]!, uidvalidity: 1, uid: m.uid, threadId: `t${m.gm}`, internaldate: DATE[m.gm]!, gmMsgid: m.gm,
  }))));
  const ctx = { account, client, store } as unknown as Parameters<typeof emailQuery>[1];
  const id = (name: string) => encodeMailboxId({ accountIdx: account.id, mailboxIdx: idx[name]! });
  const anyOf = (...names: string[]) => ({ operator: "OR" as const, conditions: names.map((n) => ({ inMailbox: id(n) })) });
  const query = async (filter: unknown, extra: Record<string, unknown> = {}) => {
    log.selects = [];
    log.searches = [];
    const out = await emailQuery({
      accountId: String(account.id), filter, sort: [{ property: "receivedAt", isAscending: false }], calculateTotal: true, limit: 50, ...extra,
    } as never, ctx);
    return {
      hits: out.ids.map((e) => { const p = decodeEmailId(e); return `${nameOf.get(p.mailboxIdx)}:${p.uid}`; }),
      total: out.total, selected: [...log.selects].sort(),
    };
  };
  return { folders, log, query, anyOf, id, relist, account };
}
const VIEW = ["INBOX", "[Gmail]/Important", "Clients", "Read", "[Gmail]/Starred"];

describe("Email/query over a choice of folders", () => {
  it("lists the unread of those folders, each message once, newest first, without opening the others", async () => {
    const { query, anyOf } = await setup();
    const out = await query({ operator: "AND", conditions: [anyOf(...VIEW), { notKeyword: "$seen" }] });
    // D: Inbox before Starred. B: the label before Important. A: Inbox before the label and Important.
    expect(out.hits).toEqual(["INBOX:4", "Clients:32", "INBOX:1"]);
    expect(out.total).toBe(3);
    // "Read" has nothing unread, says the folder list: not opened. Sent and All Mail were not asked.
    expect(out.selected).toEqual(["Clients", "INBOX", "[Gmail]/Important", "[Gmail]/Starred"]);
  });

  it("lists everything in those folders when the choice is the whole filter", async () => {
    const { query, anyOf } = await setup();
    const out = await query(anyOf(...VIEW));
    expect(out.hits).toEqual(["INBOX:4", "INBOX:3", "Clients:32", "INBOX:1"]);
    expect(out.total).toBe(4);
    expect(out.selected).toEqual([...VIEW].sort());
  });

  it("pages over the list of messages, not of copies", async () => {
    const { query, anyOf } = await setup();
    const filter = anyOf(...VIEW);
    expect((await query(filter, { limit: 2 })).hits).toEqual(["INBOX:4", "INBOX:3"]);
    const next = await query(filter, { limit: 2, position: 2 });
    expect(next.hits).toEqual(["Clients:32", "INBOX:1"]);
    expect(next.total).toBe(4);
  });

  it("searches a folder again only when it changed", async () => {
    const { query, anyOf, folders, relist } = await setup();
    const filter = { operator: "AND", conditions: [anyOf(...VIEW), { notKeyword: "$seen" }] };
    await query(filter);
    expect((await query(filter)).selected).toEqual([]);
    // B is read under the label, as another client would do it: the folder's unread count moves.
    folders.Clients!.messages[1]!.flags = ["\\Seen"];
    folders["[Gmail]/Important"]!.messages[1]!.flags = ["\\Seen"];
    // On Gmail HIGHESTMODSEQ is the account's: it moves in every folder.
    for (const f of Object.values(folders)) f.modseq += 1n;
    await relist();
    const out = await query(filter);
    expect(out.hits).toEqual(["INBOX:4", "INBOX:1"]);
    expect(out.selected).toEqual(["Clients", "[Gmail]/Important"]);
  });

  it("does not trust the counts for a flag they do not show", async () => {
    const { query, anyOf, folders, relist } = await setup();
    const filter = { operator: "AND", conditions: [anyOf(...VIEW), { hasKeyword: "$flagged" }] };
    expect((await query(filter)).hits).toEqual(["INBOX:4"]);
    expect((await query(filter)).selected).toEqual([]);            // nothing moved at all
    // A is starred by another client: no count changes, only the account's HIGHESTMODSEQ.
    for (const [name, uid] of [["INBOX", 1], ["[Gmail]/Important", 21], ["Clients", 31]] as const) {
      folders[name]!.messages.find((m) => m.uid === uid)!.flags.push("\\Flagged");
    }
    for (const f of Object.values(folders)) f.modseq += 1n;
    await relist();
    expect((await query(filter)).hits).toEqual(["INBOX:4", "INBOX:1"]);
  });

  it("lists every copy on a server that is not Gmail", async () => {
    const { query, anyOf } = await setup("imap");
    const out = await query({ operator: "AND", conditions: [anyOf("INBOX", "Clients"), { notKeyword: "$seen" }] });
    // A is listed in both folders (same arrival time: either order).
    expect(out.hits.slice(0, 2)).toEqual(["INBOX:4", "Clients:32"]);
    expect(out.hits.slice(2).sort()).toEqual(["Clients:31", "INBOX:1"]);
    expect(out.total).toBe(4);
  });

  it("still answers a single folder under OR the same way", async () => {
    const { query, anyOf } = await setup();
    expect((await query(anyOf("INBOX"))).hits).toEqual(["INBOX:4", "INBOX:3", "INBOX:1"]);
  });

  it("refuses at once a filter it cannot search for, instead of sending it to every folder", async () => {
    const { query, id, log } = await setup();
    const filter = { operator: "OR", conditions: [{ inMailbox: id("INBOX") }, { notKeyword: "$seen" }] };
    await expect(query(filter)).rejects.toMatchObject({ type: "unsupportedFilter" });
    expect(log.selects).toEqual([]);
  });
});

describe("a filter's choice of folders", () => {
  const a = { inMailbox: "a" }, b = { inMailbox: "b" };
  it("is an OR of inMailbox conditions, alone or under AND", () => {
    expect(splitFolderChoice({ operator: "OR", conditions: [a, b] })).toEqual({ mailboxes: ["a", "b"], rest: {} });
    expect(splitFolderChoice({ operator: "AND", conditions: [{ operator: "OR", conditions: [a, b] }, { notKeyword: "$seen" }] }))
      .toEqual({ mailboxes: ["a", "b"], rest: { notKeyword: "$seen" } });
    expect(splitFolderChoice({ operator: "AND", conditions: [{ text: "x" }, { operator: "OR", conditions: [a, b] }, { hasKeyword: "$flagged" }] }))
      .toEqual({ mailboxes: ["a", "b"], rest: { operator: "AND", conditions: [{ text: "x" }, { hasKeyword: "$flagged" }] } });
  });
  it("is nothing else", () => {
    expect(splitFolderChoice(a)).toBeNull();
    expect(splitFolderChoice({ operator: "AND", conditions: [a, { text: "x" }] })).toBeNull();
    expect(splitFolderChoice({ operator: "OR", conditions: [a, { text: "x" }] })).toBeNull();
    expect(splitFolderChoice({ operator: "OR", conditions: [a, { inMailbox: "b", text: "x" }] })).toBeNull();
    expect(splitFolderChoice({ operator: "NOT", conditions: [a, b] })).toBeNull();
    expect(splitFolderChoice({ operator: "OR", conditions: [] })).toBeNull();
    // What is left names a folder itself: not ours to guess.
    expect(splitFolderChoice({ operator: "AND", conditions: [{ operator: "OR", conditions: [a, b] }, { inMailbox: "c" }] })).toBeNull();
  });
});

describe("a search the server cannot parse", () => {
  it("is never compiled: a branch of OR or NOT that compiles to nothing is refused", () => {
    expect(() => compileFilter({ operator: "OR", conditions: [{ inMailbox: "a" }, { text: "x" }] })).toThrow(UnsupportedFilter);
    expect(() => compileFilter({ operator: "NOT", conditions: [{ inMailbox: "a" }] })).toThrow(UnsupportedFilter);
    expect(() => compileFilter({ operator: "OR", conditions: [{ hasAttachment: true } as never, { text: "x" }] })).toThrow(UnsupportedFilter);
    // What compiled before still does.
    expect(compileFilter({ operator: "OR", conditions: [{ from: "a" }, { to: "b" }] })).toEqual({ or: [{ from: "a" }, { to: "b" }] });
    expect(compileFilter({ operator: "NOT", conditions: [{ hasKeyword: "$seen" }] })).toEqual({ not: { or: [{ seen: true }] } });
  });
});
