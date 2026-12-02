// Gmail files one message under several labels; over IMAP each label is a
// folder, so the cache has a row per folder and a conversation listed every
// message once per folder (reported 2026-11-29: one message shown three
// times). Thread/get now lists one copy of each message, the one in the folder
// the webmail is working in: Bulwark looks for the clicked message among the
// thread's emails by id and shows it alone when it is not there.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { Store, type AccountRow } from "../../src/state/store.js";
import { noteFolderInUse, threadGet } from "../../src/jmap/methods/threads.js";
import { folderInUseBy } from "../../src/jmap/methods/email.js";
import { decodeEmailId, encodeEmailId, encodeMailboxId } from "../../src/mapping/ids.js";

let dir: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "threadcopies-"));
  store = new Store(dir);
});
afterEach(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const FOLDERS: [string, string | null][] = [
  ["[Gmail]/All Mail", "all"], ["[Gmail]/Important", "important"], ["INBOX", "inbox"], ["[Gmail]/Sent Mail", "sent"],
  ["[Gmail]/Starred", "flagged"], ["Clients", null], ["[Gmail]/Drafts", "drafts"], ["[Gmail]/Trash", "trash"],
];

let slug = 0;
function setup(kind = "gmail") {
  const account = store.upsertAccount({ slug: `a${slug++}`, kind, host: "h", username: "u", vault: Buffer.from("v") }) as AccountRow;
  const idx: Record<string, number> = {};
  for (const [name, role] of FOLDERS) {
    idx[name] = Number(store.prep(`INSERT INTO mailbox(account_id, name, role, uidvalidity) VALUES (?, ?, ?, 1)`).run(account.id, name, role).lastInsertRowid);
  }
  let uid = 100;
  // One message: a row in each of its folders, same arrival time, same Gmail id.
  const message = (gm: string | null, date: number, folders: string[], thread = "T") => {
    store.upsertEmailCacheRows(folders.map((f) => ({
      accountId: account.id, mailboxId: idx[f]!, uidvalidity: 1, uid: uid++, threadId: thread, internaldate: date, gmMsgid: gm,
    })));
  };
  // Other servers are scanned before a thread is read: a LIST in which nothing moved.
  const client = {
    mailbox: null,
    list: async () => FOLDERS.map(([p]) => ({ path: p, name: p, delimiter: "/", subscribed: true, status: { messages: 0, unseen: 0, uidNext: 1, uidValidity: 1n } })),
  } as unknown as ImapFlow;
  const ctx = { account, client, store };
  const folderOf = new Map(Object.entries(idx).map(([name, id]) => [id, name]));
  // The folders of the thread's emails, in the order listed.
  const thread = async (id = "T") => {
    const out = await threadGet({ accountId: String(account.id), ids: [id] }, ctx);
    return (out.list[0]?.emailIds ?? []).map((e) => folderOf.get(decodeEmailId(e).mailboxIdx));
  };
  return { account, idx, message, thread, ctx };
}

describe("Thread/get on Gmail", () => {
  it("lists each message once, oldest first, in the folder a person would look in", async () => {
    const { message, thread } = setup();
    message("g1", 1000, ["[Gmail]/All Mail", "[Gmail]/Important", "INBOX"]);       // received
    message("g2", 2000, ["[Gmail]/All Mail", "[Gmail]/Sent Mail", "[Gmail]/Important"]);  // my answer
    message("g3", 3000, ["[Gmail]/All Mail", "Clients", "[Gmail]/Starred"]);        // archived under a label
    message("g4", 4000, ["[Gmail]/All Mail"]);                                     // archived
    message("g5", 5000, ["[Gmail]/Drafts", "[Gmail]/All Mail"]);                   // a draft
    expect(await thread()).toEqual(["INBOX", "[Gmail]/Sent Mail", "Clients", "[Gmail]/All Mail", "[Gmail]/Drafts"]);
  });

  it("lists the copy in the folder the client is working in", async () => {
    const { account, idx, message, thread } = setup();
    message("g1", 1000, ["[Gmail]/All Mail", "[Gmail]/Important", "INBOX"]);
    message("g2", 2000, ["[Gmail]/All Mail", "[Gmail]/Sent Mail", "[Gmail]/Important"]);
    message("g3", 3000, ["[Gmail]/All Mail", "INBOX"]);
    noteFolderInUse(account.id, idx["[Gmail]/Important"]!);
    // The third message is not in Important: its Inbox copy, as before.
    expect(await thread()).toEqual(["[Gmail]/Important", "[Gmail]/Important", "INBOX"]);
    noteFolderInUse(account.id, idx["[Gmail]/All Mail"]!);
    expect(await thread()).toEqual(["[Gmail]/All Mail", "[Gmail]/All Mail", "[Gmail]/All Mail"]);
    noteFolderInUse(account.id, idx["INBOX"]!);
    expect(await thread()).toEqual(["INBOX", "[Gmail]/Sent Mail", "INBOX"]);
  });

  it("gives the same emails whichever folder's row comes first, and a thread of one message one email", async () => {
    const { account, idx, message, ctx } = setup();
    message("g1", 1000, ["INBOX", "[Gmail]/All Mail", "[Gmail]/Important"], "single");
    const out = await threadGet({ accountId: String(account.id), ids: ["single"] }, ctx);
    expect(out.list).toEqual([{ id: "single", emailIds: [encodeEmailId({ accountIdx: account.id, mailboxIdx: idx["INBOX"]!, uidvalidity: 1, uid: 100 })] }]);
  });

  it("lists every row that has no Gmail id yet, and never merges two rows of one folder", async () => {
    const { account, idx, message, thread } = setup();
    message(null, 1000, ["INBOX", "[Gmail]/All Mail"]);
    message("", 2000, ["INBOX", "[Gmail]/All Mail"]);
    expect(await thread()).toEqual(["INBOX", "[Gmail]/All Mail", "INBOX", "[Gmail]/All Mail"]);
    store.upsertEmailCacheRows([3000, 3001].map((date, i) => ({
      accountId: account.id, mailboxId: idx["Clients"]!, uidvalidity: 1, uid: 900 + i, threadId: "U", internaldate: date, gmMsgid: "same",
    })));
    expect(await thread("U")).toEqual(["Clients", "Clients"]);
  });

  it("keeps messages of different threads apart", async () => {
    const { message, thread } = setup();
    message("g1", 1000, ["INBOX", "[Gmail]/All Mail"], "T");
    message("g2", 1000, ["INBOX", "[Gmail]/All Mail"], "V");
    expect(await thread("T")).toEqual(["INBOX"]);
    expect(await thread("V")).toEqual(["INBOX"]);
  });

  it("lists every row on a server that is not Gmail", async () => {
    const { message, thread } = setup("imap");
    message("g1", 1000, ["INBOX", "[Gmail]/All Mail"]);
    expect(await thread()).toEqual(["INBOX", "[Gmail]/All Mail"]);
  });
});

describe("the folder a client is working in", () => {
  it("is the folder of a message page or of the one message opened with its body", () => {
    const account = { id: 7 } as AccountRow;
    const inbox = encodeMailboxId({ accountIdx: 7, mailboxIdx: 3 });
    const email = encodeEmailId({ accountIdx: 7, mailboxIdx: 5, uidvalidity: 1, uid: 9 });
    expect(folderInUseBy("Email/query", { filter: { inMailbox: inbox }, calculateTotal: true }, account)).toBe(3);
    expect(folderInUseBy("Email/query", { filter: { operator: "AND", conditions: [{ inMailbox: inbox }, { text: "x" }] }, calculateTotal: true }, account)).toBe(3);
    expect(folderInUseBy("Email/get", { ids: [email], fetchHTMLBodyValues: true }, account)).toBe(5);
  });

  it("is not told by a lookup, a count, a list of several emails or another account's ids", () => {
    const account = { id: 7 } as AccountRow;
    const inbox = encodeMailboxId({ accountIdx: 7, mailboxIdx: 3 });
    const email = encodeEmailId({ accountIdx: 7, mailboxIdx: 5, uidvalidity: 1, uid: 9 });
    expect(folderInUseBy("Email/query", { filter: { inMailbox: inbox } }, account)).toBeNull();            // recipient lookup in Sent
    expect(folderInUseBy("Email/query", { filter: { hasKeyword: "$draft" }, calculateTotal: true }, account)).toBeNull();
    expect(folderInUseBy("Email/get", { ids: [email] }, account)).toBeNull();                              // list properties
    expect(folderInUseBy("Email/get", { ids: [email, email], fetchAllBodyValues: true }, account)).toBeNull();
    expect(folderInUseBy("Email/get", { ids: ["not-an-id"], fetchAllBodyValues: true }, account)).toBeNull();
    expect(folderInUseBy("Email/get", { ids: [email], fetchAllBodyValues: true }, { id: 8 } as AccountRow)).toBeNull();
    expect(folderInUseBy("Email/query", { filter: { inMailbox: inbox }, calculateTotal: true }, { id: 8 } as AccountRow)).toBeNull();
  });
});
