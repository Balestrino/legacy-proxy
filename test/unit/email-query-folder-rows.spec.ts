// A folder page asks for every message of the folder, newest first. The proxy
// answered with UID SEARCH ALL: about a second on Gmail for an Inbox of 52,000
// messages, again at every page after new mail (measured 2026-12-01). The
// thread scan already keeps a row per message, so the list comes from there,
// with one small FETCH for what arrived since; the search stays for the cases
// in which the rows cannot be known to be the folder.

import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ImapFlow } from "imapflow";
import { afterEach, describe, expect, it } from "vitest";
import { emailQuery } from "../../src/jmap/methods/email.js";
import { Store, type AccountRow } from "../../src/state/store.js";
import { decodeEmailId, encodeMailboxId } from "../../src/mapping/ids.js";

const BODYSTRUCTURE = '("text" "plain" ("charset" "UTF-8") NIL NIL "7bit" 5 1 NIL NIL NIL NIL)';

// One folder. A session is told of arrivals and expunges the way Gmail tells
// it: with its next command, as a count.
interface Seen { commands: string[]; uids: number[]; uidNext: number }
function startServer(seen: Seen): Promise<net.Server> {
  const srv = net.createServer((sock) => {
    sock.write("* OK [CAPABILITY IMAP4rev1] ready\r\n");
    let known = 0;
    let view: number[] = [];
    const catchUp = () => {
      if (known === seen.uids.length && view.join() === seen.uids.join()) return "";
      view = [...seen.uids];
      known = view.length;
      return `* ${known} EXISTS\r\n`;
    };
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const [tag, cmd = "", ...rest] = line.split(" ");
        const c = cmd.toUpperCase();
        if (c === "CAPABILITY") sock.write(`* CAPABILITY IMAP4rev1\r\n${tag} OK\r\n`);
        else if (c === "SELECT" || c === "EXAMINE") {
          seen.commands.push("SELECT");
          view = [...seen.uids];
          known = view.length;
          sock.write(`* ${known} EXISTS\r\n* OK [UIDVALIDITY 1] x\r\n* OK [UIDNEXT ${seen.uidNext}] x\r\n${tag} OK [READ-WRITE] x\r\n`);
        } else if (c === "NOOP") {
          seen.commands.push("NOOP");
          sock.write(`${catchUp()}${tag} OK\r\n`);
        } else if (c === "UID" && rest[0]?.toUpperCase() === "SEARCH") {
          seen.commands.push("SEARCH");
          sock.write(`* SEARCH ${view.join(" ")}\r\n${tag} OK\r\n`);
        } else if (c === "UID" && rest[0]?.toUpperCase() === "FETCH") {
          seen.commands.push(`FETCH ${rest[1]}`);
          const [lo, hi = lo] = String(rest[1]).split(":");
          const from = Number(lo);
          const to = hi === "*" ? Infinity : Number(hi);
          const last = view[view.length - 1];
          let out = "";
          // n:* answers with the last message even when n is beyond it.
          for (const uid of view) {
            if ((uid >= from && uid <= to) || (hi === "*" && uid === last)) {
              out += `* ${view.indexOf(uid) + 1} FETCH (UID ${uid} INTERNALDATE "05-Oct-2026 19:03:15 +0200"` +
                ` ENVELOPE (NIL "Message ${uid}" NIL NIL NIL NIL NIL NIL NIL "<m${uid}@example.org>") BODYSTRUCTURE ${BODYSTRUCTURE}` +
                ` BODY[HEADER.FIELDS (MESSAGE-ID IN-REPLY-TO REFERENCES)] {2}\r\n\r\n)\r\n`;
            }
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

// The search cache outlives a test (same account and folder numbers in each
// new database): every test starts from an Email state no other test reaches.
let run = 0;

async function setup(opts: { scanned?: boolean } = {}) {
  const seen: Seen = { commands: [], uids: [3, 5, 8], uidNext: 9 };
  server = await startServer(seen);
  dir = mkdtempSync(path.join(tmpdir(), "folderrows-"));
  store = new Store(dir);
  const account = store.upsertAccount({ slug: "a", kind: "gmail", host: "h", username: "u", vault: Buffer.from("v") }) as AccountRow;
  const mailboxIdx = Number(store.prep(`INSERT INTO mailbox(account_id, name, uidvalidity) VALUES (?, 'INBOX', 1)`).run(account.id).lastInsertRowid);
  if (opts.scanned !== false) {
    // What the thread scan leaves: a row per message and what the folder said then.
    store.upsertEmailCacheRows(seen.uids.map((uid) => ({ accountId: account.id, mailboxId: mailboxIdx, uidvalidity: 1, uid, threadId: `t${uid}`, internaldate: uid })));
    store.putMailboxScan({ account_id: account.id, mailbox_id: mailboxIdx, uidvalidity: 1, uidnext: 9, messages: 3, scanned_at: 1 });
  }
  client = new ImapFlow({
    host: "127.0.0.1", port: (server.address() as net.AddressInfo).port, secure: false,
    auth: { user: "u", pass: "p" }, logger: false, disableAutoIdle: true,
  });
  await client.connect();
  run++;
  for (let i = 0; i < run * 20; i++) store.bumpState(account.id, "email");
  const ctx = { account, client, store } as unknown as Parameters<typeof emailQuery>[1];
  const inMailbox = encodeMailboxId({ accountIdx: account.id, mailboxIdx });
  const list = async (filter: Record<string, unknown> = { inMailbox }) => {
    // A new page: what the search cache holds no longer counts.
    store!.bumpState(account.id, "email");
    seen.commands.length = 0;
    const out = await emailQuery({
      accountId: String(account.id), filter, sort: [{ property: "receivedAt", isAscending: false }], calculateTotal: true,
    } as never, ctx);
    return { uids: out.ids.map((id) => decodeEmailId(id).uid), total: out.total, commands: [...seen.commands] };
  };
  const arrive = (uid: number) => { seen.uids.push(uid); seen.uidNext = uid + 1; };
  const expunge = (uid: number) => { seen.uids.splice(seen.uids.indexOf(uid), 1); };
  const rows = () => (store!.db.prepare(`SELECT uid FROM email_cache ORDER BY uid`).all() as { uid: number }[]).map((r) => r.uid);
  return { seen, list, arrive, expunge, rows, inMailbox };
}

describe("Email/query for a whole folder", () => {
  it("lists it from the scan's rows without a search, and without a FETCH when nothing arrived", async () => {
    const { list } = await setup();
    expect(await list()).toEqual({ uids: [8, 5, 3], total: 3, commands: ["SELECT"] });
    // The folder is open now: only the NOOP that brings the connection up to date, and the look for arrivals.
    expect(await list()).toEqual({ uids: [8, 5, 3], total: 3, commands: ["NOOP", "FETCH 9:*"] });
  });

  it("reads only what arrived since, on a connection that had the folder open", async () => {
    const { list, arrive, rows } = await setup();
    await list();
    arrive(9);
    arrive(12);
    expect(await list()).toEqual({ uids: [12, 9, 8, 5, 3], total: 5, commands: ["NOOP", "FETCH 9:*"] });
    expect(rows()).toEqual([3, 5, 8, 9, 12]);
    // The next look starts after them.
    arrive(13);
    expect(await list()).toEqual({ uids: [13, 12, 9, 8, 5, 3], total: 6, commands: ["NOOP", "FETCH 13:*"] });
  });

  it("reads only what arrived since, on a connection that selects the folder", async () => {
    const { list, arrive } = await setup();
    arrive(10);
    expect(await list()).toEqual({ uids: [10, 8, 5, 3], total: 4, commands: ["SELECT", "FETCH 9:*"] });
  });

  it("searches when a message is gone, and lists the folder as it is", async () => {
    const { list, expunge } = await setup();
    await list();
    expunge(5);
    expect(await list()).toEqual({ uids: [8, 3], total: 2, commands: ["NOOP", "FETCH 9:*", "SEARCH"] });
  });

  it("is not fooled by one message gone and one arrived", async () => {
    const { list, arrive, expunge } = await setup();
    await list();
    expunge(3);
    arrive(9);
    // As many messages as before: only the look for arrivals tells.
    expect(await list()).toEqual({ uids: [9, 8, 5], total: 3, commands: ["NOOP", "FETCH 9:*", "SEARCH"] });
  });

  it("searches a folder that was never scanned", async () => {
    const { list } = await setup({ scanned: false });
    expect(await list()).toEqual({ uids: [8, 5, 3], total: 3, commands: ["SELECT", "SEARCH"] });
  });

  it("searches when the scan's rows are not the folder", async () => {
    const { list } = await setup();
    store!.db.prepare(`DELETE FROM email_cache WHERE uid = 5`).run();
    expect(await list()).toEqual({ uids: [8, 5, 3], total: 3, commands: ["SELECT", "SEARCH"] });
  });

  it("leaves a filter that is more than the folder to the server", async () => {
    const { list, inMailbox } = await setup();
    const out = await list({ operator: "AND", conditions: [{ inMailbox }, { notKeyword: "$seen" }] });
    expect(out.commands).toEqual(["SELECT", "SEARCH"]);
  });
});
