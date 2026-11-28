// A connection that already has a folder selected does not see a message that
// arrived since: its first FETCH for the new UID comes back empty and only
// brings the news that the folder grew; the second finds the message (measured
// on Gmail). Email/get answered notFound on that first empty answer, so a
// message opened right after it arrived was "not found" once.

import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ImapFlow } from "imapflow";
import { afterEach, describe, expect, it } from "vitest";
import { emailGet, seeArrivalsBeforeWrite } from "../../src/jmap/methods/email.js";
import { Store, type AccountRow } from "../../src/state/store.js";
import { encodeEmailId } from "../../src/mapping/ids.js";

const BODYSTRUCTURE = '("text" "plain" ("charset" "UTF-8") NIL NIL "7bit" 5 1 NIL NIL NIL NIL)';

// One folder with message UID 7. `seen.arrive()` delivers UID 8; a session that
// has the folder open is told the way Gmail tells it: by an EXISTS during its
// next command, whose own answer does not yet include the new message.
interface Seen { fetches: number[]; noops: number; selects: number; arrive: () => void }
function startServer(seen: Seen): Promise<net.Server> {
  const messages = [7];
  seen.arrive = () => { messages.push(8); };
  const srv = net.createServer((sock) => {
    sock.write("* OK [CAPABILITY IMAP4rev1] ready\r\n");
    let known = 1;                       // messages this session has been told about
    const meta = (seq: number, uid: number) =>
      `* ${seq} FETCH (UID ${uid} FLAGS () RFC822.SIZE 100 INTERNALDATE "05-Oct-2026 19:03:15 +0200"` +
      ` ENVELOPE (NIL "Message ${uid}" NIL NIL NIL NIL NIL NIL NIL "<m${uid}@example.org>") BODYSTRUCTURE ${BODYSTRUCTURE}` +
      ` BODY[HEADER.FIELDS (MESSAGE-ID IN-REPLY-TO REFERENCES)] {2}\r\n\r\n)\r\n`;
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
          seen.selects++;
          known = messages.length;
          sock.write(`* ${known} EXISTS\r\n* OK [UIDVALIDITY 1] x\r\n* OK [UIDNEXT 8] x\r\n${tag} OK [READ-WRITE] x\r\n`);
        } else if (c === "NOOP") {
          seen.noops++;
          if (known < messages.length) { known = messages.length; sock.write(`* ${known} EXISTS\r\n`); }
          sock.write(`${tag} OK\r\n`);
        } else if (c === "UID" && rest[0]?.toUpperCase() === "FETCH") {
          const uids = String(rest[1]).split(",").map(Number);
          seen.fetches.push(...uids);
          let out = "";
          for (const uid of uids) {
            const seq = messages.indexOf(uid) + 1;
            if (seq >= 1 && seq <= known) out += line.includes("BODYSTRUCTURE") ? meta(seq, uid) : `* ${seq} FETCH (UID ${uid} FLAGS ())\r\n`;
          }
          // The news of the arrival comes with this command, not before it.
          if (known < messages.length) { known = messages.length; out += `* ${known} EXISTS\r\n`; }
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

async function setup() {
  const seen: Seen = { fetches: [], noops: 0, selects: 0, arrive: () => {} };
  server = await startServer(seen);
  dir = mkdtempSync(path.join(tmpdir(), "arrived-"));
  store = new Store(dir);
  const account = store.upsertAccount({ slug: "a", kind: "gmail", host: "h", username: "u", vault: Buffer.from("v") });
  const mailboxIdx = Number(
    store.prep(`INSERT INTO mailbox(account_id, name, uidvalidity) VALUES (?, 'INBOX', 1)`).run(account.id).lastInsertRowid,
  );
  client = new ImapFlow({
    host: "127.0.0.1", port: (server.address() as net.AddressInfo).port, secure: false,
    auth: { user: "u", pass: "p" }, logger: false, disableAutoIdle: true,
  });
  await client.connect();
  const ctx = { account: account as AccountRow, client, store } as unknown as Parameters<typeof emailGet>[1];
  const id = (uid: number) => encodeEmailId({ accountIdx: account.id, mailboxIdx, uidvalidity: 1, uid });
  const get = async (uids: number[]) => {
    const out = await emailGet({ accountId: String(account.id), ids: uids.map(id), properties: ["id", "subject"] }, ctx);
    return { subjects: out.list.map((e) => e.subject), notFound: out.notFound.length };
  };
  return { seen, get };
}

describe("Email/get of a message that arrived after the folder was selected", () => {
  it("asks again instead of answering notFound", async () => {
    const { seen, get } = await setup();
    expect(await get([7])).toEqual({ subjects: ["Message 7"], notFound: 0 });      // selects the folder
    seen.arrive();
    seen.fetches.length = 0;
    expect(await get([8])).toEqual({ subjects: ["Message 8"], notFound: 0 });
    // Empty answer, the folder brought up to date, then the message.
    expect(seen.fetches).toEqual([8, 8]);
    expect(seen.noops).toBe(1);
    expect(seen.selects).toBe(1);
  });

  it("asks again only for what was missing", async () => {
    const { seen, get } = await setup();
    await get([7]);
    seen.arrive();
    seen.fetches.length = 0;
    const out = await get([7, 8]);
    expect(out.notFound).toBe(0);
    expect([...out.subjects].sort()).toEqual(["Message 7", "Message 8"]);
    expect(seen.fetches.filter((uid) => uid === 8)).toHaveLength(2);
    expect(seen.noops).toBe(1);
  });

  it("still answers notFound for a message that is not there, after one more try", async () => {
    const { seen, get } = await setup();
    await get([7]);
    seen.fetches.length = 0;
    expect(await get([9])).toEqual({ subjects: [], notFound: 1 });
    expect(seen.fetches).toEqual([9, 9]);
    expect(seen.noops).toBe(1);
  });

  it("does not ask twice on a folder it has just selected: that view is current", async () => {
    const { seen, get } = await setup();
    expect(await get([9])).toEqual({ subjects: [], notFound: 1 });
    expect(seen.fetches).toEqual([9]);
    expect(seen.noops).toBe(0);
  });
});

// The same blindness makes a STORE or MOVE for the new UID a silent no-op that
// the server still answers OK, so a write first brings the connection up to
// date - but only when the message is newer than the folder was at SELECT.
describe("seeArrivalsBeforeWrite", () => {
  const stub = (mailbox: unknown) => {
    const calls = { noops: 0 };
    const client = { mailbox, noop: async () => { calls.noops++; } } as unknown as Parameters<typeof seeArrivalsBeforeWrite>[0];
    return { client, calls };
  };

  it("sends NOOP when a message is newer than the folder was when selected", async () => {
    const { client, calls } = stub({ path: "INBOX", uidNext: 8 });
    await seeArrivalsBeforeWrite(client, [3, 8]);
    expect(calls.noops).toBe(1);
    await seeArrivalsBeforeWrite(client, [12]);
    expect(calls.noops).toBe(2);
  });

  it("sends nothing for messages the connection has seen", async () => {
    const { client, calls } = stub({ path: "INBOX", uidNext: 8 });
    await seeArrivalsBeforeWrite(client, [1, 7]);
    await seeArrivalsBeforeWrite(client, []);
    expect(calls.noops).toBe(0);
  });

  it("sends nothing when the connection does not know the folder's next UID", async () => {
    for (const mailbox of [{ path: "INBOX" }, false, null]) {
      const { client, calls } = stub(mailbox);
      await seeArrivalsBeforeWrite(client, [99]);
      expect(calls.noops).toBe(0);
    }
  });
});
