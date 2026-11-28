// The pilot's guards answer before @fastify/cors runs. A refusal without CORS
// headers reaches a browser as a network error: the webmail saw neither the
// 429 nor Retry-After, and a refused preflight failed the real request the same
// way. And a request refused for want of a slot still used up the per-minute
// budget, so retrying against a full lane ended in a minute's lockout.

import Fastify from "fastify";
import cors from "@fastify/cors";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installPilotGuards } from "../../src/util/pilot.js";
import { corsOptions } from "../../src/util/cors.js";
import { log } from "../../src/util/log.js";
import type { AppConfig } from "../../src/util/config.js";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const ORIGIN = "https://webmail.example.invalid";
const AUTH = "Basic " + Buffer.from("alice@example.invalid:secret").toString("base64");

/** The guards first and CORS after them, as the server installs them. */
async function pilotApp(maxConcurrentRequests = 1) {
  vi.stubEnv("PILOT_MODE", "1");
  vi.stubEnv("CORS_ORIGINS", ORIGIN);
  vi.spyOn(log, "info").mockImplementation(() => undefined);
  const app = Fastify({ routerOptions: { ignoreTrailingSlash: true } });
  installPilotGuards(app, { limits: { maxConcurrentRequests, maxCallsInRequest: 4, maxObjectsInGet: 10, maxObjectsInSet: 10 } } as AppConfig);
  // corsOptions read CORS_ORIGINS when the module loaded; give the test's origin.
  await app.register(cors, { ...corsOptions, origin: [ORIGIN] });
  return app;
}

function holding(count: number) {
  let release!: () => void;
  let ready!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { ready = resolve; });
  let running = 0;
  return { started, release, handler: async () => { if (++running === count) ready(); await hold; return { ok: true }; } };
}

type App = Awaited<ReturnType<typeof pilotApp>>;
const echo = { methodCalls: [["Core/echo", {}, "a"]] };
const TOO_MANY = JSON.stringify({ type: "urn:ietf:params:jmap:error:limit", status: 400, limit: "maxConcurrentRequests", detail: "At most 1 requests at a time" });
const counts = { methodCalls: [["Email/query", { limit: 1, calculateTotal: true, filter: { hasKeyword: "$label:x" } }, "total_0"]] };
const post = (app: App, payload: unknown = echo, origin: string | null = ORIGIN) =>
  app.inject({ method: "POST", url: "/jmap", headers: { authorization: AUTH, ...(origin ? { origin } : {}) }, payload: payload as Record<string, unknown> });

describe("pilot refusals as a browser sees them", () => {
  it("carry the CORS headers of an admitted origin, and let the page read Retry-After", async () => {
    const app = await pilotApp();
    const busy = holding(1);
    app.post("/jmap", busy.handler);
    const first = post(app);
    await busy.started;
    try {
      const refused = await post(app);
      expect(refused.statusCode).toBe(400);
      expect(refused.headers["retry-after"]).toBe("2");
      expect(refused.headers["access-control-allow-origin"]).toBe(ORIGIN);
      expect(refused.headers["access-control-expose-headers"]).toBe("Retry-After");
      expect(refused.headers["vary"]).toBe("Origin");
      expect(refused.payload).toBe(TOO_MANY);

      // Not a browser: nothing added.
      const plain = await post(app, echo, null);
      expect(plain.statusCode).toBe(400);
      expect(plain.headers["access-control-allow-origin"]).toBeUndefined();
      expect(plain.headers["access-control-expose-headers"]).toBeUndefined();

      // Another origin is still turned away, and told nothing.
      const foreign = await post(app, echo, "https://elsewhere.example.invalid");
      expect(foreign.statusCode).toBe(403);
      expect(foreign.headers["access-control-allow-origin"]).toBeUndefined();
    } finally { busy.release(); await first; await app.close(); }
  });

  it("carry them on a rate refusal too", async () => {
    vi.spyOn(Date, "now").mockReturnValue(5000);
    const app = await pilotApp(4);
    app.get("/jmap/session", async () => ({ ok: true }));
    try {
      const get = () => app.inject({ method: "GET", url: "/jmap/session", headers: { authorization: AUTH, origin: ORIGIN } });
      for (let i = 0; i < 60; i++) expect((await get()).statusCode).toBe(200);
      const refused = await get();
      expect(refused.statusCode).toBe(429);
      expect(refused.headers["retry-after"]).toBe("60");
      expect(refused.headers["access-control-allow-origin"]).toBe(ORIGIN);
      expect(refused.headers["access-control-expose-headers"]).toBe("Retry-After");
    } finally { await app.close(); }
  });

  it("answer a preflight even when every slot is taken", async () => {
    const app = await pilotApp();
    const busy = holding(1);
    app.post("/jmap", busy.handler);
    const first = post(app);
    await busy.started;
    try {
      const preflight = await app.inject({
        method: "OPTIONS", url: "/jmap",
        headers: { origin: ORIGIN, "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" },
      });
      expect(preflight.statusCode).toBe(204);
      expect(preflight.headers["access-control-allow-origin"]).toBe(ORIGIN);
      // It took no slot: the request in flight is still the only one counted.
      expect((await post(app)).statusCode).toBe(400);
    } finally { busy.release(); await first; await app.close(); }
  });

  it("name the origin once on the tag-count refusal, which CORS has already seen", async () => {
    const app = await pilotApp(3);
    const counting = holding(2);
    app.post("/jmap", counting.handler);
    const running = [post(app, counts), post(app, counts)];
    await counting.started;
    try {
      const refused = await post(app, counts);
      expect(refused.statusCode).toBe(429);
      expect(refused.headers["access-control-allow-origin"]).toBe(ORIGIN);
      expect(refused.headers["access-control-expose-headers"]).toBe("Retry-After");
      expect(refused.payload).toBe(JSON.stringify({ error: "too many concurrent tag count requests" }));
    } finally { counting.release(); await Promise.all(running); await app.close(); }
  });

  it("let the page read Retry-After on ordinary answers as well", async () => {
    const app = await pilotApp();
    app.post("/jmap", async () => ({ ok: true }));
    try {
      const ok = await post(app);
      expect(ok.statusCode).toBe(200);
      expect(ok.headers["access-control-allow-origin"]).toBe(ORIGIN);
      expect(ok.headers["access-control-expose-headers"]).toBe("Retry-After");
    } finally { await app.close(); }
  });
});

