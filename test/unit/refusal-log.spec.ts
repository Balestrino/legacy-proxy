// A request refused by a limit leaves one log line that names the limit. The
// line carries fixed names and numbers only, and the answer to the client is
// what it was before the line existed.

import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installPilotGuards } from "../../src/util/pilot.js";
import { log } from "../../src/util/log.js";
import { REFUSED_BY_LIMIT, routeClass } from "../../src/util/refusalLog.js";
import { LoginLimiter } from "../../src/auth/loginLimit.js";
import type { AppConfig } from "../../src/util/config.js";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const ORIGIN = "https://webmail.example.invalid";
const ADDRESS = "203.0.113.77";
const basic = (user: string) => "Basic " + Buffer.from(`${user}@example.invalid:hunter2-secret`).toString("base64");
const ALICE = basic("alice");
const DOWNLOAD = "/jmap/download/acct-marker/blob-marker/image%2Fpng/name-marker.png?query-marker=1";
// Everything a client sends that must stay out of the line.
const FORBIDDEN = [
  ...["alice", "bob", "carol"].flatMap((user) => [basic(user), basic(user).slice(6), user]),
  "example.invalid", "hunter2", ADDRESS, "acct-marker", "blob-marker", "name-marker", "query-marker", "body-marker", "agent-marker",
];
const FIELDS = ["reqId", "method", "route", "limit", "status", "retryAfterSec", "lane", "max", "current", "active", "accountId"];

type Line = Record<string, unknown>;

function watchLog() {
  const info = vi.spyOn(log, "info").mockImplementation(() => undefined);
  return (): Line[] => (info.mock.calls as unknown[][]).filter((call) => call[1] === REFUSED_BY_LIMIT).map((call) => call[0] as Line);
}

function expectClean(line: Line) {
  expect(Object.keys(line).filter((key) => !FIELDS.includes(key))).toEqual([]);
  const text = JSON.stringify(line);
  for (const marker of FORBIDDEN) expect(text).not.toContain(marker);
  expect(line.reqId).toMatch(/^req-[0-9a-z]+$/);
}

/** What every pilot refusal sent before the log line existed. */
function expectRefused(res: { statusCode: number; headers: Record<string, unknown>; payload: string }, retryAfter: string, error: string) {
  expect(res.statusCode).toBe(429);
  expect(res.headers["retry-after"]).toBe(retryAfter);
  expect(res.headers["cache-control"]).toBe("no-store");
  expect(res.headers["x-content-type-options"]).toBe("nosniff");
  expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
  expect(res.payload).toBe(JSON.stringify({ error }));
}

/** A handler that waits until released, and a promise for `count` of them having started. */
function holding(count: number) {
  let release!: () => void;
  let ready!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { ready = resolve; });
  let running = 0;
  return { started, release, handler: async () => { if (++running === count) ready(); await hold; return { ok: true }; } };
}

function pilotApp(maxConcurrentRequests = 1) {
  vi.stubEnv("PILOT_MODE", "1");
  vi.stubEnv("CORS_ORIGINS", ORIGIN);
  const app = Fastify({ routerOptions: { ignoreTrailingSlash: true, maxParamLength: 1024 } });
  installPilotGuards(app, { limits: { maxConcurrentRequests, maxCallsInRequest: 2, maxObjectsInGet: 1, maxObjectsInSet: 1 } } as AppConfig);
  return app;
}

const echo = { methodCalls: [["Core/echo", { note: "body-marker" }, "a"]] };
const headers = (authorization: string) => ({ authorization, origin: ORIGIN, "user-agent": "agent-marker" });
const post = (app: ReturnType<typeof pilotApp>, authorization = ALICE, payload: unknown = echo, url = "/jmap") =>
  app.inject({ method: "POST", url, headers: headers(authorization), payload: payload as Record<string, unknown>, remoteAddress: ADDRESS });
const get = (app: ReturnType<typeof pilotApp>, url: string, authorization = ALICE) =>
  app.inject({ method: "GET", url, headers: headers(authorization), remoteAddress: ADDRESS });

