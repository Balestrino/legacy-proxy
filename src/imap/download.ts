import type { ImapFlow } from "imapflow";

type Download = Awaited<ReturnType<ImapFlow["download"]>>;

/**
 * `client.download` for a message of the selected folder, asked a second time
 * when the first answer is empty.
 *
 * A connection that already had the folder selected does not know about a
 * message that arrived since: the first FETCH for it comes back empty and
 * only tells the connection that the folder grew; the next one finds the
 * message (measured on Gmail). Without the second try the attachment or
 * inline image of a message opened right after it arrived was answered 404.
 * imapflow gives `{}` rather than null for an empty answer, so the stream
 * itself is what is checked. Null when the message or part really is not there.
 */
export async function downloadWhenVisible(
  client: Pick<ImapFlow, "download" | "noop">,
  uid: number,
  partId: string | undefined,
): Promise<Download | null> {
  const ask = () => client.download(String(uid), partId, { uid: true });
  const first = await ask();
  if (first?.content) return first;
  await client.noop();
  const second = await ask();
  return second?.content ? second : null;
}
