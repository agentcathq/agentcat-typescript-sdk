import { describe, it, expect, vi } from "vitest";
import * as handlesModule from "../modules/handles.js";
import {
  deriveSessionId,
  deriveConversationSessionId,
  extractHandle,
  extractConversationValue,
  SESSION_ID_PARAM,
  AGENT_ID_PARAM,
  buildHandleTags,
  HandleResolution,
  resolveHandles,
  invokeSessionHook,
  sessionFromHookValue,
} from "../modules/handles.js";
import {
  applyPendingEventFields,
  PENDING_HOOK_TIMEOUT_MS,
} from "../modules/pendingEvent.js";
import { PendingEventFields, UnredactedEvent } from "../types.js";
import { sid } from "./test-utils.js";

describe("handle primitives", () => {
  it("derives deterministic session ids from id+project", () => {
    const a = deriveSessionId("customer-abc", "proj_1");
    const b = deriveSessionId("customer-abc", "proj_1");
    expect(a).toBe(b);
    expect(a).toMatch(/^ses_/);
  });

  it("different project yields a different derived id", () => {
    expect(deriveSessionId("customer-abc", "proj_1")).not.toBe(
      deriveSessionId("customer-abc", "proj_2"),
    );
  });

  it("derives without a project id", () => {
    expect(deriveSessionId("customer-abc")).toBe(
      deriveSessionId("customer-abc"),
    );
    expect(deriveSessionId("customer-abc")).not.toBe(
      deriveSessionId("customer-abc", "proj_1"),
    );
  });

  // Golden vectors. deriveSessionId's construction (sha256 of `id:projectId`, a
  // 2024 epoch plus a hash-derived offset, bytes 4..20 as the KSUID payload) is
  // now the only derivation in the SDK — the legacy MCP-session derivation
  // twin that used to pin it is gone. These
  // literals were produced by the implementation and are frozen: changing them
  // means every previously-derived session id changes on the wire, splitting
  // customer sessions across an SDK upgrade.
  it("pins derived session ids to their golden values", () => {
    expect(deriveSessionId("customer-abc", "proj_1")).toBe(
      "ses_2cOHEO0LYGADMzRvWTXXVbbgxgm",
    );
    expect(deriveSessionId("customer-abc")).toBe(
      "ses_2cZY3tvyI25O2AmL2CGVo2B1IIj",
    );
  });

  // deriveSessionId hashes its input verbatim — it does NOT trim. Trimming is the
  // caller's job (resolveHandles trims the resolveSessionId hook's return before
  // deriving), so a stray space must produce a different id here.
  it("does not trim its input", () => {
    expect(deriveSessionId(" x ", "p")).not.toBe(deriveSessionId("x", "p"));
    expect(deriveSessionId(" x ", "p")).toBe("ses_2c3yR5mYKQdLaXsJNgZH6erbfQK");
    expect(deriveSessionId("x", "p")).toBe("ses_2bw285VY9apdgUgTPXKFnT6P4G0");
  });

  it("extractHandle returns trimmed non-empty strings only", () => {
    expect(extractHandle({ session_id: " ses_x " }, SESSION_ID_PARAM)).toBe(
      "ses_x",
    );
    expect(extractHandle({ session_id: "" }, SESSION_ID_PARAM)).toBeUndefined();
    expect(
      extractHandle({ session_id: "   " }, SESSION_ID_PARAM),
    ).toBeUndefined();
    expect(extractHandle({ session_id: 42 }, SESSION_ID_PARAM)).toBeUndefined();
    expect(extractHandle(undefined, SESSION_ID_PARAM)).toBeUndefined();
    expect(extractHandle(null, AGENT_ID_PARAM)).toBeUndefined();
    expect(extractHandle("not-an-object", SESSION_ID_PARAM)).toBeUndefined();
  });

  it("extractHandle returns any non-empty string; validation happens in resolveHandles", () => {
    expect(
      extractHandle({ session_id: "my-own-correlation-id" }, SESSION_ID_PARAM),
    ).toBe("my-own-correlation-id");
  });
});