describe("pilot refusals name their limit in the log", () => {
  it("names the per-credential rate of the work lane, and logs nothing for admitted requests", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1000);
    const refusals = watchLog();
    const app = pilotApp();
    app.post("/jmap", async () => ({ ok: true }));
    app.get("/jmap/download/:accountId/:blobId/:type/:name", async () => ({ ok: true }));
    try {
      for (let i = 0; i < 600; i++) expect((await post(app)).statusCode).toBe(200);
      expect(refusals()).toEqual([]);
      expectRefused(await get(app, DOWNLOAD), "60", "rate limited");
      // Another credential has a budget of its own.
      expect((await get(app, DOWNLOAD, basic("bob"))).statusCode).toBe(200);
    } finally { await app.close(); }
    const lines = refusals();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ limit: "rate-credential", lane: "work", max: 600, current: 601, status: 429, retryAfterSec: 60, method: "GET", route: "download" });
    expectClean(lines[0]!);
  });

  it("names the per-credential and the service-wide rate of the session lane", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1000);
    const refusals = watchLog();
    const app = pilotApp();
    app.get("/jmap/session", async () => ({ ok: true }));
    try {
      for (let i = 0; i < 60; i++) expect((await get(app, "/jmap/session")).statusCode).toBe(200);
      expectRefused(await get(app, "/jmap/session/"), "60", "rate limited");
      // The refused request counted for the service too: 61 so far.
      for (let i = 0; i < 59; i++) expect((await get(app, "/jmap/session", basic("bob"))).statusCode).toBe(200);
      expectRefused(await get(app, "/jmap/session", basic("carol")), "60", "rate limited");
    } finally { await app.close(); }
    const lines = refusals();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ limit: "rate-credential", lane: "session", max: 60, current: 61, status: 429, retryAfterSec: 60, method: "GET", route: "session" });
    expect(lines[1]).toMatchObject({ limit: "rate-service", lane: "session", max: 120, current: 121, status: 429, retryAfterSec: 60, method: "GET", route: "session" });
    lines.forEach(expectClean);
  });

  it("names the work lane when its slots are taken, whatever the route", async () => {
    const refusals = watchLog();
    const app = pilotApp();
    const busy = holding(1);
    app.post("/jmap", busy.handler);
    app.post("/jmap/upload/:accountId", async () => ({ ok: true }));
    app.get("/jmap/download/:accountId/:blobId/:type/:name", async () => ({ ok: true }));
    const first = post(app);
    await busy.started;
    try {
      // A JMAP call gets JMAP's own "too many at once", which the webmail retries.
      const call = await post(app);
      expect(call.statusCode).toBe(400);
      expect(call.headers["retry-after"]).toBe("2");
      expect(call.payload).toBe(JSON.stringify({ type: "urn:ietf:params:jmap:error:limit", status: 400, limit: "maxConcurrentRequests", detail: "At most 1 requests at a time" }));
      expectRefused(await get(app, DOWNLOAD), "2", "too many concurrent requests");
      expectRefused(await post(app, ALICE, echo, "/jmap/upload/acct-marker"), "2", "too many concurrent requests");
      // A preflight takes no slot and is not refused for want of one (no CORS plugin here: 404).
      expect((await app.inject({ method: "OPTIONS", url: "/jmap", headers: { origin: ORIGIN }, remoteAddress: ADDRESS })).statusCode).toBe(404);
    } finally { busy.release(); await first; await app.close(); }
    const lines = refusals();
    expect(lines.map((line) => [line.method, line.route])).toEqual([["POST", "jmap"], ["GET", "download"], ["POST", "upload"]]);
    expect(lines.map((line) => line.status)).toEqual([400, 429, 429]);
    for (const line of lines) {
      expect(line).toMatchObject({ limit: "concurrency-work", lane: "work", max: 1, current: 1, retryAfterSec: 2, active: { work: 1, session: 0, events: 0, tagCounts: 0 } });
      expectClean(line);
    }
  });

  it("names the session lane and the event-stream lane", async () => {
    const refusals = watchLog();
    const app = pilotApp();
    const session = holding(1);
    const streams = holding(8);
    app.get("/jmap/session", session.handler);
    app.get("/jmap/eventsource", streams.handler);
    const open = [get(app, "/jmap/session"), ...[1, 2, 3, 4, 5, 6, 7, 8].map(() => get(app, "/jmap/eventsource?types=query-marker"))];
    await Promise.all([session.started, streams.started]);
    try {
      expectRefused(await get(app, "/.well-known/jmap"), "2", "too many concurrent requests");
      expectRefused(await get(app, "/jmap/eventsource?types=query-marker"), "2", "too many concurrent requests");
    } finally { session.release(); streams.release(); await Promise.all(open); await app.close(); }
    const lines = refusals();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ limit: "concurrency-session", lane: "session", max: 1, current: 1, status: 429, retryAfterSec: 2, method: "GET", route: "session", active: { work: 0, session: 1, events: 8, tagCounts: 0 } });
    expect(lines[1]).toMatchObject({ limit: "concurrency-events", lane: "events", max: 8, current: 8, status: 429, retryAfterSec: 2, method: "GET", route: "eventsource", active: { work: 0, session: 1, events: 8, tagCounts: 0 } });
    lines.forEach(expectClean);
  });

  it("names the tag-count lane", async () => {
    const refusals = watchLog();
    // Two slots: a tag-count request arrives in the work lane and leaves it once its body is read.
    const app = pilotApp(2);
    const counting = holding(2);
    app.post("/jmap", counting.handler);
    const counts = { methodCalls: [["Email/query", {
      limit: 1, calculateTotal: true,
      filter: { operator: "AND", conditions: [{ hasKeyword: "$label:body-marker" }, { notKeyword: "$seen" }] },
    }, "count"]] };
    const running = [post(app, ALICE, counts), post(app, ALICE, counts)];
    await counting.started;
    try {
      expectRefused(await post(app, ALICE, counts), "2", "too many concurrent tag count requests");
    } finally { counting.release(); await Promise.all(running); await app.close(); }
    const lines = refusals();
    expect(lines).toHaveLength(1);
    // The refused request still holds the work slot it was admitted with.
    expect(lines[0]).toMatchObject({ limit: "concurrency-tag-counts", lane: "tagCounts", max: 2, current: 2, status: 429, retryAfterSec: 2, method: "POST", route: "jmap", active: { work: 1, session: 0, events: 0, tagCounts: 2 } });
    expectClean(lines[0]!);
  });

  it("writes no such line for answers that are not limits", async () => {
    const refusals = watchLog();
    const app = pilotApp();
    app.post("/jmap", async () => ({ ok: true }));
    try {
      expect((await app.inject({ method: "POST", url: "/jmap", headers: { origin: "https://evil.invalid" }, payload: echo })).statusCode).toBe(403);
      expect((await app.inject({ method: "POST", url: "/api/login" })).statusCode).toBe(403);
      expect((await post(app, ALICE, { methodCalls: [["Email/get", { ids: ["1", "2"] }, "a"]] })).statusCode).toBe(400);
      expect((await post(app)).statusCode).toBe(200);
    } finally { await app.close(); }
    expect(refusals()).toEqual([]);
  });
});

