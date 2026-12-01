// Gmail's id of a message (X-GM-MSGID) for the rows of the cache that do not
// have it yet.
//
// A Gmail message filed under several labels is one row per folder here, and
// only that id says which rows are the same message (see emailGet, which then
// reads one copy instead of all). New rows get it from the FETCH that creates
// them; this fills in the rows from before, and the few a search adds without
// it. In the background, a few thousand rows at a time on the bulk connection,
// each folder's newest first, a chunk per folder in turn starting with the
// Inbox, giving the connection back between chunks so downloads and thread
// scans are not kept waiting.

import type { FetchQueryObject } from "imapflow";
import { isImapConnectionFailure, withMailbox } from "./client.js";
import { fetchByUid } from "./uids.js";
import type { ImapPool } from "./pool.js";
import type { AccountRow, Store } from "../state/store.js";
import { log } from "../util/log.js";

const CHUNK = Number(process.env.GMAIL_ID_FILL_CHUNK ?? 10_000);
const PAUSE_MS = 1000;
// After a pass found nothing left, how long before looking again.
const RECHECK_MS = 10 * 60_000;
const RETRY_MS = 60_000;

const running = new Set<number>();
const nextLook = new Map<number, number>();

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

/** Start filling in the background unless a pass is running or one just ended. Never throws. */
export function fillGmailMessageIds(ctx: { account: AccountRow; store: Store; pool?: ImapPool }): void {
  const id = ctx.account.id;
  const pool = ctx.pool;
  if (ctx.account.kind !== "gmail" || !pool || CHUNK <= 0) return;
  if (running.has(id) || Date.now() < (nextLook.get(id) ?? 0)) return;
  running.add(id);
  const started = Date.now();
  void fill(ctx.account, ctx.store, pool)
    .then((rows) => {
      nextLook.set(id, Date.now() + RECHECK_MS);
      if (rows > 0) log.info({ accountId: id, rows, ms: Date.now() - started }, "gmail message ids filled in");
    })
    .catch((err: unknown) => {
      nextLook.set(id, Date.now() + RETRY_MS);
      log.warn({ accountId: id, err: (err as Error)?.message }, "gmail message id fill stopped, trying again later");
    })
    .finally(() => running.delete(id));
}

async function fill(account: AccountRow, store: Store, pool: ImapPool): Promise<number> {
  let total = 0;
  for (;;) {
    // One chunk per folder per round, so the recent mail of every folder is
    // done in the first round: a copy is only recognised once both its rows
    // have the id. Re-read each round: folders come and go.
    const folders = store
      .prep(
        `SELECT id, name FROM mailbox WHERE account_id = ?
         ORDER BY CASE WHEN role = 'inbox' THEN 0 ELSE 1 END, total`,
      )
      .all(account.id) as { id: number; name: string }[];
    let filled = false;
    for (const folder of folders) {
      const uids = store.uidsWithoutGmailId(account.id, folder.id, CHUNK);
      if (uids.length === 0) continue;
      let answered: { uid: number; gmMsgid: string }[];
      try {
        answered = await pool.withConnection(
          account,
          "bulk",
          (client) =>
            withMailbox(client, folder.name, async () => {
              const found: { uid: number; gmMsgid: string }[] = [];
              // imapflow sends X-GM-MSGID for `emailId`; its typings do not list the option.
              const query = { uid: true, emailId: true } as FetchQueryObject;
              for await (const m of fetchByUid(client, uids, query)) {
                if (m.uid != null && m.emailId) found.push({ uid: m.uid, gmMsgid: String(m.emailId) });
              }
              return found;
            }),
          true,
        );
      } catch (e) {
        if (isImapConnectionFailure(e) || /pool is closing/.test((e as Error)?.message ?? "")) throw e;
        // A folder that cannot be opened: its rows are not asked again.
        log.warn({ mailboxId: folder.id, err: (e as Error)?.message }, "gmail message ids: folder skipped");
        answered = [];
      }
      // A row the server did not answer for is a message that left the folder
      // (its row goes with the folder's next scan) or one without the id.
      const got = new Set(answered.map((r) => r.uid));
      store.setGmailMessageIds(account.id, folder.id, [
        ...answered,
        ...uids.filter((uid) => !got.has(uid)).map((uid) => ({ uid, gmMsgid: "" })),
      ]);
      total += answered.length;
      filled = true;
      await pause(PAUSE_MS);
    }
    if (!filled) return total;
  }
}

/** Test surface: forget what earlier passes concluded. */
export function resetGmailIdFillForTests(): void {
  running.clear();
  nextLook.clear();
}
