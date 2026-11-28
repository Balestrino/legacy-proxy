import { ImapFlow } from "imapflow";
import type { Credentials } from "../auth/credentials.js";
import { connectHost } from "../auth/discovery.js";
import { assertTransport, loginName, transportOf } from "../auth/providers.js";
import type { ProviderConfig } from "../util/config.js";
import { log } from "../util/log.js";

export interface ImapConnOpts {
  provider: ProviderConfig;
  creds: Credentials;
}

export async function openImap(opts: ImapConnOpts): Promise<ImapFlow> {
  const { provider, creds } = opts;
  let auth: { user: string; pass?: string; accessToken?: string };
  const user = loginName(provider.imap, creds.username);
  if (creds.mech === "XOAUTH2" && creds.accessToken) {
    auth = { user, accessToken: creds.accessToken };
  } else if (creds.password) {
    auth = { user, pass: creds.password };
  } else {
    throw new Error("openImap: no credentials supplied");
  }
  // Refuse a plain connection the provider entry does not allow, and make
  // STARTTLS a requirement when the entry asks for it: imapflow then fails the
  // connect, before any credential is sent, if the server does not offer it.
  assertTransport("imap", provider.imap);
  const { secure, starttls } = transportOf("imap", provider.imap);
  const target = await connectHost(provider, provider.imap);
  const client = new ImapFlow({
    host: target.host,
    ...(target.servername ? { servername: target.servername } : {}),
    port: provider.imap.port,
    secure,
    ...(starttls ? { doSTARTTLS: true } : {}),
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

// Response codes (RFC 5530) a server gives to a login it cannot serve right
// now. imapflow flags every NO to LOGIN/AUTHENTICATE as an authentication
// failure; these mean "try again later", not "wrong credentials". Stalwart
// answers a store error during the login with CONTACTADMIN.
const TEMPORARY_LOGIN_CODES = new Set(["UNAVAILABLE", "SERVERBUG", "INUSE", "LIMIT", "CONTACTADMIN"]);

/**
 * True when the mail server refused the credentials themselves, as opposed to
 * a connection that failed or a server that asks to try again later.
 */
export function isCredentialRefusal(e: unknown): boolean {
  const err = e as { authenticationFailed?: unknown; serverResponseCode?: unknown; responseText?: unknown } | null;
  if (!err || err.authenticationFailed !== true) return false;
  const code = typeof err.serverResponseCode === "string" ? err.serverResponseCode.toUpperCase() : "";
  if (TEMPORARY_LOGIN_CODES.has(code)) return false;
  // Some servers refuse a login over their per-user connection limit with a
  // plain NO and no response code (Dovecot: "Maximum number of connections
  // from user+IP exceeded"). That is capacity, not a wrong password.
  return !(typeof err.responseText === "string" && LOGIN_CAPACITY_TEXT.test(err.responseText));
}

const LOGIN_CAPACITY_TEXT = /maximum number of connections|too many connections|connection limit|temporarily unavailable/i;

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
