// The cache rows from before the Gmail message id was kept get it in the
// background: a chunk of UIDs per folder on the bulk connection, the Inbox
// first, newest first. Without the id two rows cannot be told to be one
// message under two labels (see email-get-gmail-copies.spec.ts).

import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ImapFlow } from "imapflow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fillGmailMessageIds, resetGmailIdFillForTests } from "../../src/imap/gmailIds.js";
import { Store, type AccountRow } from "../../src/state/store.js";
import type { ImapPool } from "../../src/imap/pool.js";

// Two folders. Each message's Gmail id is 9000 + its UID in All Mail; UID 4 of
// the Inbox is gone from the server.
interface Seen { commands: string[] }
function startServer(seen: Seen): Promise<net.Server> {
  const live: Record<string, number[]> = { "INBOX": [1, 2, 3, 5], "[Gmail]/All Mail": [11, 12] };
  const srv = net.createServer((sock) => {
    sock.write("* OK [CAPABILITY IMAP4rev1 X-GM-EXT-1] ready\r\n");
    let folder = "";
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const [tag, cmd = "", ...rest] = line.split(" ");
        const c = cmd.toUpperCase();
        if (c === "CAPABILITY") sock.write(`* CAPABILITY IMAP4rev1 X-GM-EXT-1\r\n${tag} OK\r\n`);
        else if (c === "SELECT" || c === "EXAMINE") {
          folder = rest.join(" ").replace(/^"|"$/g, "");
          seen.commands.push(`SELECT ${folder}`);
          sock.write(`* ${live[folder]?.length ?? 0} EXISTS\r\n* OK [UIDVALIDITY 1] x\r\n* OK [UIDNEXT 100] x\r\n${tag} OK [READ-WRITE] x\r\n`);
        } else if (c === "UID" && rest[0]?.toUpperCase() === "FETCH") {
          seen.commands.push(`FETCH ${rest[1]} ${rest.slice(2).join(" ")}`);
          const uids = live[folder] ?? [];
          let out = "";
          for (const part of String(rest[1]).split(",")) {
            const [lo, hi = lo] = part.split(":").map(Number);
            for (const uid of uids) if (uid >= lo! && uid <= hi!) out += `* ${uids.indexOf(uid) + 1} FETCH (UID ${uid} X-GM-MSGID ${9000 + uid})\r\n`;
          }
          sock.write(`${out}${tag} OK\r\n`);
        } else if (c === "LOGOUT") {
          sock.write(`* BYE\r\n${tag} OK\r\n`);
          sock.end();
        } else sock.write(`${tag} OK\r\n`);
      }
    });
  });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve(srv)));
}