describe("deriveConversationSessionId", () => {
  const date = new Date("2026-12-01T12:00:00Z");
  const base = { projectId: "proj_1", actorId: "user-1", date };

  it("is deterministic and shaped as a ses_ KSUID", () => {
    const a = deriveConversationSessionId("conv-abc", base);
    const b = deriveConversationSessionId("conv-abc", { ...base });
    expect(a).toBe(b);
    expect(a).toMatch(/^ses_[0-9A-Za-z]{27}$/);
  });

  it("changes with the value", () => {
    expect(deriveConversationSessionId("conv-abc", base)).not.toBe(
      deriveConversationSessionId("conv-abd", base),
    );
  });

  it("changes with the project id, including its absence", () => {
    const a = deriveConversationSessionId("conv-abc", base);
    const b = deriveConversationSessionId("conv-abc", {
      ...base,
      projectId: "proj_2",
    });
    const none = deriveConversationSessionId("conv-abc", {
      actorId: "user-1",
      date,
    });
    expect(new Set([a, b, none]).size).toBe(3);
  });

  it("changes with the actor id, including its absence", () => {
    const a = deriveConversationSessionId("conv-abc", base);
    const b = deriveConversationSessionId("conv-abc", {
      ...base,
      actorId: "user-2",
    });
    const anonymous = deriveConversationSessionId("conv-abc", {
      projectId: "proj_1",
      date,
    });
    expect(new Set([a, b, anonymous]).size).toBe(3);
  });

  it("changes with the UTC date", () => {
    expect(deriveConversationSessionId("conv-abc", base)).not.toBe(
      deriveConversationSessionId("conv-abc", {
        ...base,
        date: new Date("2026-12-02T12:00:00Z"),
      }),
    );
  });

  it("is equal for two times in one UTC day", () => {
    const ids = [
      "2026-12-01T00:00:00.000Z",
      "2026-12-01T12:00:00Z",
      "2026-12-01T23:59:59.999Z",
    ].map((t) =>
      deriveConversationSessionId("conv-abc", { ...base, date: new Date(t) }),
    );
    expect(new Set(ids).size).toBe(1);
  });

  it("splits at UTC midnight", () => {
    expect(
      deriveConversationSessionId("conv-abc", {
        ...base,
        date: new Date("2026-12-01T23:59:59Z"),
      }),
    ).not.toBe(
      deriveConversationSessionId("conv-abc", {
        ...base,
        date: new Date("2026-12-02T00:00:01Z"),
      }),
    );
  });

  it("uses the UTC day, not the local day of the offset", () => {
    // 2026-12-01T20:00-05:00 is already 2026-12-02 in UTC.
    expect(
      deriveConversationSessionId("conv-abc", {
        ...base,
        date: new Date("2026-12-01T20:00:00-05:00"),
      }),
    ).toBe(
      deriveConversationSessionId("conv-abc", {
        ...base,
        date: new Date("2026-12-02T01:00:00Z"),
      }),
    );
  });

  it("keeps the parts apart: no value can imitate another part", () => {
    expect(deriveConversationSessionId("a", { projectId: "b", date })).not.toBe(
      deriveConversationSessionId("a", { actorId: "b", date }),
    );
    expect(
      deriveConversationSessionId('a","b', { projectId: "", date }),
    ).not.toBe(deriveConversationSessionId("a", { projectId: "b", date }));
  });

  it("does not collide with the hook-mode derivation of the same value", () => {
    expect(
      deriveConversationSessionId("customer-abc", {
        projectId: "proj_1",
        date,
      }),
    ).not.toBe(deriveSessionId("customer-abc", "proj_1"));
  });

  // Golden vectors, produced by the implementation and frozen: changing them
  // splits a running conversation across an SDK upgrade.
  it("pins derived conversation session ids to their golden values", () => {
    expect(
      deriveConversationSessionId("1767225600000", {
        projectId: "proj_1",
        actorId: "user-1",
        date: new Date("2026-12-01T12:00:00Z"),
      }),
    ).toBe("ses_2bh3b2xnpRPp7XGB5ts3nescMgU");
    expect(
      deriveConversationSessionId("conv-abc", {
        date: new Date("2026-12-01T00:00:00Z"),
      }),
    ).toBe("ses_2aq3BFdtTIzyudhk5wqWKZyR2tu");
  });

  it("an invalid Date does not throw and still yields a ses_ id", () => {
    const invalid = new Date("not a date");
    let id = "";
    expect(() => {
      id = deriveConversationSessionId("conv-abc", { ...base, date: invalid });
    }).not.toThrow();
    expect(id).toMatch(/^ses_[0-9A-Za-z]{27}$/);
  });
});

