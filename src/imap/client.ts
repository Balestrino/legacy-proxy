import { ImapFlow } from "imapflow";
import type { Credentials } from "../auth/credentials.js";
import type { ProviderConfig } from "../util/config.js";
import { log } from "../util/log.js";

export interface ImapConnOpts {
  provider: ProviderConfig;
  creds: Credentials;
}

export async function openImap(opts: ImapConnOpts): Promise<ImapFlow> {
  const { provider, creds } = opts;
  let auth: { user: string; pass?: string; accessToken?: string };
  if (creds.mech === "XOAUTH2" && creds.accessToken) {
    auth = { user: creds.username, accessToken: creds.accessToken };
  } else if (creds.password) {
    auth = { user: creds.username, pass: creds.password };
  } else {
    throw new Error("openImap: no credentials supplied");
  }
  const client = new ImapFlow({
    host: provider.imap.host,
    port: provider.imap.port,
    secure: provider.imap.secure ?? true,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
    maxIdleTime: 30_000,
    auth,
    logger: imapflowLogger,
  });
  // imapflow reports a socket timeout or reset as an 'error' event, and an
  // EventEmitter with no listener throws it from a timer: an uncaught
  // exception with no frame of ours in it (#25). The pool and the IDLE worker
  // add listeners that act on the error; this one only keeps every client,
  // the short-lived auth probes included, from having none.
  client.on("error", (err: unknown) => {
    log.debug({ host: provider.imap.host, ...imapErrorDetails(err) }, "imap connection error");
  });
  try {
    await client.connect();
  } catch (err) {
    // A rejected login can leave the TLS socket open. It must not consume
    // the provider's per-user connection allowance after the probe fails.
    client.close();
    throw err;
  }
  log.debug({ host: provider.imap.host, mech: creds.mech }, "imap connected");
  return client;
}

/** Transport outages and provider capacity are not bad passwords. */
export function isImapTemporaryFailure(error: unknown): boolean {
  const e = error as { authenticationFailed?: boolean; responseStatus?: string; responseText?: string; code?: string; message?: string };
  if (/maximum number of connections|too many connections|temporarily unavailable|try again|unavailable/i.test(e?.responseText ?? "")) return true;
  if (e?.authenticationFailed || e?.responseStatus === "NO") return false;
  return true;
}

export function isImapConnectionFailure(error: unknown): boolean {
  const code = (error as { code?: string })?.code ?? "";
  return ["ETIMEOUT", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "NoConnection", "ConnectionClosed", "ConnectionNotAvailable"].includes(code);
}

// imapflow reports a failed MOVE or COPY only by returning false and logging
// the error. Keep its warnings so the server's NO text reaches our log; the
// rest of its logging stays off, as before.
const imapflowLogger = {
  debug: () => {},
  info: () => {},
  error: () => {},
  warn: (obj: { msg?: string; err?: unknown; cid?: string }) =>
    log.warn({ cid: obj?.cid, ...(obj?.err ? imapErrorDetails(obj.err) : {}) }, obj?.msg ?? "imap command failed"),
};

export async function withMailbox<T>(
  client: ImapFlow,
  path: string,
  fn: (lock: { release: () => void }) => Promise<T>,
): Promise<T> {
  const lock = await client.getMailboxLock(path);
  try {
    return await fn({ release: () => lock.release() });
  } finally {
    lock.release();
  }
}

// The server's side of a failed IMAP command. imapflow puts the tagged NO/BAD
// text on the error object; without it the log only says "Command failed".
export function imapErrorDetails(e: unknown): Record<string, unknown> {
  const err = e as {
    message?: string;
    responseText?: string;
    responseStatus?: string;
    serverResponseCode?: string;
    code?: string;
  };
  return {
    err: err?.message ?? String(e),
    responseStatus: err?.responseStatus,
    responseText: err?.responseText,
    serverResponseCode: err?.serverResponseCode,
    code: err?.code,
  };
}
