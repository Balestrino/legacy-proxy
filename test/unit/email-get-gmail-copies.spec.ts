// Gmail files one message under several labels, and over IMAP every label is
// a folder: a conversation's Email/get names the same message once per folder
// (Inbox, All Mail, Important). Reading each copy cost a SELECT and a FETCH
// per folder, six round trips of 0.15 to 1.5 s for one message (measured on
// the pilot account, 2026-12-01). The copies share X-GM-MSGID, content and
// flags, so one is read and the others are built from it.

import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ImapFlow } from "imapflow";
import { afterEach, describe, expect, it } from "vitest";
import { emailGet } from "../../src/jmap/methods/email.js";
import { Store, type AccountRow } from "../../src/state/store.js";
import { encodeEmailId, encodeMailboxId } from "../../src/mapping/ids.js";

const BODYSTRUCTURE = '("text" "plain" ("charset" "UTF-8") NIL NIL "7bit" 5 1 NIL NIL NIL NIL)';
const FOLDERS = ["INBOX", "[Gmail]/All Mail", "[Gmail]/Important"] as const;

// Message "A" is UID 7 in the Inbox, 70 in All Mail and 700 in Important;
// message "B" is 71 in All Mail only. Flags belong to the message.
interface Message { subject: string; gm: string; flags: string; uids: Record<string, number> }
interface Seen { selects: string[]; fetches: string[]; messages: Message[]; gmExt: boolean }
function startServer(seen: Seen): Promise<net.Server> {
  const srv = net.createServer((sock) => {
    const caps = `IMAP4rev1${seen.gmExt ? " X-GM-EXT-1" : ""}`;
    sock.write(`* OK [CAPABILITY ${caps}] ready\r\n`);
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
        if (c === "CAPABILITY") sock.write(`* CAPABILITY ${caps}\r\n${tag} OK\r\n`);
        else if (c === "SELECT" || c === "EXAMINE") {
          folder = rest.join(" ").replace(/^"|"$/g, "");
          seen.selects.push(folder);
          const here = seen.messages.filter((m) => folder in m.uids);
          sock.write(`* ${here.length} EXISTS\r\n* OK [UIDVALIDITY 1] x\r\n* OK [UIDNEXT 1000] x\r\n${tag} OK [READ-WRITE] x\r\n`);
        } else if (c === "UID" && rest[0]?.toUpperCase() === "FETCH") {
          const here = seen.messages.filter((m) => folder in m.uids).sort((a, b) => a.uids[folder]! - b.uids[folder]!);
          let out = "";
          const asked = String(rest[1]).split(",").flatMap((part) => {
            const [lo, hi = lo] = part.split(":").map(Number);
            return here.map((m) => m.uids[folder]!).filter((uid) => uid >= lo! && uid <= hi!);
          });
          for (const uid of asked) {
            const seq = here.findIndex((m) => m.uids[folder] === uid) + 1;
            const m = here[seq - 1]!;
            seen.fetches.push(`${folder}:${uid}:${line.includes("BODYSTRUCTURE") ? "meta" : "flags"}`);
            out += line.includes("BODYSTRUCTURE")
              ? `* ${seq} FETCH (UID ${uid} FLAGS (${m.flags}) RFC822.SIZE 100 INTERNALDATE "05-Oct-2026 19:03:15 +0200"` +
                (line.includes("X-GM-MSGID") ? ` X-GM-MSGID ${m.gm}` : "") +
                ` ENVELOPE (NIL "${m.subject}" NIL NIL NIL NIL NIL NIL NIL "<${m.gm}@example.org>") BODYSTRUCTURE ${BODYSTRUCTURE}` +
                ` BODY[HEADER.FIELDS (MESSAGE-ID IN-REPLY-TO REFERENCES)] {2}\r\n\r\n)\r\n`
              : `* ${seq} FETCH (UID ${uid} FLAGS (${m.flags}))\r\n`;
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

const PROPS = ["id", "mailboxIds", "keywords", "subject", "threadId", "blobId", "size", "receivedAt"];

async function setup(opts: { kind?: string; gmExt?: boolean; known?: boolean } = {}) {
  const seen: Seen = {
    selects: [], fetches: [], gmExt: opts.gmExt === true,
    messages: [
      { subject: "Message A", gm: "1001", flags: "\\Seen", uids: { "INBOX": 7, "[Gmail]/All Mail": 70, "[Gmail]/Important": 700 } },
      { subject: "Message B", gm: "1002", flags: "", uids: { "[Gmail]/All Mail": 71 } },
    ],
  };
  server = await startServer(seen);
  dir = mkdtempSync(path.join(tmpdir(), "copies-"));
  store = new Store(dir);
  const account = store.upsertAccount({ slug: "a", kind: opts.kind ?? "gmail", host: "h", username: "u", vault: Buffer.from("v") }) as AccountRow;
  const idx: Record<string, number> = {};
  for (const name of FOLDERS) {
    idx[name] = Number(store.prep(`INSERT INTO mailbox(account_id, name, uidvalidity) VALUES (?, ?, 1)`).run(account.id, name).lastInsertRowid);
  }
  // What the thread scan leaves for every message: a minimal row, with Gmail's id.
  if (opts.known !== false) {
    store.upsertEmailCacheRows(seen.messages.flatMap((m) => Object.entries(m.uids).map(([folder, uid]) => ({
      accountId: account.id, mailboxId: idx[folder]!, uidvalidity: 1, uid, threadId: `t${m.gm}`, internaldate: 1, gmMsgid: m.gm,
    }))));
  }
  client = new ImapFlow({
    host: "127.0.0.1", port: (server.address() as net.AddressInfo).port, secure: false,
    auth: { user: "u", pass: "p" }, logger: false, disableAutoIdle: true,
  });
  await client.connect();
  const ctx = { account, client, store } as unknown as Parameters<typeof emailGet>[1];
  const id = (folder: string, uid: number) => encodeEmailId({ accountIdx: account.id, mailboxIdx: idx[folder]!, uidvalidity: 1, uid });
  const mailboxId = (folder: string) => encodeMailboxId({ accountIdx: account.id, mailboxIdx: idx[folder]! });
  const get = (ids: string[], extra: Record<string, unknown> = {}) =>
    emailGet({ accountId: String(account.id), ids, properties: PROPS, ...extra }, ctx);
  const copies = [id("INBOX", 7), id("[Gmail]/All Mail", 70), id("[Gmail]/Important", 700)];
  return { seen, get, id, mailboxId, copies, account, idx };
}

describe("Email/get of one Gmail message filed under several labels", () => {
  it("reads one copy and answers for all of them", async () => {
    const { seen, get, copies, mailboxId } = await setup();
    const out = await get(copies);
    expect(out.notFound).toEqual([]);
    expect(out.list.map((e) => e.id)).toEqual(copies);
    expect(out.list.map((e) => e.subject)).toEqual(["Message A", "Message A", "Message A"]);
    expect(out.list.map((e) => e.keywords)).toEqual([{ $seen: true }, { $seen: true }, { $seen: true }]);
    // Each copy is in its own folder, with its own blob id.
    expect(out.list.map((e) => Object.keys(e.mailboxIds as object))).toEqual(FOLDERS.map((f) => [mailboxId(f)]));
    expect(new Set(out.list.map((e) => e.blobId)).size).toBe(3);
    expect(new Set(out.list.map((e) => e.threadId)).size).toBe(1);
    expect(new Set(out.list.map((e) => e.size))).toEqual(new Set([100]));
    // One folder opened, one message read.
    expect(seen.selects).toEqual(["INBOX"]);
    expect(seen.fetches).toEqual(["INBOX:7:meta"]);
  });

  it("reads the copy in the folder the connection already has open", async () => {
    const { seen, get, id, copies } = await setup();
    await get([id("[Gmail]/All Mail", 71)]);            // leaves the connection on All Mail
    seen.selects.length = 0;
    seen.fetches.length = 0;
    const out = await get(copies);
    expect(out.list.map((e) => e.id)).toEqual(copies);   // answered in the order asked
    expect(out.list.map((e) => e.keywords)).toEqual([{ $seen: true }, { $seen: true }, { $seen: true }]);
    expect(seen.selects).toEqual([]);
    expect(seen.fetches).toEqual(["[Gmail]/All Mail:70:meta"]);
  });

  it("asks only for the flags the second time, still of one copy", async () => {
    const { seen, get, copies } = await setup();
    await get(copies);
    seen.selects.length = 0;
    seen.fetches.length = 0;
    seen.messages[0]!.flags = "\\Seen \\Flagged";         // starred meanwhile, in any folder
    const out = await get(copies);
    expect(out.list.map((e) => e.keywords)).toEqual(Array(3).fill({ $seen: true, $flagged: true }));
    expect(seen.selects).toEqual([]);
    expect(seen.fetches).toEqual(["INBOX:7:flags"]);
  });

  it("answers each copy from its own row afterwards, bodies apart", async () => {
    const { seen, get, id } = await setup();
    await get([id("INBOX", 7), id("[Gmail]/Important", 700)]);
    seen.selects.length = 0;
    seen.fetches.length = 0;
    // The Important copy alone: its row was filled from the Inbox copy, so only flags are asked.
    const out = await get([id("[Gmail]/Important", 700)]);
    expect(out.list.map((e) => e.subject)).toEqual(["Message A"]);
    expect(seen.fetches).toEqual(["[Gmail]/Important:700:flags"]);
  });

  it("reads the other copy when the first one has left its folder", async () => {
    const { seen, get, id } = await setup();
    delete seen.messages[0]!.uids["INBOX"];                // archived by another client
    const out = await get([id("INBOX", 7), id("[Gmail]/All Mail", 70)]);
    expect(out.notFound).toEqual([id("INBOX", 7)]);
    expect(out.list.map((e) => e.id)).toEqual([id("[Gmail]/All Mail", 70)]);
    expect(out.list.map((e) => e.subject)).toEqual(["Message A"]);
    expect(seen.selects).toEqual(["INBOX", "[Gmail]/All Mail"]);
  });

  it("keeps different messages apart, also in one request", async () => {
    const { seen, get, id, copies } = await setup();
    const out = await get([...copies, id("[Gmail]/All Mail", 71)]);
    expect(out.list.map((e) => e.subject)).toEqual(["Message A", "Message A", "Message B", "Message A"]);
    expect(out.list.map((e) => e.keywords)).toEqual([{ $seen: true }, { $seen: true }, {}, { $seen: true }]);
    expect(seen.fetches).toEqual(["INBOX:7:meta", "[Gmail]/All Mail:71:meta"]);
  });

  it("never treats two rows of one folder as copies", async () => {
    const { seen, get, id, account, idx } = await setup();
    // An import left the same Gmail id on two rows of All Mail (cannot happen on Gmail; the rule is ours).
    store!.db.prepare(`UPDATE email_cache SET gm_msgid = '1001' WHERE account_id = ? AND mailbox_id = ?`).run(account.id, idx["[Gmail]/All Mail"]);
    const out = await get([id("[Gmail]/All Mail", 70), id("[Gmail]/All Mail", 71)]);
    expect(out.list.map((e) => e.subject)).toEqual(["Message A", "Message B"]);
    expect(seen.fetches).toEqual(["[Gmail]/All Mail:70:meta", "[Gmail]/All Mail:71:meta"]);
  });

  it("reads every copy when body values are asked", async () => {
    const { seen, get, copies } = await setup();
    const out = await get(copies, { fetchTextBodyValues: true });
    expect(out.list).toHaveLength(3);
    expect(seen.selects).toEqual([...FOLDERS]);
  });

  it("reads every copy while the cache does not know Gmail's id of the rows", async () => {
    const { seen, get, copies } = await setup({ known: false });
    const out = await get(copies);
    expect(out.list.map((e) => e.subject)).toEqual(["Message A", "Message A", "Message A"]);
    expect(seen.selects).toEqual([...FOLDERS]);
  });

  it("reads every copy on a server that is not Gmail, whatever the rows say", async () => {
    const { seen, get, copies } = await setup({ kind: "imap" });
    const out = await get(copies);
    expect(out.list).toHaveLength(3);
    expect(seen.selects).toEqual([...FOLDERS]);
  });

  it("answers a request for no ids without touching a connection", async () => {
    const { seen, account } = await setup();
    // A webmail polls this way for the state; the handler passes no connection at all.
    const out = await emailGet({ accountId: String(account.id), ids: [], properties: ["id"] }, { account, client: undefined as never, store: store! });
    expect(out).toMatchObject({ accountId: String(account.id), list: [], notFound: [] });
    expect(typeof out.state).toBe("string");
    expect(seen.selects).toEqual([]);
  });

  it("learns Gmail's id from the FETCH that reads a message", async () => {
    const { get, copies, account, idx } = await setup({ known: false, gmExt: true });
    await get(copies);
    const rows = store!.db.prepare(`SELECT mailbox_id, uid, gm_msgid FROM email_cache WHERE account_id = ? ORDER BY uid`).all(account.id);
    expect(rows).toEqual([
      { mailbox_id: idx["INBOX"], uid: 7, gm_msgid: "1001" },
      { mailbox_id: idx["[Gmail]/All Mail"], uid: 70, gm_msgid: "1001" },
      { mailbox_id: idx["[Gmail]/Important"], uid: 700, gm_msgid: "1001" },
    ]);
  });
});
