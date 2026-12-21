// Independent read-only calls in one envelope are dispatched together rather
// than one after another. What must survive that: response order, the
// capability gate, and above all the barrier -- a call that references an
// earlier one has to see the earlier one's result, which means it must not be
// grouped with it.

import { describe, expect, it, vi } from "vitest";
import { describeCall, dispatch, hasCrossCallReference, type MethodCall } from "../../src/jmap/router.js";
import { JmapError } from "../../src/jmap/errors.js";
import { log } from "../../src/util/log.js";

const CORE = "urn:ietf:params:jmap:core";

// Core/echo touches nothing but the envelope, so the surrounding context can
// be inert -- these tests are about the dispatch loop, not the handlers.
const ctx = {
  methods: { "Core/echo": async (args: Record<string, unknown>) => args },
  maxCallsInRequest: 100,
  sessionState: "s7",
} satisfies Parameters<typeof dispatch>[1];

function echo(id: string, args: Record<string, unknown> = {}): MethodCall {
  return ["Core/echo", args, id];
}

describe("hasCrossCallReference", () => {
  it("spots a top-level result reference", () => {
    expect(
      hasCrossCallReference({ "#ids": { resultOf: "a", name: "Email/query", path: "/ids" } }),
    ).toBe(true);
  });

  it("spots a creation reference nested in a value", () => {
    expect(hasCrossCallReference({ update: { x: { mailboxIds: ["#draft"] } } })).toBe(true);
  });

  it("spots a creation reference used as a nested key", () => {
    expect(hasCrossCallReference({ onSuccessUpdateEmail: { "#sub": { keywords: {} } } })).toBe(true);
  });

  it("passes plain arguments", () => {
    expect(hasCrossCallReference({ accountId: "7", ids: ["a", "b"], limit: 50 })).toBe(false);
  });

  it("does not mistake a bare # for a reference", () => {
    expect(hasCrossCallReference({ subject: "#" })).toBe(false);
  });
});

describe("dispatch", () => {
  it("returns responses in the order the client sent them", async () => {
    const out = await dispatch(
      {
        using: [CORE],
        methodCalls: [echo("a", { n: 1 }), echo("b", { n: 2 }), echo("c", { n: 3 })],
      },
      ctx,
    );

    expect(out.methodResponses.map((r) => r[2])).toEqual(["a", "b", "c"]);
    expect(out.methodResponses.map((r) => (r[1] as { n: number }).n)).toEqual([1, 2, 3]);
  });

  it("resolves a back-reference to the call immediately before it", async () => {
    // If these two were dispatched together, "b" would run before "a" landed
    // in `prior` and fail with invalidResultReference.
    const out = await dispatch(
      {
        using: [CORE],
        methodCalls: [
          echo("a", { value: "from-a" }),
          echo("b", { "#copied": { resultOf: "a", name: "Core/echo", path: "/value" } }),
        ],
      },
      ctx,
    );

    expect(out.methodResponses[1]![0]).toBe("Core/echo");
    expect(out.methodResponses[1]![1]).toEqual({ copied: "from-a" });
  });

  it("keeps a back-reference working across a run of parallel calls", async () => {
    const out = await dispatch(
      {
        using: [CORE],
        methodCalls: [
          echo("a", { value: "first" }),
          echo("b", { n: 2 }),
          echo("c", { n: 3 }),
          echo("d", { "#copied": { resultOf: "a", name: "Core/echo", path: "/value" } }),
        ],
      },
      ctx,
    );

    expect(out.methodResponses.map((r) => r[2])).toEqual(["a", "b", "c", "d"]);
    expect(out.methodResponses[3]![1]).toEqual({ copied: "first" });
  });

  it("hands a /get each requested id once", async () => {
    const seen: unknown[] = [];
    const get = async (args: Record<string, unknown>) => {
      seen.push(args.ids);
      return { list: [], notFound: args.ids };
    };
    const res = await dispatch(
      {
        using: [CORE],
        methodCalls: [
          ["Core/echo", { list: [{ threadId: "t1" }, { threadId: "t2" }, { threadId: "t1" }] }, "a"],
          ["Foo/get", { "#ids": { resultOf: "a", name: "Core/echo", path: "/list/*/threadId" } }, "b"],
          ["Foo/get", { ids: ["x", "y", "x", "x"] }, "c"],
          ["Foo/get", { ids: null }, "d"],
        ],
      },
      { ...ctx, methods: { ...ctx.methods, "Foo/get": get } },
    );

    expect(seen).toEqual([["t1", "t2"], ["x", "y"], null]);
    expect(res.methodResponses[2]![1]).toEqual({ list: [], notFound: ["x", "y"] });
  });

  it("counts a repeated id once against maxObjectsInGet", async () => {
    const res = await dispatch(
      { using: [CORE], methodCalls: [["Foo/get", { ids: ["x", "x", "y"] }, "a"]] },
      { ...ctx, maxObjectsInGet: 2, methods: { "Foo/get": async () => ({ list: [], notFound: [] }) } },
    );

    expect(res.methodResponses[0]![0]).toBe("Foo/get");
  });

  it("leaves the ids of a /set or /query call as sent", async () => {
    const res = await dispatch(
      { using: [CORE], methodCalls: [["Core/echo", { ids: ["x", "x"] }, "a"]] },
      ctx,
    );

    expect(res.methodResponses[0]![1]).toEqual({ ids: ["x", "x"] });
  });

  it("reports a broken reference as an error on that call alone", async () => {
    const out = await dispatch(
      {
        using: [CORE],
        methodCalls: [
          echo("a", { n: 1 }),
          echo("b", { "#x": { resultOf: "nope", name: "Core/echo", path: "/n" } }),
          echo("c", { n: 3 }),
        ],
      },
      ctx,
    );

    expect(out.methodResponses[0]![0]).toBe("Core/echo");
    expect(out.methodResponses[1]![0]).toBe("error");
    expect((out.methodResponses[1]![1] as { type: string }).type).toBe("invalidResultReference");
    expect(out.methodResponses[2]![0]).toBe("Core/echo");
  });

  it("still gates on the negotiated capability set", async () => {
    const out = await dispatch(
      { using: [], methodCalls: [echo("a"), echo("b")] },
      ctx,
    );

    expect(out.methodResponses.map((r) => r[0])).toEqual(["error", "error"]);
    expect((out.methodResponses[0]![1] as { type: string }).type).toBe("unknownMethod");
  });

  it("rejects an envelope over the call limit", async () => {
    const tiny = { ...ctx, maxCallsInRequest: 2 };
    await expect(
      dispatch({ using: [CORE], methodCalls: [echo("a"), echo("b"), echo("c")] }, tiny),
    ).rejects.toThrow();
  });

  it("carries createdIds in from the envelope", async () => {
    const out = await dispatch(
      { using: [CORE], methodCalls: [echo("a")], createdIds: { tmp: "real-id" } },
      ctx,
    );
    expect(out.createdIds).toEqual({ tmp: "real-id" });
  });
});