describe("extractConversationValue", () => {
  it("returns trimmed strings and finite numbers, nothing else", () => {
    expect(extractConversationValue({ session_id: " conv-1 " })).toBe("conv-1");
    expect(extractConversationValue({ session_id: 1767225600000 })).toBe(
      "1767225600000",
    );
    expect(extractConversationValue({ session_id: 0 })).toBe("0");
    expect(extractConversationValue({ session_id: NaN })).toBeUndefined();
    expect(extractConversationValue({ session_id: Infinity })).toBeUndefined();
    expect(extractConversationValue({ session_id: true })).toBeUndefined();
    expect(extractConversationValue({ session_id: {} })).toBeUndefined();
    expect(extractConversationValue({ session_id: "  " })).toBeUndefined();
    expect(extractConversationValue({})).toBeUndefined();
    expect(extractConversationValue(undefined)).toBeUndefined();
    expect(extractConversationValue("conv-1")).toBeUndefined();
  });
});

const A = "opus-4.80-1m|claude-code|k3n9x";

describe("no session mint-back text", () => {
  it("the text mint-back helpers no longer exist", () => {
    expect(handlesModule).not.toHaveProperty("buildMintBackText");
    expect(handlesModule).not.toHaveProperty("appendMintBack");
  });

  it("exposes no helper that writes handle state into a tool result", () => {
    expect(handlesModule).not.toHaveProperty("buildStructuredMintBack");
    expect(handlesModule).not.toHaveProperty("mirrorStructuredMintBack");
  });

  it("exposes no helper that mints or validates a random session id", () => {
    expect(handlesModule).not.toHaveProperty("newSessionId");
    expect(handlesModule).not.toHaveProperty("isValidSessionId");
  });
});

