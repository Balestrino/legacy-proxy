import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { Store } from "../../src/state/store.js";
import { emailSet } from "../../src/jmap/methods/email.js";
import { mailboxChanges } from "../../src/jmap/methods/mailbox.js";
import { encodeEmailId, encodeMailboxId } from "../../src/mapping/ids.js";
import { encodeCounterState } from "../../src/state/states.js";

let dir: string;
let store: Store;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "mailbox-mutations-")); store = new Store(dir); });
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

it("returns changed folders after marking an email read, including across restart", async () => {
  const account = store.upsertAccount({ slug: "test:u", kind: "test", host: "h", username: "u", vault: Buffer.from("v") });
  const mailboxIdx = Number(store.prep(`INSERT INTO mailbox(account_id, name, uidvalidity) VALUES (?, 'INBOX', 1)`).run(account.id).lastInsertRowid);
  const id = encodeEmailId({ accountIdx: account.id, mailboxIdx, uidvalidity: 1, uid: 5 });
  const before = encodeCounterState(store.getState(account.id, "mailbox"));
  const client = {
    getMailboxLock: async () => ({ release() {} }),
    messageFlagsAdd: async () => true,
    status: async () => ({ messages: 1, unseen: 0 }),
  } as unknown as ImapFlow;
  const result = await emailSet({ accountId: String(account.id), update: { [id]: { "keywords/$seen": true } } }, { account, store, client });
  expect(result.notUpdated).toBeNull();
  store.close();
  store = new Store(dir);
  const changes = await mailboxChanges({ accountId: String(account.id), sinceState: before }, { account, store });
  expect(changes.updated).toEqual([encodeMailboxId({ accountIdx: account.id, mailboxIdx })]);
  expect(changes.created).toEqual([]);
  expect(changes.destroyed).toEqual([]);
});

it("includes both source and destination folder counts after a move", async () => {
  const account = store.upsertAccount({ slug: "test:u", kind: "test", host: "h", username: "u", vault: Buffer.from("v") });
  const insert = store.prep(`INSERT INTO mailbox(account_id, name, uidvalidity) VALUES (?, ?, 1)`);
  const src = Number(insert.run(account.id, "INBOX").lastInsertRowid);
  const dest = Number(insert.run(account.id, "Archive").lastInsertRowid);
  const destId = encodeMailboxId({ accountIdx: account.id, mailboxIdx: dest });
  const id = encodeEmailId({ accountIdx: account.id, mailboxIdx: src, uidvalidity: 1, uid: 5 });
  const client = { getMailboxLock: async () => ({ release() {} }), messageMove: async () => ({ uidMap: new Map([[5, 9]]) }), status: async () => ({ messages: 1, unseen: 0 }) } as unknown as ImapFlow;
  const before = encodeCounterState(store.getState(account.id, "mailbox"));
  const result = await emailSet({ accountId: String(account.id), update: { [id]: { mailboxIds: { [destId]: true } } } }, { account, store, client });
  expect(result.notUpdated).toBeNull();
  const changes = await mailboxChanges({ accountId: String(account.id), sinceState: before }, { account, store });
  expect(new Set(changes.updated)).toEqual(new Set([encodeMailboxId({ accountIdx: account.id, mailboxIdx: src }), destId]));
});
