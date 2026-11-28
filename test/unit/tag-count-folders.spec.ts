// Bulwark counts every tag over the whole account at each page load: one SELECT
// and one SEARCH per folder and per counter, 10 to 50 seconds per tag on a large
// Gmail account. The hits of each folder are kept between requests and a folder
// is searched again only when LIST-STATUS shows that it changed.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { Store, type AccountRow } from "../../src/state/store.js";
import {
  emailQuery, FOLDER_COUNT_MAX_AGE_MS, FOLDER_COUNT_RECENT_MS, invalidateFolderCounts, updatedLabelKeywords,
} from "../../src/jmap/methods/email.js";
import { listMailboxes } from "../../src/jmap/methods/mailbox.js";

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "tagcount-"));
  store = new Store(dir);
});

afterEach(() => {
  vi.restoreAllMocks();
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

type Message = { uid: number; flags: string[] };
type Folder = { uidValidity: bigint; messages: Message[]; modseq?: bigint };

function fakeServer(folders: Record<string, Folder>, condstore: boolean) {
  const log = {
    selects: [] as string[], statusItems: [] as string[], noops: 0,
    // Every UID SEARCH that reaches the server, as "folder keyword[ unseen]".
    searches: [] as string[],
    // Called with the same text before the search answers; may throw.
    onSearch: undefined as ((search: string) => void) | undefined,
  };
  // Like imapflow, one folder at a time: the next lock waits for the release.
  let held: Promise<void> = Promise.resolve();
  const client = {
    mailbox: null as unknown,
    capabilities: new Map(condstore ? [["CONDSTORE", true]] : []),
    list: async (opts: { statusQuery: Record<string, boolean> }) => {
      log.statusItems = Object.keys(opts.statusQuery);
      return Object.entries(folders).map(([p, f]) => ({
        path: p, name: p, delimiter: "/", subscribed: true,
        status: {
          messages: f.messages.length, uidValidity: f.uidValidity,
          uidNext: Math.max(0, ...f.messages.map((m) => m.uid)) + 1,
          unseen: f.messages.filter((m) => !m.flags.includes("\\Seen")).length,
          ...(opts.statusQuery.highestModseq ? { highestModseq: f.modseq } : {}),
        },
      }));
    },
    getMailboxLock: async (p: string) => {
      const before = held;
      let release = () => {};
      held = new Promise<void>((resolve) => { release = resolve; });
      await before;
      log.selects.push(p);
      const f = folders[p]!;
      client.mailbox = { path: p, exists: f.messages.length, uidValidity: f.uidValidity, highestModseq: f.modseq };
      return { release };
    },
    noop: async () => { log.noops += 1; },
    fetch: async function* (range: string) {
      const f = folders[(client.mailbox as { path: string }).path]!;
      const listed = new Set(String(range).split(",").map(Number));
      for (const m of f.messages) if (listed.has(m.uid)) yield { uid: m.uid, envelope: {}, internalDate: new Date(m.uid * 1000) };
    },
    search: async (q: { keyword?: string; unseen?: boolean; seen?: boolean }) => {
      const open = (client.mailbox as { path: string }).path;
      const f = folders[open]!;
      const search = `${open} ${q.keyword}${q.unseen || q.seen === false ? " unseen" : ""}`;
      log.searches.push(search);
      log.onSearch?.(search);
      return f.messages
        .filter((m) => (!q.keyword || m.flags.includes(q.keyword)) && (!(q.unseen || q.seen === false) || !m.flags.includes("\\Seen")))
        .map((m) => m.uid);
    },
  };
  return { client: client as unknown as ImapFlow, log };
}

// The proxy's 30-second search cache is keyed by account, folder and filter and
// guarded by the selected folder's HIGHESTMODSEQ: give every test its own range.
let epoch = 0;

async function setup(folders: Record<string, Folder>, kind = "gmail", condstore = true) {
  epoch += 1_000_000;
  for (const f of Object.values(folders)) f.modseq = (f.modseq ?? 0n) + BigInt(epoch);
  const { client, log } = fakeServer(folders, condstore);
  const account = store.upsertAccount({ slug: "big", kind, host: "h", username: "u", vault: Buffer.from("v") });
  invalidateFolderCounts(account.id);              // the kept counts outlive a test's store
  const relist = async () => { await listMailboxes(client, account, store, { force: true }); };
  await relist();
  const ctx = { account: account as AccountRow, client, store } as unknown as Parameters<typeof emailQuery>[1];
  const count = async (label: string, unread = false) => {
    log.selects = [];
    log.searches = [];
    const filter = unread
      ? { operator: "AND" as const, conditions: [{ hasKeyword: `$label:${label}` }, { notKeyword: "$seen" }] }
      : { hasKeyword: `$label:${label}` };
    const result = await emailQuery({ accountId: String(account.id), filter, limit: 1, calculateTotal: true }, ctx);
    return { total: result.total, searched: [...log.selects].sort() };
  };
  return { log, account, ctx, client, relist, count };
}

// Gmail: every folder reports the same account-wide HIGHESTMODSEQ.
function gmailFolders(): Record<string, Folder> {
  return {
    INBOX: { uidValidity: 7n, modseq: 100n, messages: [{ uid: 1, flags: ["$label:a"] }, { uid: 2, flags: ["\\Seen", "$label:a", "$label:b"] }, { uid: 3, flags: [] }] },
    "[Gmail]/All Mail": { uidValidity: 9n, modseq: 100n, messages: [{ uid: 11, flags: ["$label:a"] }, { uid: 12, flags: ["\\Seen", "$label:a", "$label:b"] }, { uid: 13, flags: [] }, { uid: 14, flags: ["\\Seen"] }] },
    Work: { uidValidity: 3n, modseq: 100n, messages: [{ uid: 5, flags: ["\\Seen", "$label:b"] }] },
    Empty: { uidValidity: 4n, modseq: 100n, messages: [] },
  };
}
const touchAccount = (folders: Record<string, Folder>) => { for (const f of Object.values(folders)) f.modseq = (f.modseq ?? 0n) + 1n; };

describe("tag counts kept per folder (Gmail)", () => {
  it("searches every non-empty folder once, then none while nothing changes", async () => {
    const { count, log } = await setup(gmailFolders());
    expect(log.statusItems).toContain("highestModseq");
    expect(await count("a")).toEqual({ total: 4, searched: ["INBOX", "Work", "[Gmail]/All Mail"] });
    expect(await count("a")).toEqual({ total: 4, searched: [] });
    // Another counter is another search, and is kept on its own.
    expect(await count("a", true)).toEqual({ total: 2, searched: ["INBOX", "Work", "[Gmail]/All Mail"] });
    expect(await count("b")).toEqual({ total: 3, searched: ["INBOX", "Work", "[Gmail]/All Mail"] });
    expect(await count("a", true)).toEqual({ total: 2, searched: [] });
    expect(await count("b")).toEqual({ total: 3, searched: [] });
  });

  it("searches again only the folders whose counters moved when mail arrives", async () => {
    const folders = gmailFolders();
    const { count, relist } = await setup(folders);
    await count("a");
    folders.INBOX!.messages.push({ uid: 4, flags: ["$label:a"] });
    folders["[Gmail]/All Mail"]!.messages.push({ uid: 15, flags: ["$label:a"] });
    touchAccount(folders);                          // Gmail: the one HIGHESTMODSEQ moves everywhere
    await relist();
    expect(await count("a")).toEqual({ total: 6, searched: ["INBOX", "[Gmail]/All Mail"] });
    expect(await count("a")).toEqual({ total: 6, searched: [] });
  });

  it("sees a message read elsewhere through the unseen count", async () => {
    const folders = gmailFolders();
    const { count, relist } = await setup(folders);
    expect((await count("a", true)).total).toBe(2);
    folders.INBOX!.messages[0]!.flags.push("\\Seen");
    touchAccount(folders);
    await relist();
    expect(await count("a", true)).toEqual({ total: 1, searched: ["INBOX"] });
  });

  it("drops the counts of a label that Email/set writes, and only those", async () => {
    const folders = gmailFolders();
    const { count, relist, account } = await setup(folders);
    await count("a"); await count("b");
    // A label put on a message that was already there moves none of the four counters.
    folders.Work!.messages[0]!.flags.push("$label:a");
    touchAccount(folders);
    await relist();
    expect(await count("a")).toEqual({ total: 4, searched: [] });       // not seen by the counters ...
    invalidateFolderCounts(account.id, new Set(["$label:a"]));           // ... which is why Email/set says so
    expect(await count("a")).toEqual({ total: 5, searched: ["INBOX", "Work", "[Gmail]/All Mail"] });
    expect(await count("b")).toEqual({ total: 3, searched: [] });
  });

  it("does not trust unchanged counters for longer than the maximum age", async () => {
    const folders = gmailFolders();
    const { count, relist } = await setup(folders);
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await count("a");
    now += FOLDER_COUNT_MAX_AGE_MS + 1;
    await relist();
    // Nothing at all changed (same HIGHESTMODSEQ): still exact, whatever the age.
    expect(await count("a")).toEqual({ total: 4, searched: [] });
    folders.Work!.messages[0]!.flags.push("$label:a");                   // by another IMAP client
    touchAccount(folders);
    await relist();
    expect(await count("a")).toEqual({ total: 5, searched: ["INBOX", "Work", "[Gmail]/All Mail"] });
    now += FOLDER_COUNT_MAX_AGE_MS - 1000;
    touchAccount(folders);
    await relist();
    expect(await count("a")).toEqual({ total: 5, searched: [] });
  });

  it("does not keep the folders of an ordinary account-wide query", async () => {
    const { ctx, log, account } = await setup(gmailFolders());
    const args = { accountId: String(account.id), filter: { hasKeyword: "$label:a" }, limit: 50, calculateTotal: true };
    for (const pass of [1, 2]) {
      log.selects = [];
      expect((await emailQuery(args, ctx)).total).toBe(4);
      expect([...log.selects].sort(), `pass ${pass}`).toEqual(["INBOX", "Work", "[Gmail]/All Mail"]);
    }
  });
});

// One page load asks for every counter in a row, and a folder that changed is
// stale for all of them. The counter that selects it searches it for the others.
describe("tag counts refreshed together while a folder is selected (Gmail)", () => {
  // Three counters kept, then one new message with both labels in INBOX and All Mail.
  async function threeCountersThenMail() {
    const folders = gmailFolders();
    const s = await setup(folders);
    const arrive = async () => {
      const uid = folders.INBOX!.messages.length + 1;
      folders.INBOX!.messages.push({ uid, flags: ["$label:a", "$label:b"] });
      folders["[Gmail]/All Mail"]!.messages.push({ uid: uid + 100, flags: ["$label:a", "$label:b"] });
      touchAccount(folders);
      await s.relist();
    };
    return { ...s, folders, arrive };
  }
  const changed = ["INBOX", "[Gmail]/All Mail"];

  it("selects each changed folder once for all the kept counters", async () => {
    const { count, arrive, log } = await threeCountersThenMail();
    await count("a"); await count("a", true); await count("b");
    await arrive();
    expect(await count("a")).toEqual({ total: 6, searched: changed });
    // One SELECT per folder, and in it one search per kept counter.
    expect([...log.searches].sort()).toEqual([
      "INBOX $label:a", "INBOX $label:a unseen", "INBOX $label:b",
      "[Gmail]/All Mail $label:a", "[Gmail]/All Mail $label:a unseen", "[Gmail]/All Mail $label:b",
    ]);
    expect(await count("a", true)).toEqual({ total: 4, searched: [] });
    expect(await count("b")).toEqual({ total: 5, searched: [] });
    expect(log.searches).toEqual([]);
    // Whichever counter comes first does the work.
    await arrive();
    expect(await count("b")).toEqual({ total: 7, searched: changed });
    expect(await count("a")).toEqual({ total: 8, searched: [] });
    expect(await count("a", true)).toEqual({ total: 6, searched: [] });
  });

  it("gives a refreshed counter the same ids its own search returns", async () => {
    const { ctx, account, count, arrive } = await threeCountersThenMail();
    const ids = async () => (await emailQuery({
      accountId: String(account.id), filter: { hasKeyword: "$label:b" }, limit: 1, calculateTotal: true,
    }, ctx)).ids;
    await count("a"); await count("b");
    await arrive();
    await count("a");                                // refreshes the counter of b
    const refreshed = await ids();
    invalidateFolderCounts(account.id);
    expect((await count("b")).searched).toEqual(["INBOX", "Work", "[Gmail]/All Mail"]);
    expect(refreshed).toEqual(await ids());
    expect(refreshed).toHaveLength(1);
  });

  it("leaves alone a counter nobody asked for lately", async () => {
    const { count, arrive, relist } = await threeCountersThenMail();
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await count("a"); await count("b");
    now += FOLDER_COUNT_RECENT_MS + 1;
    await relist();
    expect(await count("a")).toEqual({ total: 4, searched: [] });        // a is in use, b is not
    await arrive();
    expect(await count("a")).toEqual({ total: 6, searched: changed });
    expect(await count("b")).toEqual({ total: 5, searched: changed });
    // Asked for again, b is refreshed with the others from now on.
    now += FOLDER_COUNT_RECENT_MS - 1000;
    await arrive();
    expect(await count("a")).toEqual({ total: 8, searched: changed });
    expect(await count("b")).toEqual({ total: 7, searched: [] });
  });

  it("does not take being refreshed for being asked for", async () => {
    const { count, arrive } = await threeCountersThenMail();
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await count("a"); await count("b");
    now += FOLDER_COUNT_RECENT_MS - 1000;
    await arrive();
    expect(await count("a")).toEqual({ total: 6, searched: changed });   // refreshes b, last asked for at the start
    now += 2000;
    await arrive();
    expect(await count("a")).toEqual({ total: 8, searched: changed });
    expect(await count("b")).toEqual({ total: 7, searched: changed });
  });

  it("answers its own count when the search for another counter fails", async () => {
    const { count, arrive, log } = await threeCountersThenMail();
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    // The unread counter is the one used last: it is refreshed first, b after it.
    await count("a"); now += 1000; await count("b"); now += 1000; await count("a", true); now += 1000;
    await arrive();
    log.onSearch = (search) => { if (search === "INBOX $label:b") throw new Error("connection lost"); };
    expect(await count("a")).toEqual({ total: 6, searched: changed });
    log.onSearch = undefined;
    expect(await count("a", true)).toEqual({ total: 4, searched: [] });
    // b failed in INBOX only: searched there when asked for, kept from All Mail.
    expect(await count("b")).toEqual({ total: 5, searched: ["INBOX"] });
    expect(await count("b")).toEqual({ total: 5, searched: [] });
  });

  it("stops refreshing after a failure", async () => {
    const { count, arrive, log } = await threeCountersThenMail();
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await count("a"); now += 1000; await count("a", true); now += 1000; await count("b"); now += 1000;
    await arrive();
    log.onSearch = (search) => { if (search === "INBOX $label:b") throw new Error("connection lost"); };
    expect(await count("a")).toEqual({ total: 6, searched: changed });
    expect(log.searches.filter((x) => x.startsWith("INBOX"))).toEqual(["INBOX $label:a", "INBOX $label:b"]);
    log.onSearch = undefined;
    expect(await count("a", true)).toEqual({ total: 4, searched: ["INBOX"] });
  });

  // Email/set on another connection while this one searches: what a walk found
  // before that may be out of date, for its own counter and for the others.
  for (const [when, during, inboxSearches] of [
    ["its own search", "INBOX $label:a", ["INBOX $label:a"]],
    ["the search for another counter", "INBOX $label:a unseen", ["INBOX $label:a", "INBOX $label:a unseen"]],
  ] as const) {
    it(`stores nothing when the counts are invalidated during ${when}`, async () => {
      const { count, arrive, log, account } = await threeCountersThenMail();
      let now = 1_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      // The unread counter is the one used last: it is refreshed first, b after it.
      await count("a"); now += 1000; await count("b"); now += 1000; await count("a", true); now += 1000;
      await arrive();
      // A label none of the kept counters carries: only walks in flight are affected.
      log.onSearch = (search) => { if (search === during) invalidateFolderCounts(account.id, new Set(["$label:other"])); };
      expect(await count("a")).toEqual({ total: 6, searched: changed });
      // No search for another counter once the counts were invalidated.
      expect(log.searches).toEqual([...inboxSearches, "[Gmail]/All Mail $label:a"]);
      log.onSearch = undefined;
      // That walk stored neither the unread counter, searched or not, nor its own.
      expect(await count("a", true)).toEqual({ total: 4, searched: changed });
      expect(await count("a")).toEqual({ total: 6, searched: changed });
      expect(await count("b")).toEqual({ total: 5, searched: [] });
    });
  }

  it("refreshes no counter that Email/set dropped", async () => {
    const { count, arrive, account } = await threeCountersThenMail();
    await count("a"); await count("b");
    invalidateFolderCounts(account.id, new Set(["$label:b"]));
    await arrive();
    expect(await count("a")).toEqual({ total: 6, searched: changed });
    expect(await count("b")).toEqual({ total: 5, searched: ["INBOX", "Work", "[Gmail]/All Mail"] });
  });
});

describe("tag counts kept per folder (other servers)", () => {
  const folders = (): Record<string, Folder> => ({
    INBOX: { uidValidity: 7n, modseq: 40n, messages: [{ uid: 1, flags: ["$label:a"] }, { uid: 2, flags: [] }] },
    Archive: { uidValidity: 8n, modseq: 12n, messages: [{ uid: 1, flags: ["$label:a"] }] },
  });

  it("goes by the folder's own HIGHESTMODSEQ, never by the counters", async () => {
    const f = folders();
    const { count, relist } = await setup(f, "imap");
    expect(await count("a")).toEqual({ total: 2, searched: ["Archive", "INBOX"] });
    expect(await count("a")).toEqual({ total: 2, searched: [] });
    f.INBOX!.messages[1]!.flags.push("$label:a");    // same counters, new HIGHESTMODSEQ
    f.INBOX!.modseq! += 1n;
    await relist();
    expect(await count("a")).toEqual({ total: 3, searched: ["INBOX"] });
  });

  it("refreshes the other counters of a changed folder in the same SELECT", async () => {
    const f = folders();
    const { count, relist, log } = await setup(f, "imap");
    await count("a"); await count("a", true);
    f.INBOX!.messages[1]!.flags.push("$label:a");
    f.INBOX!.modseq! += 1n;
    await relist();
    expect(await count("a")).toEqual({ total: 3, searched: ["INBOX"] });
    expect(log.searches).toEqual(["INBOX $label:a", "INBOX $label:a unseen"]);
    expect(await count("a", true)).toEqual({ total: 3, searched: [] });
  });

  it("brings a folder that was already open up to date once for the other counters", async () => {
    const f = folders();
    const { count, relist, log } = await setup(f, "imap");
    await count("a"); await count("a", true); await count("b");
    const label = async (uid: number) => {
      f.INBOX!.messages[uid - 1]!.flags.push("$label:b");
      f.INBOX!.modseq! += 1n;
      await relist();
    };
    await label(1);
    await count("a");                                // leaves INBOX open
    await label(2);
    log.noops = 0;
    expect(await count("a")).toEqual({ total: 2, searched: ["INBOX"] });
    expect(log.searches).toHaveLength(3);
    expect(log.noops).toBe(2);                       // its own search, then one for the two others
    expect(await count("b")).toEqual({ total: 2, searched: [] });
  });

  it("does the same on the connections of the pool", async () => {
    const f = folders();
    const { count, relist, ctx, client } = await setup(f, "imap");
    let borrowed = 0;
    (ctx as { pool?: unknown }).pool = {
      withConnection: async (_account: unknown, role: string, fn: (c: ImapFlow) => Promise<unknown>) => {
        expect(role).toBe("bulk");
        borrowed += 1;
        return fn(client);
      },
    };
    await count("a"); await count("a", true);
    expect(borrowed).toBe(4);
    f.INBOX!.messages[1]!.flags.push("$label:a");
    f.INBOX!.modseq! += 1n;
    await relist();
    expect(await count("a")).toEqual({ total: 3, searched: ["INBOX"] });
    expect(await count("a", true)).toEqual({ total: 3, searched: [] });
    expect(borrowed).toBe(5);
  });

  it("keeps nothing when the server has no CONDSTORE, and does not ask for HIGHESTMODSEQ", async () => {
    const { count, log } = await setup(folders(), "imap", false);
    expect(log.statusItems).not.toContain("highestModseq");
    expect(await count("a")).toEqual({ total: 2, searched: ["Archive", "INBOX"] });
    expect(await count("a")).toEqual({ total: 2, searched: ["Archive", "INBOX"] });
  });
});

describe("updatedLabelKeywords", () => {
  it("names the labels an update writes", () => {
    expect(updatedLabelKeywords({ a: { "keywords/$label:work": true, "keywords/$seen": true }, b: { "keywords/$label:a~1b": null } }))
      .toEqual(new Set(["$label:work", "$label:a/b"]));
  });
  it("is empty for updates that touch no label, and null when keywords are replaced whole", () => {
    expect(updatedLabelKeywords({ a: { "keywords/$seen": true, "mailboxIds/x": true } })).toEqual(new Set());
    expect(updatedLabelKeywords(undefined)).toEqual(new Set());
    expect(updatedLabelKeywords({ a: { keywords: { $seen: true } } })).toBeNull();
  });
});