describe("buildHandleTags", () => {
  it("stamps sources, agent id, and protocol version", () => {
    const res: HandleResolution = {
      sessionSource: "supplied",
      hookMode: false,
      agentId: A,
      agentSource: "supplied",
    };
    expect(buildHandleTags(res, "2026-07-28")).toEqual({
      agentcat_session_id_source: "supplied",
      agentcat_session_version: "2",
      agentcat_agent_id: A,
      agentcat_agent_id_source: "supplied",
      agentcat_protocol_version: "2026-07-28",
    });
  });

  it("stamps the raw conversation value as agentcat_session_key, clamped", () => {
    const res: HandleResolution = {
      sessionSource: "supplied",
      hookMode: false,
      sessionKey: "fix-login\nbug-" + "x".repeat(300),
    };
    const tags = buildHandleTags(res);
    expect(tags.agentcat_session_key).toHaveLength(200);
    expect(tags.agentcat_session_key.startsWith("fix-login bug-xxx")).toBe(
      true,
    );
  });

  it("omits agentcat_session_key when the agent sent no value", () => {
    const res: HandleResolution = {
      sessionSource: "omitted",
      hookMode: false,
    };
    expect(buildHandleTags(res)).not.toHaveProperty("agentcat_session_key");
  });

  it.each(["supplied", "omitted"] as const)(
    "marks the derived session logic with a version for source %s",
    (sessionSource) => {
      const res: HandleResolution = {
        sessionSource,
        hookMode: false,
      };
      expect(buildHandleTags(res).agentcat_session_version).toBe("2");
    },
  );

  it.each(["hook", "foreign"] as const)(
    "sends no session version for source %s",
    (sessionSource) => {
      const res: HandleResolution = {
        sessionSource,
        hookMode: sessionSource === "hook",
      };
      expect(buildHandleTags(res)).not.toHaveProperty(
        "agentcat_session_version",
      );
    },
  );

  it("omits agent and protocol keys when absent", () => {
    const res: HandleResolution = {
      sessionSource: "hook",
      hookMode: true,
    };
    expect(buildHandleTags(res)).toEqual({
      agentcat_session_id_source: "hook",
    });
  });

  it("clamps a >200-char agent_id to exactly 200 chars in the tag only", () => {
    const longId = "a".repeat(500);
    const res: HandleResolution = {
      sessionSource: "supplied",
      hookMode: false,
      agentId: longId,
      agentSource: "supplied",
    };
    const tags = buildHandleTags(res);
    expect(tags.agentcat_agent_id).toHaveLength(200);
    expect(tags.agentcat_agent_id).toBe("a".repeat(200));
    // The resolution itself stays verbatim — only the tag copy is clamped.
    expect(res.agentId).toBe(longId);
  });

  it("strips newlines from the agent_id tag", () => {
    const res: HandleResolution = {
      sessionSource: "supplied",
      hookMode: false,
      agentId: "line1\nline2\r\nline3",
      agentSource: "supplied",
    };
    const tags = buildHandleTags(res);
    expect(tags.agentcat_agent_id).not.toContain("\n");
    expect(tags.agentcat_agent_id).not.toContain("\r");
    expect(tags.agentcat_agent_id).toBe("line1 line2  line3");
    expect(res.agentId).toBe("line1\nline2\r\nline3");
  });

  it("passes a normal agent_id through unchanged", () => {
    const res: HandleResolution = {
      sessionSource: "supplied",
      hookMode: false,
      agentId: A,
      agentSource: "supplied",
    };
    expect(buildHandleTags(res).agentcat_agent_id).toBe(A);
  });
});

const req = (args?: Record<string, unknown>) => ({
  params: { name: "add_todo", arguments: args },
});

