// Collapsing a message list used to materialise the thread index of the whole
// account: on a 480,000-message Gmail account that stopped the process for
// seven to eight seconds on every list load. A list now reads the threads of
// its own folder from the cache table and keeps only that folder current.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { Store, type AccountRow } from "../../src/state/store.js";
import { cachedThreadLookup, folderThreadLookup, threadChanges } from "../../src/jmap/methods/threads.js";
import { emailQuery } from "../../src/jmap/methods/email.js";
import { listMailboxes } from "../../src/jmap/methods/mailbox.js";
import { encodeEmailId, encodeMailboxId } from "../../src/mapping/ids.js";
import { computeThreadIdFromHeaders, parseHeaderBlock } from "../../src/imap/headers.js";
import { encodeEmailState } from "../../src/state/states.js";

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "threadlookup-"));
  store = new Store(dir);
});

afterEach(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

type Message = { uid: number; headers: string };
type Folder = { uidValidity: bigint; uidNext: number; messages: Message[] };

function headersOf(messageId: string, references?: string): string {
  return `Message-ID: <${messageId}>\r\n` + (references ? `References: <${references}>\r\n` : "") + "\r\n";
}

function threadOfHeaders(block: string): string {
  return computeThreadIdFromHeaders(parseHeaderBlock(block), null)!;
}

function fakeServer(folders: Record<string, Folder>) {
  const log = { lists: 0, selects: [] as string[], fetches: [] as string[], searches: 0 };
  const client = {
    mailbox: null as unknown,
    list: async () => {
      log.lists++;
      return Object.entries(folders).map(([p, f]) => ({
        path: p, name: p, delimiter: "/", subscribed: true,
        status: { messages: f.messages.length, uidNext: f.uidNext, uidValidity: f.uidValidity, unseen: 0 },
      }));
    },
    getMailboxLock: async (p: string) => {
      log.selects.push(p);
      const f = folders[p]!;
      client.mailbox = { path: p, exists: f.messages.length, uidNext: f.uidNext, uidValidity: f.uidValidity };
      return { release: () => {} };
    },
    noop: async () => {},
    fetch: async function* (range: string) {
      log.fetches.push(range);
      const f = folders[(client.mailbox as { path: string }).path]!;
      const wanted = /^(\d+):\*$/.exec(range);
      const listed = wanted ? null : new Set(range.split(",").map(Number));
      for (const m of f.messages) {
        if (wanted ? m.uid >= Number(wanted[1]) : listed!.has(m.uid)) {
          yield { uid: m.uid, envelope: {}, internalDate: new Date(m.uid * 1000), headers: Buffer.from(m.headers) };
        }
      }
    },
    search: async () => {
      log.searches++;
      return folders[(client.mailbox as { path: string }).path]!.messages.map((m) => m.uid);
    },
  };
  return { client: client as unknown as ImapFlow, log };
}

// One account with its folders listed and, when asked, already scanned.
async function setup(folders: Record<string, Folder>, scanned: string[]) {
  const { client, log } = fakeServer(folders);
  const account = store.upsertAccount({ slug: "big", kind: "gmail", host: "h", username: "u", vault: Buffer.from("v") });
  await listMailboxes(client, account, store, { force: true });
  const boxes = new Map(
    (store.prep("SELECT id, name FROM mailbox WHERE account_id = ?").all(account.id) as { id: number; name: string }[])
      .map((b) => [b.name, b.id] as const),
  );
  for (const name of scanned) {
    const f = folders[name]!;
    store.upsertEmailCacheRows(f.messages.map((m) => ({
      accountId: account.id, mailboxId: boxes.get(name)!, uidvalidity: Number(f.uidValidity), uid: m.uid,
      threadId: threadOfHeaders(m.headers), internaldate: m.uid * 1000,
    })));
    store.putMailboxScan({
      account_id: account.id, mailbox_id: boxes.get(name)!, uidvalidity: Number(f.uidValidity),
      uidnext: f.uidNext, messages: f.messages.length, scanned_at: 1,
    });
  }
  log.lists = 0;
  log.selects = [];
  const id = (name: string, uid: number, uidvalidity = Number(folders[name]!.uidValidity)) =>
    encodeEmailId({ accountIdx: account.id, mailboxIdx: boxes.get(name)!, uidvalidity, uid });
  return { client, log, account, boxes, id };
}

function inbox(count: number): Folder {
  // Every third message answers the previous one, so threads really collapse.
  const messages: Message[] = [];
  for (let uid = 1; uid <= count; uid++) {
    messages.push({ uid, headers: uid % 3 === 0 ? headersOf(`m${uid}@x`, `m${uid - 1}@x`) : headersOf(`m${uid}@x`) });
  }
  return { uidValidity: 7n, uidNext: count + 1, messages };
}

describe("thread lookup without the account-wide index", () => {
  it("reads single rows first and loads a folder once it keeps being asked", async () => {
    const { account, id } = await setup({ INBOX: inbox(200) }, ["INBOX"]);
    const whole = vi.spyOn(store, "getThreadIdsByUid");
    const single = vi.spyOn(store, "getThreadId");
    const allRows = vi.spyOn(store, "iterateThreadIndexRows");

    const few = cachedThreadLookup(store, account.id);
    for (let uid = 1; uid <= 64; uid++) expect(few(id("INBOX", uid))).toBe(threadOfHeaders(inbox(200).messages[uid - 1]!.headers));
    expect(single).toHaveBeenCalledTimes(64);
    expect(whole).not.toHaveBeenCalled();
    single.mockClear();

    const many = cachedThreadLookup(store, account.id);
    for (let uid = 1; uid <= 200; uid++) expect(many(id("INBOX", uid))).toBe(threadOfHeaders(inbox(200).messages[uid - 1]!.headers));
    expect(whole).toHaveBeenCalledTimes(1);
    expect(single).toHaveBeenCalledTimes(64);                     // then no more single reads
    expect(many(id("INBOX", 3))).toBe(many(id("INBOX", 2)));      // a reply sits in the thread it answers
    expect(allRows).not.toHaveBeenCalled();
  });

  it("answers nothing for ids it cannot vouch for", async () => {
    const { account, id, boxes } = await setup({ INBOX: inbox(5) }, ["INBOX"]);
    const lookup = cachedThreadLookup(store, account.id);
    expect(lookup(id("INBOX", 999))).toBeUndefined();                            // not cached
    expect(lookup(id("INBOX", 1, 8))).toBeUndefined();                           // another UIDVALIDITY
    expect(lookup("!!not an id!!")).toBeUndefined();
    expect(lookup(encodeEmailId({ accountIdx: account.id + 1, mailboxIdx: boxes.get("INBOX")!, uidvalidity: 7, uid: 1 }))).toBeUndefined();
    // The same holds once the folder is loaded as a whole.
    for (let i = 0; i < 70; i++) lookup(id("INBOX", 1));
    expect(lookup(id("INBOX", 999))).toBeUndefined();
    expect(lookup(id("INBOX", 1))).toBeDefined();
  });

  it("keeps a loaded folder until its scan row moves", async () => {
    const folders = { INBOX: inbox(100) };
    const { account, id, boxes } = await setup(folders, ["INBOX"]);
    const whole = vi.spyOn(store, "getThreadIdsByUid");
    const loadAll = () => {
      const lookup = cachedThreadLookup(store, account.id);
      for (let uid = 1; uid <= 100; uid++) lookup(id("INBOX", uid));
      return lookup;
    };
    loadAll();
    loadAll();
    expect(whole).toHaveBeenCalledTimes(1);

    // A message arrives: the scan writes its row and moves the folder's stamp.
    store.upsertEmailCacheRows([{ accountId: account.id, mailboxId: boxes.get("INBOX")!, uidvalidity: 7, uid: 101, threadId: "Tnew", internaldate: 1 }]);
    store.putMailboxScan({ account_id: account.id, mailbox_id: boxes.get("INBOX")!, uidvalidity: 7, uidnext: 102, messages: 101, scanned_at: 2 });
    expect(loadAll()(id("INBOX", 101))).toBe("Tnew");
    expect(whole).toHaveBeenCalledTimes(2);

    // Email/get caches a message the scan has not seen yet: the kept folder is
    // not reloaded, and the new row is still found.
    store.upsertEmailCacheRows([{ accountId: account.id, mailboxId: boxes.get("INBOX")!, uidvalidity: 7, uid: 102, threadId: "Tlater", internaldate: 1 }]);
    expect(loadAll()(id("INBOX", 102))).toBe("Tlater");
    expect(whole).toHaveBeenCalledTimes(2);
  });

  it("counts thread members for Thread/changes without building the index", async () => {
    const { account, id, client } = await setup({ INBOX: inbox(9) }, ["INBOX"]);
    const counts = store.countThreadMembers(account.id, [threadOfHeaders(headersOf("m2@x")), threadOfHeaders(headersOf("m1@x")), "Tmissing"]);
    expect(counts.get(threadOfHeaders(headersOf("m2@x")))).toBe(2);                // m2 and its reply m3
    expect(counts.get(threadOfHeaders(headersOf("m1@x")))).toBe(1);
    expect(counts.has("Tmissing")).toBe(false);
    expect(store.countEmailCacheRows(account.id, 424242)).toBe(0);

    const since = store.getState(account.id, "email");
    store.recordChanges(account.id, "email", { created: [id("INBOX", 3), id("INBOX", 4)] });
    store.recordChanges(account.id, "email", { updated: [id("INBOX", 1)], destroyed: [id("INBOX", 999)] });
    const allRows = vi.spyOn(store, "iterateThreadIndexRows");
    const changes = await threadChanges(
      { accountId: String(account.id), sinceState: encodeEmailState({ uidvalidity: 0, modseq: since }) },
      { account, client, store },
    );
    // m3 joined the thread of m2 (two members: updated); m4 is a thread of its own (created);
    // the vanished message is no longer cached and counts as a destroyed thread of one.
    expect(changes.updated.sort()).toEqual([threadOfHeaders(headersOf("m1@x")), threadOfHeaders(headersOf("m2@x"))].sort());
    expect(changes.created).toEqual([threadOfHeaders(headersOf("m4@x"))]);
    expect(changes.destroyed).toEqual([id("INBOX", 999)]);
    expect(allRows).not.toHaveBeenCalled();
  });
});

describe("thread sync of the listed folder only", () => {
  const two = () => ({ INBOX: inbox(30), "[Gmail]/All Mail": { uidValidity: 9n, uidNext: 500, messages: [] as Message[] } });

  it("costs no round trip when nothing arrived", async () => {
    const { account, client, log, boxes, id } = await setup(two(), ["INBOX"]);
    const lookup = await folderThreadLookup({ account, client, store }, client, boxes.get("INBOX")!, "INBOX");
    expect(lookup(id("INBOX", 3))).toBe(lookup(id("INBOX", 2)));
    expect(log).toMatchObject({ lists: 0, fetches: [], searches: 0, selects: ["INBOX"] });
  });

  it("fetches only the headers of new mail", async () => {
    const folders = two();
    const { account, client, log, boxes, id } = await setup(folders, ["INBOX"]);
    folders.INBOX.messages.push({ uid: 31, headers: headersOf("m31@x", "m29@x") }, { uid: 32, headers: headersOf("m32@x") });
    folders.INBOX.uidNext = 33;
    const lookup = await folderThreadLookup({ account, client, store }, client, boxes.get("INBOX")!, "INBOX");
    expect(log).toMatchObject({ lists: 0, fetches: ["31:*"], searches: 0 });
    expect(lookup(id("INBOX", 31))).toBe(lookup(id("INBOX", 29)));
    expect(lookup(id("INBOX", 32))).toBe(threadOfHeaders(headersOf("m32@x")));
    expect(store.getMailboxScan(account.id, boxes.get("INBOX")!)).toMatchObject({ uidnext: 33, messages: 32 });
  });

  it("drops rows of expunged messages", async () => {
    const folders = two();
    const { account, client, log, boxes, id } = await setup(folders, ["INBOX"]);
    folders.INBOX.messages = folders.INBOX.messages.filter((m) => m.uid !== 5);
    const lookup = await folderThreadLookup({ account, client, store }, client, boxes.get("INBOX")!, "INBOX");
    expect(log.searches).toBe(1);
    for (let i = 0; i < 70; i++) lookup(id("INBOX", 1));
    expect(lookup(id("INBOX", 5))).toBeUndefined();
    expect(lookup(id("INBOX", 6))).toBeDefined();
  });

  it("leaves a never-scanned folder and a renumbered folder to the full scan", async () => {
    const folders = two();
    const { account, client, log, boxes, id } = await setup(folders, []);
    // Never scanned: the account scan (LIST, then the folders that moved) does the first walk.
    let lookup = await folderThreadLookup({ account, client, store }, client, boxes.get("INBOX")!, "INBOX");
    expect(log.lists).toBe(1);
    expect(log.fetches).toEqual(["1:*"]);
    expect(lookup(id("INBOX", 3))).toBe(lookup(id("INBOX", 2)));

    // UIDVALIDITY changed: every cached row is void, again a job for the full scan.
    folders.INBOX.uidValidity = 8n;
    store.bumpState(account.id, "email");
    log.lists = 0;
    log.fetches = [];
    lookup = await folderThreadLookup({ account, client, store }, client, boxes.get("INBOX")!, "INBOX");
    expect(log.lists).toBe(1);
    expect(log.fetches).toEqual(["1:*"]);
    expect(lookup(id("INBOX", 3, 8))).toBe(lookup(id("INBOX", 2, 8)));
    expect(lookup(id("INBOX", 3, 7))).toBeUndefined();
  });
});

describe("Email/query collapseThreads on one folder", () => {
  it("collapses from the folder's rows: no account index, no LIST", async () => {
    const folders = { INBOX: inbox(300), "[Gmail]/All Mail": { uidValidity: 9n, uidNext: 500, messages: [] as Message[] } };
    const { account, client, log, boxes, id } = await setup(folders, ["INBOX"]);
    const allRows = vi.spyOn(store, "iterateThreadIndexRows");
    const args = {
      accountId: String(account.id),
      filter: { inMailbox: encodeMailboxId({ accountIdx: account.id, mailboxIdx: boxes.get("INBOX")! }) },
      sort: [{ property: "receivedAt", isAscending: false }],
      collapseThreads: true, calculateTotal: true, limit: 5,
    };
    const ctx = { account: account as AccountRow, client, store };
    const result = await emailQuery(args, ctx as unknown as Parameters<typeof emailQuery>[1]);
    // 300 messages, every third one a reply to the one before: 200 threads.
    expect(result.total).toBe(200);
    // Newest first; uid 300 answers 299, so 299 is folded into it.
    expect(result.ids).toEqual([id("INBOX", 300), id("INBOX", 298), id("INBOX", 297), id("INBOX", 295), id("INBOX", 294)]);
    expect(allRows).not.toHaveBeenCalled();
    expect(log.lists).toBe(0);
    expect(log.fetches).toEqual([]);

    const plain = await emailQuery({ ...args, collapseThreads: false }, ctx as unknown as Parameters<typeof emailQuery>[1]);
    expect(plain.total).toBe(300);
  });
});
