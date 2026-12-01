// The thread index used to SELECT every non-empty folder on each build; on
// Gmail, where every label is a folder, that took tens of seconds. Now one
// LIST-STATUS tells which folders moved, and only those are opened.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { makeLegacyMethods, type LegacyContext } from "../../src/backends/legacy.js";
import { Store } from "../../src/state/store.js";
import { buildThreadIndex, threadGet } from "../../src/jmap/methods/threads.js";
import { listMailboxes } from "../../src/jmap/methods/mailbox.js";
import { dispatch } from "../../src/jmap/router.js";
import { encodeEmailId } from "../../src/mapping/ids.js";

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "threadscan-"));
  store = new Store(dir);
});

afterEach(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

type Status = { messages: number; uidNext: number; uidValidity: bigint };

function fakeServer(folders: Record<string, Status>) {
  const log = { lists: 0, selects: [] as string[] };
  const client = {
    mailbox: null as unknown,
    list: async () => {
      log.lists++;
      await new Promise((r) => setTimeout(r, 5));
      return Object.entries(folders).map(([p, status]) => ({ path: p, name: p, delimiter: "/", subscribed: true, status: { ...status, unseen: 0 } }));
    },
    getMailboxLock: async (p: string) => {
      log.selects.push(p);
      const st = folders[p]!;
      client.mailbox = { path: p, exists: st.messages, uidNext: st.uidNext, uidValidity: st.uidValidity };
      return { release: () => {} };
    },
    fetch: async function* () {},
    search: async () => [],
  };
  return { client: client as unknown as ImapFlow, log };
}

describe("thread index scan", () => {
  it("opens only the folders whose STATUS moved since the last scan", async () => {
    const folders: Record<string, Status> = {
      INBOX: { messages: 3, uidNext: 10, uidValidity: 1n },
      "[Gmail]/All Mail": { messages: 9, uidNext: 50, uidValidity: 1n },
      Work: { messages: 2, uidNext: 7, uidValidity: 1n },
      Empty: { messages: 0, uidNext: 1, uidValidity: 1n },
    };
    const { client, log } = fakeServer(folders);
    const account = store.upsertAccount({ slug: "a", kind: "gmail", host: "h", username: "u", vault: Buffer.from("v") });
    const ctx = { account, client, store };

    await buildThreadIndex(ctx);
    expect(log.selects.sort()).toEqual(["INBOX", "Work", "[Gmail]/All Mail"]);

    log.selects = [];
    store.bumpState(account.id, "email");
    await buildThreadIndex(ctx);
    expect(log.selects).toEqual([]);

    folders.INBOX = { messages: 4, uidNext: 11, uidValidity: 1n };
    folders["[Gmail]/All Mail"] = { messages: 10, uidNext: 51, uidValidity: 1n };
    store.bumpState(account.id, "email");
    await buildThreadIndex(ctx);
    expect(log.selects.sort()).toEqual(["INBOX", "[Gmail]/All Mail"]);
  });

  it("does not reopen a folder whose STATUS count differs from its SELECT count but has not moved", async () => {
    // Gmail, lastingly: STATUS says 12 messages, SELECT says 9 exist.
    const folders: Record<string, Status> = {
      INBOX: { messages: 3, uidNext: 10, uidValidity: 1n },
      "[Gmail]/All Mail": { messages: 12, uidNext: 50, uidValidity: 1n },
    };
    const { client, log } = fakeServer(folders);
    const lock = client.getMailboxLock.bind(client);
    client.getMailboxLock = (async (p: string) => {
      const held = await lock(p);
      if (p === "[Gmail]/All Mail") (client.mailbox as { exists: number }).exists = 9;
      return held;
    }) as typeof client.getMailboxLock;
    const account = store.upsertAccount({ slug: "skew", kind: "gmail", host: "h", username: "u", vault: Buffer.from("v") });
    const ctx = { account, client, store };

    await buildThreadIndex(ctx);
    expect(log.selects.sort()).toEqual(["INBOX", "[Gmail]/All Mail"]);
    for (let i = 0; i < 2; i++) {
      log.selects = [];
      store.bumpState(account.id, "email");
      await buildThreadIndex(ctx);
      expect(log.selects).toEqual([]);
    }
    // Mail arrives: opened again, once.
    folders["[Gmail]/All Mail"] = { messages: 13, uidNext: 51, uidValidity: 1n };
    store.bumpState(account.id, "email");
    await buildThreadIndex(ctx);
    expect(log.selects).toEqual(["[Gmail]/All Mail"]);
    log.selects = [];
    store.bumpState(account.id, "email");
    await buildThreadIndex(ctx);
    expect(log.selects).toEqual([]);
  });

  it("shares one build between requests that arrive together", async () => {
    const { client, log } = fakeServer({ INBOX: { messages: 1, uidNext: 2, uidValidity: 1n } });
    const account = store.upsertAccount({ slug: "b", kind: "generic", host: "h", username: "u", vault: Buffer.from("v") });
    const ctx = { account, client, store };
    await Promise.all([buildThreadIndex(ctx), buildThreadIndex(ctx), buildThreadIndex(ctx)]);
    expect(log.lists).toBe(1);
    expect(log.selects).toEqual(["INBOX"]);
  });

  it("reuses a completed build even when the scan lasted longer than the cache TTL", async () => {
    const { client, log } = fakeServer({ INBOX: { messages: 1, uidNext: 2, uidValidity: 1n } });
    const account = store.upsertAccount({ slug: "slow", kind: "generic", host: "h", username: "u", vault: Buffer.from("v") });
    let now = Date.now() + 10_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const originalList = client.list.bind(client);
    vi.spyOn(client, "list").mockImplementation(async (options) => {
      const folders = await originalList(options);
      now += 6000;
      return folders;
    });
    try {
      const ctx = { account, client, store };
      const [first, waiting] = await Promise.all([buildThreadIndex(ctx), buildThreadIndex(ctx)]);
      expect(waiting).toBe(first);
      expect(log.lists).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("looks up only the threads requested by a message page, in received order", async () => {
    const { client } = fakeServer({
      INBOX: { messages: 1, uidNext: 3, uidValidity: 1n },
      Sent: { messages: 1, uidNext: 4, uidValidity: 1n },
    });
    const account = store.upsertAccount({ slug: "lookup", kind: "gmail", host: "h", username: "u", vault: Buffer.from("v") });
    await listMailboxes(client, account, store, { force: true });
    store.bumpState(account.id, "email");
    const boxes = store.prep("SELECT id, name FROM mailbox WHERE account_id = ?").all(account.id) as { id: number; name: string }[];
    const inbox = boxes.find((box) => box.name === "INBOX")!;
    const sent = boxes.find((box) => box.name === "Sent")!;
    for (const [box, uid] of [[inbox, 2], [sent, 3]] as const) {
      store.putMailboxScan({ account_id: account.id, mailbox_id: box.id, uidvalidity: 1, uidnext: uid + 1, messages: 1, scanned_at: 1 });
    }
    store.upsertEmailCacheRows([
      { accountId: account.id, mailboxId: inbox.id, uidvalidity: 1, uid: 2, threadId: "thread", internaldate: 2000 },
      { accountId: account.id, mailboxId: sent.id, uidvalidity: 1, uid: 3, threadId: "thread", internaldate: 1000 },
    ]);
    const allRows = vi.spyOn(store, "iterateThreadIndexRows");
    const result = await threadGet({ accountId: String(account.id), ids: ["thread", "missing"] }, { account, client, store });
    expect(result.list).toEqual([{ id: "thread", emailIds: [
      encodeEmailId({ accountIdx: account.id, mailboxIdx: sent.id, uidvalidity: 1, uid: 3 }),
      encodeEmailId({ accountIdx: account.id, mailboxIdx: inbox.id, uidvalidity: 1, uid: 2 }),
    ] }]);
    expect(result.notFound).toEqual(["missing"]);
    expect(allRows).not.toHaveBeenCalled();
  });

  it("opens known Gmail conversations without an interactive lease while the bulk scan is pending", async () => {
    const { client, log } = fakeServer({ INBOX: { messages: 1, uidNext: 2, uidValidity: 1n } });
    const account = store.upsertAccount({ slug: "folder-page", kind: "gmail", host: "h", username: "u", vault: Buffer.from("v") });
    const accountId = String(account.id);
    const [inbox] = await listMailboxes(client, account, store, { force: true });
    expect(inbox?.role).toBe("inbox");
    const box = store.prep("SELECT id FROM mailbox WHERE account_id = ?").get(account.id) as { id: number };
    store.putMailboxScan({ account_id: account.id, mailbox_id: box.id, uidvalidity: 1, uidnext: 2, messages: 1, scanned_at: 1 });
    store.upsertEmailCacheRows([
      { accountId: account.id, mailboxId: box.id, uidvalidity: 1, uid: 1, threadId: "thread", internaldate: 1000 },
    ]);
    const emailId = encodeEmailId({ accountIdx: account.id, mailboxIdx: box.id, uidvalidity: 1, uid: 1 });
    let unblock = () => {};
    const barrier = new Promise<void>((resolve) => { unblock = resolve; });
    const acquire = vi.fn(async () => {
      await barrier;
      return { client, release: () => {} };
    });
    const withConnection = vi.fn();
    const ctx = { account, store, pool: { acquire, withConnection } } as unknown as LegacyContext;
    const methods = { ...makeLegacyMethods(ctx), "Email/get": async () => ({ list: [{ threadId: "thread" }] }) };
    const context = { methods, maxCallsInRequest: 10, sessionState: "s" };
    const using = ["urn:ietf:params:jmap:mail"];
    try {
      const result = await dispatch({ using, methodCalls: [
        ["Email/get", { accountId }, "page"],
        ["Thread/get", { accountId, "#ids": { resultOf: "page", name: "Email/get", path: "/list/*/threadId" } }, "counts"],
      ] }, context);
      expect(result.methodResponses[1]).toMatchObject(["Thread/get", { list: [{ id: "thread", emailIds: [emailId] }] }, "counts"]);
      expect(acquire).toHaveBeenCalledWith(account, "bulk");
      const direct = await dispatch({ using, methodCalls: [["Thread/get", { accountId, ids: ["thread"] }, "open"]] }, context);
      expect(direct.methodResponses[0]).toMatchObject(["Thread/get", { list: [{ id: "thread", emailIds: [emailId] }] }, "open"]);
      expect(log.lists).toBe(1);
    } finally {
      const direct = dispatch({ using, methodCalls: [["Thread/get", { accountId, ids: ["missing"] }, "open"]] }, context);
      unblock();
      const { methodResponses } = await direct;
      expect(methodResponses[0]).toMatchObject(["Thread/get", { list: [], notFound: ["missing"] }, "open"]);
    }
    expect(log.lists).toBe(2);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(withConnection).not.toHaveBeenCalled();
  });
});