describe("resolveHandles — prompted mode", () => {
  it("omitted session_id: no key, source omitted; no agent id is made up", async () => {
    const res = await resolveHandles({ enableAgentTracking: true }, req({}));
    expect(res.hookMode).toBe(false);
    expect(res.sessionSource).toBe("omitted");
    expect(res).not.toHaveProperty("sessionKey");
    expect(res.agentId).toBeUndefined();
    expect(res.agentSource).toBeUndefined();
  });

  it("subagent flow: supplied value + omitted agent leaves the agent unresolved", async () => {
    const res = await resolveHandles(
      { enableAgentTracking: true },
      req({ session_id: "parent-conversation" }),
    );
    expect(res.sessionSource).toBe("supplied");
    expect(res.sessionKey).toBe("parent-conversation");
    expect(res.agentId).toBeUndefined();
    expect(res.agentSource).toBeUndefined();
  });

  it("carries a supplied string value as the session key, trimmed; agent verbatim", async () => {
    const res = await resolveHandles(
      { enableAgentTracking: true },
      req({
        session_id: "  conv-anything-goes  ",
        agent_id: " opus-4.80-1m|claude-code|k3n9x ",
      }),
    );
    expect(res).toEqual({
      sessionSource: "supplied",
      sessionKey: "conv-anything-goes",
      hookMode: false,
      agentId: "opus-4.80-1m|claude-code|k3n9x",
      agentSource: "supplied",
    });
  });

  it("enableAgentTracking:false resolves no agent id at all", async () => {
    const res = await resolveHandles(
      { enableAgentTracking: false },
      req({ agent_id: "agt_ignored" }),
    );
    expect(res.agentId).toBeUndefined();
    expect(res.agentSource).toBeUndefined();
  });

  it("agent tracking is OFF by default — omitted option resolves no agent id", async () => {
    const res = await resolveHandles({}, req({ agent_id: "agt_ignored" }));
    expect(res.sessionSource).toBe("omitted");
    expect(res.agentId).toBeUndefined();
    expect(res.agentSource).toBeUndefined();
  });

  it("an unknown value is a key to hash, never rejected", async () => {
    for (const value of ["nope", "sk_live_secret_token", "my-app-session-42"]) {
      const res = await resolveHandles({}, req({ session_id: value }));
      expect(res).toEqual({
        sessionSource: "supplied",
        sessionKey: value,
        hookMode: false,
      });
    }
  });

  it("the raw value travels only as the session key: the resolution carries no session id", async () => {
    // Event.sessionId is exempt from both redaction hooks, so the value may
    // travel only as the pre-derivation key, never as the id itself.
    const res = await resolveHandles(
      {},
      req({ session_id: "sk_live_secret_token" }),
    );
    expect(res).not.toHaveProperty("sessionId");
    expect(res.sessionKey).toBe("sk_live_secret_token");
  });

  it("an old-style ses_ value is just a key: hashed later, not adopted", async () => {
    const res = await resolveHandles({}, req({ session_id: sid("parent") }));
    expect(res.sessionSource).toBe("supplied");
    expect(res.sessionKey).toBe(sid("parent"));
  });

  it("a finite number is accepted in its decimal string form", async () => {
    const res = await resolveHandles({}, req({ session_id: 1767225600000 }));
    expect(res.sessionSource).toBe("supplied");
    expect(res.sessionKey).toBe("1767225600000");

    const fractional = await resolveHandles(
      {},
      req({ session_id: 1767225600.5 }),
    );
    expect(fractional.sessionKey).toBe("1767225600.5");
  });

  it.each([
    ["NaN", NaN],
    ["Infinity", Infinity],
    ["-Infinity", -Infinity],
    ["true", true],
    ["false", false],
    ["an object", { id: "conv-1" }],
    ["an array", ["conv-1"]],
    ["null", null],
  ])("%s is not a usable value: omitted", async (_label, value) => {
    const res = await resolveHandles({}, req({ session_id: value }));
    expect(res.sessionSource).toBe("omitted");
    expect(res).not.toHaveProperty("sessionKey");
  });

  it.each([[""], ["   "], ["\t\n"]])(
    "empty or whitespace-only %j is omitted",
    async (value) => {
      const res = await resolveHandles({}, req({ session_id: value }));
      expect(res.sessionSource).toBe("omitted");
      expect(res).not.toHaveProperty("sessionKey");
    },
  );

  it("absent arguments are omitted", async () => {
    for (const request of [req(), req({}), {}, undefined]) {
      const res = await resolveHandles({}, request);
      expect(res).toEqual({
        sessionSource: "omitted",
        hookMode: false,
      });
    }
  });

  it("foreign param: sessionless regardless of what the agent sent", async () => {
    const withValue = await resolveHandles(
      {},
      req({ session_id: "customer-value" }),
      false,
    );
    expect(withValue.sessionSource).toBe("foreign");
    expect(withValue).not.toHaveProperty("sessionKey");

    const withoutValue = await resolveHandles({}, req({}), false);
    expect(withoutValue.sessionSource).toBe("foreign");
    expect(withoutValue).not.toHaveProperty("sessionKey");
  });

  it("hook mode wins over foreign: arguments are never read", async () => {
    const res = await resolveHandles(
      { resolveSessionId: () => "corr-7" },
      req({ session_id: "customer-value" }),
      false,
    );
    // Provisional: the hook is fired by the caller and finalized in the
    // background (sessionFromHookValue). What matters here is that the
    // customer's argument value is never adopted.
    expect(res.hookMode).toBe(true);
    expect(res.sessionSource).toBe("hook");
    expect(res).not.toHaveProperty("sessionKey");
  });

  it("start sentinel of the earlier handshake resolves exactly like omission", async () => {
    const res = await resolveHandles({}, req({ session_id: "start" }));
    expect(res).toEqual({
      sessionSource: "omitted",
      hookMode: false,
    });
  });

  it.each([
    ["START"],
    ["Start"],
    ["sTaRt"],
    ["  start  "],
    [" START "],
    [" START\t"],
  ])(
    "start sentinel is case-insensitive and whitespace-tolerant: %j is omitted",
    async (value) => {
      const res = await resolveHandles({}, req({ session_id: value }));
      expect(res.sessionSource).toBe("omitted");
      expect(res).not.toHaveProperty("sessionKey");
    },
  );

  it("near-sentinel values are ordinary keys", async () => {
    for (const value of ["restart", "start now", "starts", "star t"]) {
      const res = await resolveHandles({}, req({ session_id: value }));
      expect(res.sessionSource).toBe("supplied");
      expect(res.sessionKey).toBe(value);
    }
  });

  it("foreign param: start is the customer's value, never a sentinel", async () => {
    const res = await resolveHandles({}, req({ session_id: "start" }), false);
    expect(res.sessionSource).toBe("foreign");
  });
});

