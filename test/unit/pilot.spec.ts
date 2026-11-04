import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { AuthFailures, installPilotGuards, pilotAllowsImap } from "../../src/util/pilot.js";
import type { AppConfig } from "../../src/util/config.js";

afterEach(() => vi.unstubAllEnvs());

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
