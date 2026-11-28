// One log line for each request a limit refuses. The request log shows only
// the status, and several limits answer 429 or 503: without this line the log
// cannot tell them apart.
//
// The line carries fixed names and numbers only. No address, user name, header
// or URL: a download URL names the account and the blob.

import { log } from "./log.js";

export const REFUSED_BY_LIMIT = "request refused by limit";

export type LimitName =
  // util/pilot.ts: requests per minute of the whole service and of one
  // Authorization header, each counted per lane.
  | "rate-service"
  | "rate-credential"
  // util/pilot.ts: requests being answered at once, service-wide.
  | "concurrency-work"
  | "concurrency-session"
  | "concurrency-events"
  | "concurrency-tag-counts"
  // server.ts: `/jmap` requests of one account being answered at once, and
  // the ones still working after their client went away.
  | "account-concurrency"
  | "account-abandoned"
  // auth/loginLimit.ts: refused logins of one (address, user name) pair or of
  // one address; "pending" when the logins still running would use up the rest.
  | "login-failures-user"
  | "login-failures-address"
  | "login-pending-user"
  | "login-pending-address"
  // auth/loginLimit.ts: failed lookups of bridge secrets from one address.
  | "login-lookups-address"
  // auth/loginLimit.ts: logins running at the mail server at once.
  | "login-slots-first"
  | "login-slots-known"
  | "login-slots-own"
  // server.ts: re-validations of one account running at once.
  | "revalidations-account"
  // server.ts: not limits of the proxy, but answered 503 the same way.
  | "mail-provider-unavailable"
  | "stored-password-check";

/** What a refusal says about its limit. */
export interface LimitDetail {
  limit: LimitName;
  /** The configured maximum. */
  max?: number;
  /** The count that met it. */
  current?: number;
  accountId?: number;
}

export interface LimitRefusal extends LimitDetail {
  status: number;
  retryAfterSec?: number;
  lane?: string;
  /** Requests being answered per lane, when the lanes decided. */
  active?: Record<string, number>;
}

export type RouteClass = "jmap" | "download" | "upload" | "eventsource" | "session" | "other";

export function routeClass(url: string): RouteClass {
  const pathname = url.split("?")[0]!.replace(/\/+$/, "");
  if (pathname === "/jmap") return "jmap";
  if (pathname.startsWith("/jmap/download/")) return "download";
  if (pathname.startsWith("/jmap/upload/")) return "upload";
  if (pathname === "/jmap/eventsource") return "eventsource";
  if (pathname === "/jmap/session" || pathname === "/.well-known/jmap") return "session";
  return "other";
}

/**
 * Info, not warn: refusals are normal under load. `reqId` is the id Fastify
 * gave the request, the one its own two request lines carry.
 */
export function logLimitRefusal(req: { id: string; method: string; url: string }, refusal: LimitRefusal): void {
  log.info({ reqId: req.id, method: req.method, route: routeClass(req.url), ...refusal }, REFUSED_BY_LIMIT);
}