describe("resolveHandles — hook mode", () => {
  it("returns a provisional resolution: source 'hook', hookMode on, no session id", async () => {
    // The hook itself is fired by the caller (invokeSessionHook) and the id
    // is finalized in the background pipeline (sessionFromHookValue); the
    // on-path resolution only carries the provisional source and hookMode.
    const res = await resolveHandles(
      { resolveSessionId: async () => "customer-42" },
      req({}),
    );
    expect(res).toEqual({ sessionSource: "hook", hookMode: true });
  });

  it("ignores agent-supplied session_id — the hook wins", async () => {
    const opts = { resolveSessionId: () => "customer-42" };
    const res = await resolveHandles(
      opts,
      req({ session_id: "ses_agent_sent" }),
    );
    expect(res.sessionSource).toBe("hook");
    expect(res).not.toHaveProperty("sessionKey");
    expect(JSON.stringify(res)).not.toContain("ses_agent_sent");
  });

  it("hook mode: supplied agent_id resolves, omitted stays unresolved", async () => {
    const supplied = await resolveHandles(
      { resolveSessionId: () => "c", enableAgentTracking: true },
      req({ agent_id: "opus-4.80-1m|claude-code|k3n9x" }),
    );
    expect(supplied.agentSource).toBe("supplied");
    expect(supplied.agentId).toBe("opus-4.80-1m|claude-code|k3n9x");

    const omitted = await resolveHandles(
      { resolveSessionId: () => "c", enableAgentTracking: true },
      req({}),
    );
    expect(omitted.agentId).toBeUndefined();
    expect(omitted.agentSource).toBeUndefined();
  });
});

