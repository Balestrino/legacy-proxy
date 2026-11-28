import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { AuthFailures, installPilotGuards, pilotAllowsImap } from "../../src/util/pilot.js";
import type { AppConfig } from "../../src/util/config.js";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it("requires an explicit IMAP account allowlist in pilot mode", () => {
  vi.stubEnv("PILOT_MODE", "1");
  vi.stubEnv("IMAP_ALLOWED_EMAILS", "alice@example.invalid");
  expect(pilotAllowsImap("ALICE@example.invalid")).toBe(true);
  expect(pilotAllowsImap("bob@example.invalid")).toBe(false);
});

it("blocks repeated failures and simultaneous authentication probes, then expires the lock", () => {
  let now = 1;
  const gate = new AuthFailures(() => now);
  for (let i = 0; i < 5; i++) {
    expect(gate.begin("alice")).toBe(true);
    expect(gate.begin("alice")).toBe(false);
    gate.finish("alice", false);
  }
  expect(gate.begin("alice")).toBe(false);
  now += 600_001;
  expect(gate.begin("alice")).toBe(true);
});

it("blocks legacy login tokens, foreign origins, oversized calls and releases request slots", async () => {
  vi.stubEnv("PILOT_MODE", "1");
  vi.stubEnv("CORS_ORIGINS", "https://webmail.example.invalid");
  const app = Fastify();
  installPilotGuards(app, { limits: { maxConcurrentRequests: 1, maxCallsInRequest: 2, maxObjectsInGet: 1, maxObjectsInSet: 1 } } as AppConfig);
  app.post("/api/login", async () => ({ unsafe: true }));
  app.post("/jmap", async () => ({ ok: true }));
  const valid = { methodCalls: [["Core/echo", {}, "a"]] };
  expect((await app.inject({ method: "POST", url: "/api/login" })).statusCode).toBe(403);
  expect((await app.inject({ method: "POST", url: "/jmap", headers: { origin: "https://evil.invalid" }, payload: valid })).statusCode).toBe(403);
  expect((await app.inject({ method: "POST", url: "/jmap", payload: { methodCalls: [["Email/get", { ids: ["1", "2"] }, "a"]] } })).statusCode).toBe(400);
  for (let i = 0; i < 2; i++) expect((await app.inject({ method: "POST", url: "/jmap", payload: valid })).statusCode).toBe(200);
  await app.close();
});

it("allows normal sync bursts, bounds abuse and keeps session discovery usable", async () => {
  vi.stubEnv("PILOT_MODE", "1");
  vi.spyOn(Date, "now").mockReturnValue(1000);
  const app = Fastify({ routerOptions: { ignoreTrailingSlash: true } });
  installPilotGuards(app, { limits: { maxConcurrentRequests: 1, maxCallsInRequest: 2, maxObjectsInGet: 1, maxObjectsInSet: 1 } } as AppConfig);
  app.post("/jmap", async () => ({ ok: true }));
  app.get("/jmap/session", async () => ({ ok: true }));
  const payload = { methodCalls: [["Core/echo", {}, "a"]] };
  try {
    for (let i = 0; i < 600; i++) {
      expect((await app.inject({ method: "POST", url: "/jmap/", payload })).statusCode).toBe(200);
    }
    const limited = await app.inject({ method: "POST", url: "/jmap", payload });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("60");
    expect((await app.inject({ url: "/jmap/session" })).statusCode).toBe(200);
  } finally { await app.close(); }
});

it("reserves session capacity even while work is saturated and applies guards to trailing slashes", async () => {
  vi.stubEnv("PILOT_MODE", "1");
  const app = Fastify({ routerOptions: { ignoreTrailingSlash: true } });
  installPilotGuards(app, { limits: { maxConcurrentRequests: 1, maxCallsInRequest: 2, maxObjectsInGet: 1, maxObjectsInSet: 1 } } as AppConfig);
  let release!: () => void;
  let started!: () => void;
  const began = new Promise<void>(r => { started = r; });
  const hold = new Promise<void>(r => { release = r; });
  app.post("/jmap", async () => { started(); await hold; return { ok: true }; });
  app.get("/jmap/session", async () => ({ ok: true }));
  const payload = { methodCalls: [["Core/echo", {}, "a"]] };
  const busy = app.inject({ method: "POST", url: "/jmap", payload });
  await began;
  try {
    expect((await app.inject({ method: "POST", url: "/jmap", payload })).statusCode).toBe(429);
    expect((await app.inject({ url: "/jmap/session" })).statusCode).toBe(200);
  } finally { release(); await busy; }
  expect((await app.inject({ method: "POST", url: "/jmap/", payload: { methodCalls: [["Email/get", { ids: ["a", "b"] }, "x"]] } })).statusCode).toBe(400);
  expect((await app.inject({ method: "POST", url: "/api/login/" })).statusCode).toBe(403);
  await app.close();
});

it("bounds background tag counts while keeping a message-list slot free", async () => {
  vi.stubEnv("PILOT_MODE", "1");
  const app = Fastify();
  installPilotGuards(app, { limits: { maxConcurrentRequests: 1, maxCallsInRequest: 2, maxObjectsInGet: 1, maxObjectsInSet: 1 } } as AppConfig);
  let release!: () => void;
  let firstStarted!: () => void;
  let bothStarted!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const firstStart = new Promise<void>((resolve) => { firstStarted = resolve; });
  const started = new Promise<void>((resolve) => { bothStarted = resolve; });
  let activeCounts = 0;
  app.post("/jmap", async (request) => {
    const { methodCalls } = request.body as { methodCalls: [string, { limit?: number }, string][] };
    if (methodCalls[0]![1].limit === 1) {
      if (++activeCounts === 1) firstStarted();
      else bothStarted();
      await held;
    }
    return { ok: true };
  });
  const counts = { methodCalls: [["Email/query", {
    limit: 1, calculateTotal: true,
    filter: { operator: "AND", conditions: [{ hasKeyword: "$label:work" }, { notKeyword: "$seen" }] },
  }, "count"]] };
  const work = { methodCalls: [["Email/query", { limit: 50 }, "page"]] };
  const first = app.inject({ method: "POST", url: "/jmap", payload: counts });
  await firstStart;
  const second = app.inject({ method: "POST", url: "/jmap", payload: counts });
  try {
    await started;
    const rejected = await app.inject({ method: "POST", url: "/jmap", payload: counts });
    expect(rejected.statusCode).toBe(429);
    expect(rejected.json().error).toBe("too many concurrent tag count requests");
    expect((await app.inject({ method: "POST", url: "/jmap", payload: work })).statusCode).toBe(200);
  } finally {
    release();
    await Promise.all([first, second]);
    await app.close();
  }
});
