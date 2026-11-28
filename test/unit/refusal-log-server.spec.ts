// The routes' own refusals name their limit in the log like the pilot's do:
// the per-account cap on `/jmap`, a held login, a mail server that is down.
// The answers to the client stay what they were.

import fs from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { bootProxy, startFakeImap, type FakeImap } from "./fake-imap.js";

// Both loaded after bootProxy has set LOG_LEVEL, so the server's own lines stay silent.
let log: typeof import("../../src/util/log.js").log;
let REFUSED_BY_LIMIT: string;

let imap: FakeImap;
let app: FastifyInstance;
let dir: string;
let token = "";
let accountId = "";
beforeAll(async () => {
  imap = await startFakeImap({ "zoltan@test.local": "right-password", "quentin@test.local": "right-password" });
  process.env.MAX_CONCURRENT_REQUESTS = "1";
  ({ app, dir } = await bootProxy(imap));
  ({ log } = await import("../../src/util/log.js"));
  ({ REFUSED_BY_LIMIT } = await import("../../src/util/refusalLog.js"));
  const login = await app.inject({ method: "POST", url: "/api/login", payload: { username: "zoltan@test.local", password: "right-password" } });
  ({ token, accountId } = login.json() as { token: string; accountId: string });
}, 60_000);
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => {
  delete process.env.MAX_CONCURRENT_REQUESTS;
  await app?.close();
  await imap?.close().catch(() => {});
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* left for the OS temp cleanup */
  }
});

const ADDRESS = "203.0.113.77";
const DOWNLOAD = "/jmap/download/1/blob-marker/image%2Fpng/name-marker.png?query-marker=1";
const FORBIDDEN = ["test.local", "zoltan", "quentin", "password", ADDRESS, "blob-marker", "name-marker", "query-marker", "Basic", "Bearer"];
const FIELDS = ["reqId", "method", "route", "limit", "status", "retryAfterSec", "lane", "max", "current", "active", "accountId"];
const basic = (user: string, pass: string) => "Basic " + Buffer.from(`${user}:${pass}`).toString("base64");

type Line = Record<string, unknown>;

function watchLog() {
  const info = vi.spyOn(log, "info").mockImplementation(() => undefined);
  return (): Line[] => (info.mock.calls as unknown[][]).filter((call) => call[1] === REFUSED_BY_LIMIT).map((call) => call[0] as Line);
}

function expectClean(line: Line) {
  expect(Object.keys(line).filter((key) => !FIELDS.includes(key))).toEqual([]);
  const text = JSON.stringify(line);
  for (const marker of FORBIDDEN) expect(text).not.toContain(marker);
  expect(text).not.toContain(token);
}

describe("refusals by the routes name their limit in the log", () => {
  it("names the per-account cap on /jmap, answered 400 as before", async () => {
    const refusals = watchLog();
    const call = () =>
      app.inject({
        method: "POST",
        url: "/jmap",
        headers: { authorization: `Bearer ${token}` },
        payload: { using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls: [["Mailbox/get", { accountId }, "0"]] },
        remoteAddress: ADDRESS,
      });
    const results = await Promise.all([call(), call(), call()]);
    const refused = results.filter((r) => r.statusCode === 400);
    expect(refused.length).toBeGreaterThan(0);
    for (const r of refused) {
      expect(r.headers["retry-after"]).toBeUndefined();
      expect(r.json()).toEqual({
        type: "urn:ietf:params:jmap:error:limit",
        status: 400,
        limit: "maxConcurrentRequests",
        detail: "At most 1 requests per account at a time",
      });
    }
    const lines = refusals();
    expect(lines).toHaveLength(refused.length);
    for (const line of lines) {
      expect(line).toMatchObject({ limit: "account-concurrency", status: 400, max: 1, current: 1, accountId: Number(accountId), method: "POST", route: "jmap" });
      expectClean(line);
    }
  });

  it("names the hold on a user's logins, and logs nothing for a wrong password", async () => {
    const refusals = watchLog();
    for (let i = 0; i < 10; i++) {
      const res = await app.inject({ method: "GET", url: "/jmap/session", headers: { authorization: basic("quentin@test.local", `wrong-${i}`) }, remoteAddress: ADDRESS });
      expect(res.statusCode).toBe(401);
    }
    expect(refusals()).toEqual([]);
    const res = await app.inject({ method: "GET", url: DOWNLOAD, headers: { authorization: basic("quentin@test.local", "right-password") }, remoteAddress: ADDRESS });
    expect(res.statusCode).toBe(429);
    expect(res.payload).toBe(JSON.stringify({ error: "too many failed logins" }));
    const retryAfter = Number(res.headers["retry-after"]);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(15 * 60);
    const lines = refusals();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ limit: "login-failures-user", status: 429, max: 10, current: 10, retryAfterSec: retryAfter, method: "GET", route: "download" });
    expectClean(lines[0]!);
  });

  it("names a mail server that is down", async () => {
    const refusals = watchLog();
    await imap.close();
    const res = await app.inject({ method: "GET", url: "/jmap/session", headers: { authorization: basic("zoltan@test.local", "right-password") }, remoteAddress: "203.0.113.78" });
    expect(res.statusCode).toBe(503);
    expect(res.headers["retry-after"]).toBe("5");
    expect(res.payload).toBe(JSON.stringify({ error: "mail provider temporarily unavailable" }));
    const lines = refusals();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ limit: "mail-provider-unavailable", status: 503, retryAfterSec: 5, method: "GET", route: "session" });
    expectClean(lines[0]!);
  });
});