let server: net.Server | null = null;
let dir: string | null = null;
let store: Store | null = null;
let client: ImapFlow | null = null;
beforeEach(() => resetGmailIdFillForTests());
afterEach(async () => {
  await client?.logout().catch(() => {});
  client = null;
  store?.db.close();
  store = null;
  server?.close();
  server = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

async function setup(kind: string) {
  const seen: Seen = { commands: [] };
  server = await startServer(seen);
  dir = mkdtempSync(path.join(tmpdir(), "gmids-"));
  store = new Store(dir);
  const account = store.upsertAccount({ slug: "a", kind, host: "h", username: "u", vault: Buffer.from("v") }) as AccountRow;
  const folder = (name: string, role: string | null, total: number) =>
    Number(store!.prep(`INSERT INTO mailbox(account_id, name, role, total, uidvalidity) VALUES (?, ?, ?, ?, 1)`).run(account.id, name, role, total).lastInsertRowid);
  const all = folder("[Gmail]/All Mail", null, 2);
  const inbox = folder("INBOX", "inbox", 5);
  store.upsertEmailCacheRows([
    ...[1, 2, 3, 4, 5].map((uid) => ({ accountId: account.id, mailboxId: inbox, uidvalidity: 1, uid, threadId: "t", internaldate: 1 })),
    { accountId: account.id, mailboxId: all, uidvalidity: 1, uid: 11, threadId: "t", internaldate: 1 },
    // Already known (the FETCH that created the row brought it): not asked again.
    { accountId: account.id, mailboxId: all, uidvalidity: 1, uid: 12, threadId: "t", internaldate: 1, gmMsgid: "kept" },
  ]);
  client = new ImapFlow({
    host: "127.0.0.1", port: (server.address() as net.AddressInfo).port, secure: false,
    auth: { user: "u", pass: "p" }, logger: false, disableAutoIdle: true,
  });
  await client.connect();
  const roles: string[] = [];
  const pool = {
    withConnection: vi.fn(async (_a: unknown, role: string, fn: (c: ImapFlow) => Promise<unknown>) => { roles.push(role); return fn(client!); }),
  } as unknown as ImapPool;
  const ids = () => store!.db.prepare(`SELECT mailbox_id AS m, uid, gm_msgid AS gm FROM email_cache ORDER BY mailbox_id, uid`).all() as { m: number; uid: number; gm: string | null }[];
  return { seen, account, pool, roles, ids, inbox, all };
}

describe("filling in Gmail message ids", () => {
  it("asks for the rows without one, the Inbox first, on the bulk connection", async () => {
    const { seen, account, pool, roles, ids, inbox, all } = await setup("gmail");
    fillGmailMessageIds({ account, store: store!, pool });
    fillGmailMessageIds({ account, store: store!, pool });   // a second caller meanwhile starts nothing
    await vi.waitFor(() => expect(ids().every((r) => r.gm !== null)).toBe(true), { timeout: 8000, interval: 50 });
    expect(ids()).toEqual([
      { m: all, uid: 11, gm: "9011" },
      { m: all, uid: 12, gm: "kept" },
      { m: inbox, uid: 1, gm: "9001" },
      { m: inbox, uid: 2, gm: "9002" },
      { m: inbox, uid: 3, gm: "9003" },
      { m: inbox, uid: 4, gm: "" },        // the server had no such message: not asked again
      { m: inbox, uid: 5, gm: "9005" },
    ]);
    expect(seen.commands).toEqual([
      "SELECT INBOX", "FETCH 1:5 (UID X-GM-MSGID)",
      "SELECT [Gmail]/All Mail", "FETCH 11 (UID X-GM-MSGID)",
    ]);
    expect(roles).toEqual(["bulk", "bulk"]);
  });

  it("does nothing for an account that is not Gmail", async () => {
    const { seen, account, pool, ids } = await setup("imap");
    fillGmailMessageIds({ account, store: store!, pool });
    await new Promise((r) => setTimeout(r, 100));
    expect(seen.commands).toEqual([]);
    expect(ids().filter((r) => r.gm === null)).toHaveLength(6);
  });
});

describe("the Gmail message id column", () => {
  it("is added to a database from before it, rows kept", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "gmcol-"));
    store = new Store(dir);
    const account = store.upsertAccount({ slug: "a", kind: "gmail", host: "h", username: "u", vault: Buffer.from("v") }) as AccountRow;
    const mailbox = Number(store.prep(`INSERT INTO mailbox(account_id, name, uidvalidity) VALUES (?, 'INBOX', 1)`).run(account.id).lastInsertRowid);
    store.upsertEmailCacheRows([{ accountId: account.id, mailboxId: mailbox, uidvalidity: 1, uid: 3, threadId: "t", internaldate: 5 }]);
    // Back to the table as the previous version made it.
    store.db.exec(`DROP INDEX email_cache_no_gm_msgid_idx; ALTER TABLE email_cache DROP COLUMN gm_msgid`);
    store.db.close();
    store = new Store(dir);
    const columns = (store.db.prepare(`PRAGMA table_info(email_cache)`).all() as { name: string }[]).map((c) => c.name);
    expect(columns).toContain("gm_msgid");
    expect(store.uidsWithoutGmailId(account.id, mailbox, 10)).toEqual([3]);
    store.setGmailMessageIds(account.id, mailbox, [{ uid: 3, gmMsgid: "77" }]);
    expect(store.uidsWithoutGmailId(account.id, mailbox, 10)).toEqual([]);
    expect(store.getEmailCacheRows(account.id, mailbox, 1, [3]).get(3)).toMatchObject({ thread_id: "t", internaldate: 5, gm_msgid: "77" });
    // A later upsert without the id keeps it.
    store.upsertEmailCacheRows([{ accountId: account.id, mailboxId: mailbox, uidvalidity: 1, uid: 3, internaldate: 6 }]);
    expect(store.getEmailCacheRows(account.id, mailbox, 1, [3]).get(3)?.gm_msgid).toBe("77");
  });
});