// The request log carries no method names, so a slow request could not be told
// from another. A request that takes long is logged with the shape of its calls
// and never with a value from them.
describe("slow request log", () => {
  it("describes a call by names and counts only", () => {
    expect(describeCall(["Email/query", {
      accountId: "8062", limit: 1, calculateTotal: true,
      filter: { operator: "AND", conditions: [{ hasKeyword: "$label:secret-project" }, { notKeyword: "$seen" }] },
    }, "total_0"])).toBe("Email/query[allFolders,tagCount,filter=hasKeyword+notKeyword,total,limit=1]");
    expect(describeCall(["Email/query", {
      filter: { inMailbox: "Mabc", text: "private words" }, sort: [{ property: "receivedAt", isAscending: false }],
      collapseThreads: true, limit: 50, position: 100,
    }, "0"])).toBe("Email/query[folder,filter=inMailbox+text,sort=receivedAt,collapse,limit=50,position=100]");
    expect(describeCall(["Email/get", { "#ids": { resultOf: "0", name: "Email/query", path: "/ids" }, properties: ["id", "subject"], fetchTextBodyValues: true }, "1"]))
      .toBe("Email/get[ids=ref,properties=2,bodies]");
    expect(describeCall(["Email/set", { update: { Ea: { "keywords/$seen": true }, Eb: {} }, destroy: ["Ec"] }, "2"]))
      .toBe("Email/set[update=2,destroy=1]");
    expect(describeCall(["Core/echo", { hello: "world" }, "3"])).toBe("Core/echo");
    expect(describeCall(["Bad name\n{}", {}, "4"])).toBe("Bad?name???");
  });

  it("logs the calls of a request that took long, and nothing for a quick one", async () => {
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const info = vi.spyOn(log, "info").mockImplementation(() => undefined);
    try {
      const slow = {
        ...ctx,
        methods: { "Core/echo": async (args: Record<string, unknown>) => { now += Number(args.takes ?? 0); return args; } },
      } satisfies Parameters<typeof dispatch>[1];
      await dispatch({ using: [CORE], methodCalls: [echo("a", { takes: 10 }), echo("b", { takes: 20 })] }, slow);
      expect(info).not.toHaveBeenCalled();
      await dispatch({ using: [CORE], methodCalls: [echo("a", { takes: 10 }), echo("b", { takes: 4000 })] }, slow);
      const logged = info.mock.calls.filter((c) => c[1] === "slow jmap request");
      expect(logged, JSON.stringify(info.mock.calls)).toHaveLength(1);
      const [fields] = logged[0] as unknown as [{ ms: number; calls: string[] }, string];
      expect(fields.ms).toBe(4010);
      // Independent reads run together, so their times overlap; one entry per call, in request order.
      expect(fields.calls).toHaveLength(2);
      for (const entry of fields.calls) expect(entry).toMatch(/^Core\/echo \d+ms$/);
      expect(fields.calls[1]).toBe("Core/echo 4000ms");
    } finally {
      clock.mockRestore();
      info.mockRestore();
    }
  });
});

// Every IDLE event moves a state without a list of what changed, and the next
// */changes is then answered cannotCalculateChanges: routine, so not a warning.
describe("method errors in the log", () => {
  it("logs cannotCalculateChanges at info and any other method error at warn", async () => {
    const info = vi.spyOn(log, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    try {
      const failing = {
        ...ctx,
        methods: { "Core/echo": async (args: Record<string, unknown>) => { throw new JmapError(String(args.type)); } },
      } satisfies Parameters<typeof dispatch>[1];
      const out = await dispatch({ using: [CORE], methodCalls: [echo("a", { type: "cannotCalculateChanges" })] }, failing);
      expect(out.methodResponses[0]![0]).toBe("error");
      expect(info.mock.calls.filter((c) => c[1] === "jmap method error")).toHaveLength(1);
      expect(warn).not.toHaveBeenCalled();
      await dispatch({ using: [CORE], methodCalls: [echo("b", { type: "serverFail" })] }, failing);
      expect(warn.mock.calls.filter((c) => c[1] === "jmap method error")).toHaveLength(1);
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });
});