describe("the route class in the line", () => {
  it("names the kind of route and nothing of the URL", () => {
    expect(routeClass("/jmap")).toBe("jmap");
    expect(routeClass("/jmap/?x=1")).toBe("jmap");
    expect(routeClass(DOWNLOAD)).toBe("download");
    expect(routeClass("/jmap/upload/7")).toBe("upload");
    expect(routeClass("/jmap/eventsource?types=*")).toBe("eventsource");
    expect(routeClass("/jmap/session")).toBe("session");
    expect(routeClass("/.well-known/jmap")).toBe("session");
    expect(routeClass("/api/login")).toBe("other");
    expect(routeClass("/jmap/downloads")).toBe("other");
  });
});

describe("login refusals name their limit", () => {
  const fail = async (limiter: LoginLimiter, user: string, times: number) => {
    for (let i = 0; i < times; i++) {
      const gate = await limiter.begin(ADDRESS, user);
      if (!gate.ok) throw new Error(`held after ${i}`);
      gate.finish("refused");
    }
  };

  it("tells the pair's budget from the address's, used up or about to be", async () => {
    const pair = new LoginLimiter({ now: () => 1000 });
    await fail(pair, "alice", 10);
    expect(pair.check(ADDRESS, "alice")).toEqual({ ok: false, status: 429, retryAfterSec: 900, limit: "login-failures-user", max: 10, current: 10 });

    const address = new LoginLimiter({ now: () => 1000, maxPerAddress: 3 });
    for (const user of ["alice", "bob", "carol"]) await fail(address, user, 1);
    expect(address.check(ADDRESS, "dave")).toEqual({ ok: false, status: 429, retryAfterSec: 900, limit: "login-failures-address", max: 3, current: 3 });

    const running = new LoginLimiter({ maxPerUser: 2, maxPerAddress: 3 });
    const gates = [await running.begin(ADDRESS, "alice"), await running.begin(ADDRESS, "alice")];
    expect(running.check(ADDRESS, "alice")).toEqual({ ok: false, status: 429, retryAfterSec: 1, limit: "login-pending-user", max: 2, current: 2 });
    gates.push(await running.begin(ADDRESS, "bob"));
    expect(running.check(ADDRESS, "carol")).toEqual({ ok: false, status: 429, retryAfterSec: 1, limit: "login-pending-address", max: 3, current: 3 });
    for (const gate of gates) if (gate.ok) gate.finish("error");
  });

  it("tells first logins waiting for a slot from re-validations", async () => {
    const limiter = new LoginLimiter({ maxInFlight: 1, maxOwnInFlight: 1, maxWaitMs: 10 });
    const gates = [await limiter.begin(ADDRESS, "alice"), await limiter.begin(ADDRESS, "bob", { known: true }), await limiter.beginOwn()];
    expect(await limiter.begin(ADDRESS, "carol")).toEqual({ ok: false, status: 503, retryAfterSec: 1, limit: "login-slots-first", max: 1, current: 1 });
    expect(await limiter.begin(ADDRESS, "carol", { known: true })).toEqual({ ok: false, status: 503, retryAfterSec: 1, limit: "login-slots-known", max: 1, current: 1 });
    expect(await limiter.beginOwn()).toEqual({ ok: false, status: 503, retryAfterSec: 1, limit: "login-slots-own", max: 1, current: 1 });
    for (const gate of gates) if (gate.ok) gate.finish("error");
  });
});
