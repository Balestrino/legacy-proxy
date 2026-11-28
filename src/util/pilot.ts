import crypto from "node:crypto";
import type { FastifyInstance, FastifyRequest, FastifyBaseLogger, RawServerDefault, RawRequestDefaultExpression, RawReplyDefaultExpression } from "fastify";
import type { AppConfig } from "./config.js";
import { isTagCountQuery } from "../imap/search.js";

export const pilotEnabled = () => process.env.PILOT_MODE === "1";

// Fail closed until the operator names the accounts allowed to use IMAP.
export function pilotAllowsImap(username: string): boolean {
  if (!pilotEnabled()) return true;
  const allowed = (process.env.IMAP_ALLOWED_EMAILS ?? "").split(",").map(s => s.trim().toLowerCase());
  return allowed.includes(username.toLowerCase()) && username.includes("@");
}

export class AuthFailures {
  private failures = new Map<string, number[]>();
  private pending = new Set<string>();
  private global: number[] = [];
  constructor(private now = () => Date.now()) {}
  begin(username: string): boolean {
    const now = this.now();
    for (const [key, times] of this.failures) {
      const recent = times.filter(t => t > now - 600_000);
      if (recent.length) this.failures.set(key, recent);
      else this.failures.delete(key);
    }
    this.global = this.global.filter(t => t > now - 60_000);
    if (this.pending.has(username) || (this.failures.get(username)?.length ?? 0) >= 5 || this.global.length >= 30) return false;
    this.pending.add(username);
    this.global.push(now);
    return true;
  }
  finish(username: string, success: boolean | null): void {
    this.pending.delete(username);
    if (success) this.failures.delete(username);
    else if (success === false) this.failures.set(username, [...(this.failures.get(username) ?? []), this.now()]);
  }
}

export function installPilotGuards<L extends FastifyBaseLogger>(app: FastifyInstance<RawServerDefault, RawRequestDefaultExpression, RawReplyDefaultExpression, L>, cfg: AppConfig): void {
  if (!pilotEnabled()) return;
  const origins = new Set((process.env.CORS_ORIGINS ?? "").split(",").filter(Boolean));
  // Session checks and long-lived event streams must not compete with a
  // folder refresh or attachment download for the same request slots.
  const active = { work: 0, session: 0, events: 0, tagCounts: 0 };
  type Lane = keyof typeof active;
  const admitted = new WeakMap<FastifyRequest, Lane>();
  const buckets = new Map<string, { at: number; count: number }>();
  const release = (req: FastifyRequest) => {
    const lane = admitted.get(req);
    if (lane) {
      admitted.delete(req);
      active[lane]--;
    }
  };
  app.addHook("onRequest", async (req, reply) => {
    const pathname = req.url.split("?")[0]!.replace(/\/+$/, "");
    reply.header("Cache-Control", "no-store");
    reply.header("X-Content-Type-Options", "nosniff");
    if (req.headers.origin && !origins.has(req.headers.origin)) return reply.code(403).send({ error: "origin not allowed" });
    if (pathname === "/api/login") return reply.code(403).send({ error: "IMAP bearer sessions are disabled; use Basic authentication" });
    if (pathname === "/healthz") return;
    const now = Date.now();
    for (const [key, value] of buckets) if (now - value.at >= 60_000) buckets.delete(key);
    // The peer is a shared local proxy. Bound both the entire service and
    // each credential without trusting client-controlled forwarded headers.
    const lane: Lane = pathname === "/jmap/session" || pathname === "/.well-known/jmap" ? "session" : pathname === "/jmap/eventsource" ? "events" : "work";
    const key = crypto.createHash("sha256").update(req.headers.authorization ?? "anonymous").digest("hex");
    // A normal Bulwark sync can exceed 180 requests in a minute. Keep the
    // concurrency and authentication caps, but allow that legitimate burst.
    const perCredential = lane === "work" ? 600 : 60;
    const globalLimit = lane === "work" ? 1200 : 120;
    for (const [bucketKey, limit] of [[`${lane}:global`, globalLimit], [`${lane}:${key}`, perCredential]] as const) {
      const bucket = buckets.get(bucketKey) ?? { at: now, count: 0 };
      if (++bucket.count > limit) return reply.header("Retry-After", String(Math.max(1, Math.ceil((bucket.at + 60_000 - now) / 1000)))).code(429).send({ error: "rate limited" });
      buckets.set(bucketKey, bucket);
    }
    const maxActive = lane === "events" ? 4 : cfg.limits.maxConcurrentRequests;
    if (active[lane] >= maxActive) return reply.header("Retry-After", "2").code(429).send({ error: "too many concurrent requests" });
    active[lane]++;
    admitted.set(req, lane);
    // Also releases slots for aborted responses and long-lived SSE streams.
    reply.raw.once("close", () => release(req));
  });
  app.addHook("onResponse", async (req) => release(req));
  app.addHook("preValidation", async (req, reply) => {
    if (req.method !== "POST" || req.url.split("?")[0]!.replace(/\/+$/, "") !== "/jmap") return;
    const calls = (req.body as { methodCalls?: unknown })?.methodCalls;
    if (!Array.isArray(calls) || calls.length > cfg.limits.maxCallsInRequest) return reply.code(400).send({ error: "invalid methodCalls" });
    for (const call of calls) {
      if (!Array.isArray(call) || call.length !== 3 || typeof call[0] !== "string" || !call[1] || typeof call[1] !== "object" || Array.isArray(call[1]) || typeof call[2] !== "string") return reply.code(400).send({ error: "invalid method call" });
      const args = call[1];
      if ((Array.isArray(args.ids) && args.ids.length > cfg.limits.maxObjectsInGet) ||
          Object.keys(args.create ?? {}).length + Object.keys(args.update ?? {}).length + (args.destroy?.length ?? 0) > cfg.limits.maxObjectsInSet) return reply.code(400).send({ error: "too many objects" });
    }
    if (
      admitted.get(req) === "work" && calls.length > 0 &&
      calls.every(([method, args]) => method === "Email/query" && isTagCountQuery(args))
    ) {
      if (active.tagCounts >= 2) {
        return reply.header("Retry-After", "2").code(429).send({ error: "too many concurrent tag count requests" });
      }
      active.work--;
      active.tagCounts++;
      admitted.set(req, "tagCounts");
    }
  });
}