describe("a request refused for want of a slot", () => {
  it("does not use up the per-minute budget", async () => {
    vi.spyOn(Date, "now").mockReturnValue(9000);
    const app = await pilotApp();
    const busy = holding(1);
    app.post("/jmap", busy.handler);
    const first = post(app);
    await busy.started;
    try {
      // More refusals than the credential's 600 a minute and the service's 1200.
      for (let i = 0; i < 1300; i++) {
        const refused = await post(app);
        expect(refused.payload).toBe(TOO_MANY);
      }
    } finally { busy.release(); await first; }
    try {
      // The lane is free again, in the same minute: admitted, not rate limited.
      expect((await post(app)).statusCode).toBe(200);
    } finally { await app.close(); }
  });

  it("does not use it up in the tag-count lane either", async () => {
    vi.spyOn(Date, "now").mockReturnValue(9000);
    const app = await pilotApp(3);
    const counting = holding(2);
    app.post("/jmap", counting.handler);
    const running = [post(app, counts), post(app, counts)];
    await counting.started;
    try {
      for (let i = 0; i < 650; i++) {
        const refused = await post(app, counts);
        expect(refused.payload).toBe(JSON.stringify({ error: "too many concurrent tag count requests" }));
      }
    } finally { counting.release(); await Promise.all(running); }
    try {
      expect((await post(app, counts)).statusCode).toBe(200);
    } finally { await app.close(); }
  });

  it("still counts the requests that were admitted", async () => {
    vi.spyOn(Date, "now").mockReturnValue(9000);
    const app = await pilotApp(4);
    app.post("/jmap", async () => ({ ok: true }));
    try {
      for (let i = 0; i < 600; i++) expect((await post(app)).statusCode).toBe(200);
      const refused = await post(app);
      expect(refused.statusCode).toBe(429);
      expect(refused.payload).toBe(JSON.stringify({ error: "rate limited" }));
    } finally { await app.close(); }
  });
});

describe("what a full work lane answers", () => {
  it("refuses a JMAP call the JMAP way and anything else with 429", async () => {
    const app = await pilotApp();
    const busy = holding(1);
    app.post("/jmap", busy.handler);
    app.get("/jmap/download/:accountId/:blobId/:type/:name", async () => ({ ok: true }));
    const first = post(app);
    await busy.started;
    try {
      // RFC 8620 3.6.1, the answer the per-account check gives too: the webmail backs off and retries.
      const call = await post(app);
      expect(call.statusCode).toBe(400);
      expect(call.json()).toEqual({ type: "urn:ietf:params:jmap:error:limit", status: 400, limit: "maxConcurrentRequests", detail: "At most 1 requests at a time" });
      const download = await app.inject({ method: "GET", url: "/jmap/download/a/b/image%2Fpng/x.png", headers: { authorization: AUTH, origin: ORIGIN } });
      expect(download.statusCode).toBe(429);
      expect(download.headers["retry-after"]).toBe("2");
      expect(download.json()).toEqual({ error: "too many concurrent requests" });
    } finally { busy.release(); await first; await app.close(); }
  });
});