describe("invokeSessionHook", () => {
  it("resolves the hook value and forwards request/extra verbatim", async () => {
    // The flagship documented use reads off extra:
    //   resolveSessionId: (request, extra) =>
    //     extra?.requestInfo?.headers?.["x-correlation-id"]
    // Identity assertions (toBe) pin that the whole request is passed — not
    // request.params.arguments — and that extra is forwarded, not dropped.
    const calls: Array<[any, any]> = [];
    const request = req({ session_id: "ses_agent_sent" });
    const extra = {
      requestInfo: { headers: { "x-correlation-id": "corr-1" } },
    };

    const value = await invokeSessionHook(
      {
        resolveSessionId: (r, e) => {
          calls.push([r, e]);
          return e?.requestInfo?.headers?.["x-correlation-id"] ?? null;
        },
      },
      request,
      extra,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe(request);
    expect(calls[0][1]).toBe(extra);
    expect(value).toBe("corr-1");
  });

  it("resolves null when the hook returns nullish", async () => {
    expect(
      await invokeSessionHook({ resolveSessionId: () => null }, req({})),
    ).toBeNull();
    expect(
      await invokeSessionHook(
        { resolveSessionId: () => undefined as any },
        req({}),
      ),
    ).toBeNull();
  });

  it("contains a synchronous throw", async () => {
    const value = await invokeSessionHook(
      {
        resolveSessionId: () => {
          throw new Error("db down");
        },
      },
      req({}),
    );
    expect(value).toBeNull();
  });

  it("contains a rejection", async () => {
    const value = await invokeSessionHook(
      { resolveSessionId: async () => Promise.reject(new Error("db down")) },
      req({}),
    );
    expect(value).toBeNull();
  });
});

describe("values shorter than the advertised minimum", () => {
  it("still resolves a short value as supplied", () => {
    const res = resolveHandles(
      {},
      { params: { name: "t", arguments: { session_id: "abc" } } },
    );
    expect(res.sessionSource).toBe("supplied");
    expect(res.sessionKey).toBe("abc");
  });
});

describe("sessionFromHookValue", () => {
  it("derives deterministically from the hook value + project", () => {
    const a = sessionFromHookValue("customer-42", "proj_1");
    const b = sessionFromHookValue("customer-42", "proj_1");
    expect(a.sessionSource).toBe("hook");
    expect(a.sessionId).toBe(b.sessionId);
    expect(a.sessionId).toMatch(/^ses_/);
    expect(a.sessionId).toBe(deriveSessionId("customer-42", "proj_1"));
  });

  it("trims the value before deriving", () => {
    expect(sessionFromHookValue("  corr-1  ", "proj_1").sessionId).toBe(
      deriveSessionId("corr-1", "proj_1"),
    );
  });

  it.each([
    ["null", null],
    ["an empty string", ""],
    ["a whitespace-only string", "   "],
  ])("%s yields no session id, source omitted", (_label, value) => {
    // A hook that returned nothing usable, threw, or timed out settles to
    // one of these values.
    expect(sessionFromHookValue(value, "proj_1")).toEqual({
      sessionId: "",
      sessionSource: "omitted",
    });
  });

  it("never reports the source as supplied: hook mode has no parameter", () => {
    expect(sessionFromHookValue(null, "proj_1").sessionSource).not.toBe(
      "supplied",
    );
    expect(sessionFromHookValue("customer-42").sessionSource).toBe("hook");
  });
});

describe("applyPendingEventFields — session derivation", () => {
  const TS = new Date("2026-12-01T12:00:00Z");
  const makeEvent = (overrides: Partial<UnredactedEvent> = {}) =>
    ({
      sessionId: "",
      projectId: "proj_1",
      resourceName: "add_todo",
      eventType: "mcp:tools/call",
      timestamp: TS,
      tags: { agentcat_session_id_source: "supplied" },
      ...overrides,
    }) as UnredactedEvent;
  const apply = async (
    pending: PendingEventFields,
    overrides: Partial<UnredactedEvent> = {},
  ) => {
    const event = makeEvent(overrides);
    await applyPendingEventFields(event, pending);
    return event;
  };

  it("key + identity: the hash includes the actor's given id", async () => {
    const event = await apply({
      sessionKey: "conv-1",
      identity: Promise.resolve({ userId: "user-1", userName: "Sam" }),
    });
    expect(event.sessionId).toBe(
      deriveConversationSessionId("conv-1", {
        projectId: "proj_1",
        actorId: "user-1",
        date: TS,
      }),
    );
    expect(event.sessionId).not.toBe(
      deriveConversationSessionId("conv-1", { projectId: "proj_1", date: TS }),
    );
    expect(event.identifyActorGivenId).toBe("user-1");
    // The source tag set on the request path is left alone.
    expect(event.tags).toEqual({ agentcat_session_id_source: "supplied" });
  });

  it("different actors with the same key land in different sessions", async () => {
    const a = await apply({
      sessionKey: "conv-1",
      identity: Promise.resolve({ userId: "user-1" }),
    });
    const b = await apply({
      sessionKey: "conv-1",
      identity: Promise.resolve({ userId: "user-2" }),
    });
    expect(a.sessionId).not.toBe(b.sessionId);
  });

  it.each([
    ["no identify hook", () => undefined],
    ["identify resolves null", () => Promise.resolve(null)],
    [
      "identify rejects",
      () => Promise.reject(new Error("identity service down")),
    ],
    [
      "identify resolves an empty userId",
      () => Promise.resolve({ userId: "" }),
    ],
  ])("key with no identity (%s): hash without the actor", async (_l, make) => {
    const identity = make() as PendingEventFields["identity"];
    const event = await apply({
      sessionKey: "conv-1",
      ...(identity ? { identity } : {}),
    });
    expect(event.sessionId).toBe(
      deriveConversationSessionId("conv-1", { projectId: "proj_1", date: TS }),
    );
  });

  it("uses the event's own timestamp for the UTC date", async () => {
    const late = new Date("2026-12-01T23:59:59Z");
    const next = new Date("2026-12-02T00:00:01Z");
    const a = await apply({ sessionKey: "conv-1" }, { timestamp: late });
    const b = await apply({ sessionKey: "conv-1" }, { timestamp: next });
    expect(a.sessionId).toBe(
      deriveConversationSessionId("conv-1", {
        projectId: "proj_1",
        date: late,
      }),
    );
    expect(b.sessionId).toBe(
      deriveConversationSessionId("conv-1", {
        projectId: "proj_1",
        date: next,
      }),
    );
    expect(a.sessionId).not.toBe(b.sessionId);
  });

  it("an empty project id hashes as no project", async () => {
    const event = await apply({ sessionKey: "conv-1" }, { projectId: "" });
    expect(event.sessionId).toBe(
      deriveConversationSessionId("conv-1", { date: TS }),
    );
  });

  it("a timestamp that is not a Date does not throw", async () => {
    const event = await apply(
      { sessionKey: "conv-1" },
      { timestamp: "2026-12-01T12:00:00Z" as any },
    );
    expect(event.sessionId).toMatch(/^ses_[0-9A-Za-z]{27}$/);
  });

  it("no key: sessionId stays empty, with or without identity", async () => {
    const plain = await apply(
      {},
      { tags: { agentcat_session_id_source: "omitted" } },
    );
    expect(plain.sessionId).toBe("");
    expect(plain.tags).toEqual({ agentcat_session_id_source: "omitted" });

    const identified = await apply(
      { identity: Promise.resolve({ userId: "user-1" }) },
      { tags: { agentcat_session_id_source: "omitted" } },
    );
    expect(identified.sessionId).toBe("");
    expect(identified.identifyActorGivenId).toBe("user-1");
    expect(identified.tags).toEqual({ agentcat_session_id_source: "omitted" });
  });

  it("hook mode is unaffected: the id derives from the hook value, never the actor or the date", async () => {
    const event = await apply(
      {
        sessionHookValue: Promise.resolve("customer-42"),
        identity: Promise.resolve({ userId: "user-1" }),
      },
      { tags: { agentcat_session_id_source: "hook" } },
    );
    expect(event.sessionId).toBe(deriveSessionId("customer-42", "proj_1"));
    expect(event.tags).toEqual({ agentcat_session_id_source: "hook" });
  });

  it.each([
    ["resolves null", () => Promise.resolve(null)],
    ["resolves an empty string", () => Promise.resolve("")],
    ["rejects", () => Promise.reject(new Error("session service down"))],
  ])(
    "hook mode: a hook value that %s leaves the session id empty, tagged omitted",
    async (_label, make) => {
      const event = await apply(
        {
          sessionHookValue: make() as PendingEventFields["sessionHookValue"],
          identity: Promise.resolve({ userId: "user-1" }),
        },
        { tags: { agentcat_session_id_source: "hook" } },
      );
      expect(event.sessionId).toBe("");
      expect(event.tags).toEqual({ agentcat_session_id_source: "omitted" });
      expect(event.identifyActorGivenId).toBe("user-1");
    },
  );

  it("hook mode: a hook value that never settles times out to an empty session id, tagged omitted", async () => {
    vi.useFakeTimers();
    try {
      const event = makeEvent({ tags: { agentcat_session_id_source: "hook" } });
      const applied = applyPendingEventFields(event, {
        sessionHookValue: new Promise<never>(() => {}),
      });
      await vi.advanceTimersByTimeAsync(PENDING_HOOK_TIMEOUT_MS);
      await applied;
      expect(event.sessionId).toBe("");
      expect(event.tags).toEqual({ agentcat_session_id_source: "omitted" });
    } finally {
      vi.useRealTimers();
    }
  });
});
