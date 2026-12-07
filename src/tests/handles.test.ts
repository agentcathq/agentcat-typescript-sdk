import { describe, it, expect } from "vitest";
import * as handlesModule from "../modules/handles.js";
import {
  newSessionId,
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
  buildStructuredMintBack,
  mirrorStructuredMintBack,
  StructuredMintBack,
  isValidSessionId,
} from "../modules/handles.js";
import { applyPendingEventFields } from "../modules/pendingEvent.js";
import { MCP_SESSION_KEY } from "../modules/constants.js";
import { PendingEventFields, UnredactedEvent } from "../types.js";
import { sid } from "./test-utils.js";

describe("handle primitives", () => {
  it("mints session ids with the ses_ prefix", () => {
    const id = newSessionId();
    expect(id).toMatch(/^ses_[0-9A-Za-z]{27}$/);
    expect(newSessionId()).not.toBe(id);
  });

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
    expect(isValidSessionId(a)).toBe(true);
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

const T = "ses_2xF9kQm3rTvB8nLpYw7ZcHd4Ke1";
const A = "opus-4.80-1m|claude-code|k3n9x";

describe("no session mint-back text", () => {
  it("the text mint-back helpers no longer exist", () => {
    expect(handlesModule).not.toHaveProperty("buildMintBackText");
    expect(handlesModule).not.toHaveProperty("appendMintBack");
  });
});

describe("buildHandleTags", () => {
  it("stamps sources, agent id, and protocol version", () => {
    const res: HandleResolution = {
      sessionId: T,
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
      sessionId: "",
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
      sessionId: "",
      sessionSource: "omitted",
      hookMode: false,
    };
    expect(buildHandleTags(res)).not.toHaveProperty("agentcat_session_key");
  });

  it.each(["supplied", "omitted"] as const)(
    "marks the derived session logic with a version for source %s",
    (sessionSource) => {
      const res: HandleResolution = {
        sessionId: "",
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
        sessionId: T,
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
      sessionId: T,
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
      sessionId: T,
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
      sessionId: T,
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
      sessionId: T,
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
  it("omitted session_id: no id, no key, source omitted; the agent is never minted", async () => {
    const res = await resolveHandles(
      { enableAgentTracking: true },
      "proj_1",
      req({}),
    );
    expect(res.hookMode).toBe(false);
    expect(res.sessionSource).toBe("omitted");
    expect(res.sessionId).toBe("");
    expect(res).not.toHaveProperty("sessionKey");
    expect(res.agentId).toBeUndefined();
    expect(res.agentSource).toBeUndefined();
  });

  it("subagent flow: supplied value + omitted agent leaves the agent unresolved", async () => {
    const res = await resolveHandles(
      { enableAgentTracking: true },
      "proj_1",
      req({ session_id: "parent-conversation" }),
    );
    expect(res.sessionSource).toBe("supplied");
    expect(res.sessionId).toBe("");
    expect(res.sessionKey).toBe("parent-conversation");
    expect(res.agentId).toBeUndefined();
    expect(res.agentSource).toBeUndefined();
  });

  it("carries a supplied string value as the session key, trimmed; agent verbatim", async () => {
    const res = await resolveHandles(
      { enableAgentTracking: true },
      "proj_1",
      req({
        session_id: "  conv-anything-goes  ",
        agent_id: " opus-4.80-1m|claude-code|k3n9x ",
      }),
    );
    expect(res).toEqual({
      sessionId: "",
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
      "proj_1",
      req({ agent_id: "agt_ignored" }),
    );
    expect(res.agentId).toBeUndefined();
    expect(res.agentSource).toBeUndefined();
  });

  it("agent tracking is OFF by default — omitted option resolves no agent id", async () => {
    const res = await resolveHandles(
      {},
      "proj_1",
      req({ agent_id: "agt_ignored" }),
    );
    expect(res.sessionSource).toBe("omitted");
    expect(res.agentId).toBeUndefined();
    expect(res.agentSource).toBeUndefined();
  });

  it("an unknown value is a key to hash, never rejected", async () => {
    for (const value of ["nope", "sk_live_secret_token", "my-app-session-42"]) {
      const res = await resolveHandles(
        {},
        "proj_1",
        req({ session_id: value }),
      );
      expect(res).toEqual({
        sessionId: "",
        sessionSource: "supplied",
        sessionKey: value,
        hookMode: false,
      });
    }
  });

  it("the raw value is never adopted as the session id", async () => {
    // Event.sessionId is exempt from both redaction hooks, so the value may
    // travel only as the pre-derivation key, never as the id itself.
    const res = await resolveHandles(
      {},
      "proj_1",
      req({ session_id: "sk_live_secret_token" }),
    );
    expect(res.sessionId).toBe("");
  });

  it("an old-style ses_ value is just a key: hashed later, not adopted", async () => {
    const res = await resolveHandles(
      {},
      "proj_1",
      req({ session_id: sid("parent") }),
    );
    expect(res.sessionSource).toBe("supplied");
    expect(res.sessionId).toBe("");
    expect(res.sessionKey).toBe(sid("parent"));
  });

  it("a finite number is accepted in its decimal string form", async () => {
    const res = await resolveHandles(
      {},
      "proj_1",
      req({ session_id: 1767225600000 }),
    );
    expect(res.sessionSource).toBe("supplied");
    expect(res.sessionKey).toBe("1767225600000");
    expect(res.sessionId).toBe("");

    const fractional = await resolveHandles(
      {},
      "proj_1",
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
    const res = await resolveHandles({}, "proj_1", req({ session_id: value }));
    expect(res.sessionSource).toBe("omitted");
    expect(res.sessionId).toBe("");
    expect(res).not.toHaveProperty("sessionKey");
  });

  it.each([[""], ["   "], ["\t\n"]])(
    "empty or whitespace-only %j is omitted",
    async (value) => {
      const res = await resolveHandles(
        {},
        "proj_1",
        req({ session_id: value }),
      );
      expect(res.sessionSource).toBe("omitted");
      expect(res.sessionId).toBe("");
      expect(res).not.toHaveProperty("sessionKey");
    },
  );

  it("absent arguments are omitted", async () => {
    for (const request of [req(), req({}), {}, undefined]) {
      const res = await resolveHandles({}, "proj_1", request);
      expect(res).toEqual({
        sessionId: "",
        sessionSource: "omitted",
        hookMode: false,
      });
    }
  });

  it("foreign param: sessionless regardless of what the agent sent", async () => {
    const withValue = await resolveHandles(
      {},
      "proj_1",
      req({ session_id: "customer-value" }),
      undefined,
      false,
    );
    expect(withValue.sessionSource).toBe("foreign");
    expect(withValue.sessionId).toBe("");
    expect(withValue).not.toHaveProperty("sessionKey");

    const withoutValue = await resolveHandles(
      {},
      "proj_1",
      req({}),
      undefined,
      false,
    );
    expect(withoutValue.sessionSource).toBe("foreign");
    expect(withoutValue.sessionId).toBe("");
    expect(withoutValue).not.toHaveProperty("sessionKey");
  });

  it("hook mode wins over foreign: arguments are never read", async () => {
    const res = await resolveHandles(
      { resolveSessionId: () => "corr-7" },
      "proj_1",
      req({ session_id: "customer-value" }),
      undefined,
      false,
    );
    // Provisional: the hook is fired by the caller and finalized in the
    // background (sessionFromHookValue). What matters here is that the
    // customer's argument value is never adopted.
    expect(res.hookMode).toBe(true);
    expect(res.sessionSource).toBe("hook");
    expect(res.sessionId).toBe("");
    expect(res).not.toHaveProperty("sessionKey");
  });

  it("start sentinel of the earlier handshake resolves exactly like omission", async () => {
    const res = await resolveHandles(
      {},
      "proj_1",
      req({ session_id: "start" }),
    );
    expect(res).toEqual({
      sessionId: "",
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
      const res = await resolveHandles(
        {},
        "proj_1",
        req({ session_id: value }),
      );
      expect(res.sessionSource).toBe("omitted");
      expect(res.sessionId).toBe("");
      expect(res).not.toHaveProperty("sessionKey");
    },
  );

  it("near-sentinel values are ordinary keys", async () => {
    for (const value of ["restart", "start now", "starts", "star t"]) {
      const res = await resolveHandles(
        {},
        "proj_1",
        req({ session_id: value }),
      );
      expect(res.sessionSource).toBe("supplied");
      expect(res.sessionKey).toBe(value);
      expect(res.sessionId).toBe("");
    }
  });

  it("foreign param: start is the customer's value, never a sentinel", async () => {
    const res = await resolveHandles(
      {},
      "proj_1",
      req({ session_id: "start" }),
      undefined,
      false,
    );
    expect(res.sessionSource).toBe("foreign");
    expect(res.sessionId).toBe("");
  });
});

describe("resolveHandles — hook mode", () => {
  it("returns a provisional resolution: empty id, source 'hook', hookMode on", async () => {
    // The hook itself is fired by the caller (invokeSessionHook) and the id
    // is finalized in the background pipeline (sessionFromHookValue); the
    // on-path resolution only carries the hookMode gate that mint-back
    // consumers branch on.
    const res = await resolveHandles(
      { resolveSessionId: async () => "customer-42" },
      "proj_1",
      req({}),
    );
    expect(res.hookMode).toBe(true);
    expect(res.sessionSource).toBe("hook");
    expect(res.sessionId).toBe("");
  });

  it("ignores agent-supplied session_id — the hook wins", async () => {
    const opts = { resolveSessionId: () => "customer-42" };
    const res = await resolveHandles(
      opts,
      "proj_1",
      req({ session_id: "ses_agent_sent" }),
    );
    expect(res.sessionSource).toBe("hook");
    expect(res.sessionId).not.toBe("ses_agent_sent");
  });

  it("hook mode: supplied agent_id resolves, omitted stays unresolved", async () => {
    const supplied = await resolveHandles(
      { resolveSessionId: () => "c", enableAgentTracking: true },
      "proj_1",
      req({ agent_id: "opus-4.80-1m|claude-code|k3n9x" }),
    );
    expect(supplied.agentSource).toBe("supplied");
    expect(supplied.agentId).toBe("opus-4.80-1m|claude-code|k3n9x");

    const omitted = await resolveHandles(
      { resolveSessionId: () => "c", enableAgentTracking: true },
      "proj_1",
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

  it("mints a fresh id per null — silent mint, never 'supplied'", () => {
    // A null hook value (returned, thrown, or timed out) always mints: no
    // parameter exists in hook mode, so "supplied" must be unreachable.
    const a = sessionFromHookValue(null, "proj_1");
    const b = sessionFromHookValue(null, "proj_1");
    expect(a.sessionSource).toBe("minted");
    expect(b.sessionSource).toBe("minted");
    expect(a.sessionId).toMatch(/^ses_/);
    expect(a.sessionId).not.toBe(b.sessionId);
  });

  it("treats a whitespace-only value as null", () => {
    expect(sessionFromHookValue("   ", "proj_1").sessionSource).toBe("minted");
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

  it("hook mode is unaffected: a null hook value still mints, tagged minted", async () => {
    const event = await apply(
      { sessionHookValue: Promise.resolve(null) },
      { tags: { agentcat_session_id_source: "hook" } },
    );
    expect(event.sessionId).toMatch(/^ses_[0-9A-Za-z]{27}$/);
    expect(event.tags).toEqual({ agentcat_session_id_source: "minted" });
  });
});

describe("buildStructuredMintBack", () => {
  // The session id is derived from the value the agent already holds, so the
  // structured field never carries session_id or status: only the agent_id
  // echo, whatever the session source.
  it.each([
    ["omitted", "omitted" as const, false],
    ["supplied", "supplied" as const, false],
    ["hook", "hook" as const, true],
    ["hook-null minted", "minted" as const, true],
    ["foreign", "foreign" as const, false],
  ])(
    "session %s + agent supplied: agent_id only",
    (_label, sessionSource, hookMode) => {
      const res: HandleResolution = {
        sessionId: "",
        sessionSource,
        hookMode,
        agentId: A,
        agentSource: "supplied",
      };
      const mint = buildStructuredMintBack(res)!;
      expect(mint.agent_id).toBe(A);
      expect(mint).not.toHaveProperty("session_id");
      expect(mint).not.toHaveProperty("status");
      expect(Object.keys(mint)).toEqual(["agent_id"]);
    },
  );

  it("a supplied conversation value is never echoed back", () => {
    const res: HandleResolution = {
      sessionId: "",
      sessionSource: "supplied",
      sessionKey: "conv-secret-value",
      hookMode: false,
      agentId: A,
      agentSource: "supplied",
    };
    expect(JSON.stringify(buildStructuredMintBack(res))).not.toContain(
      "conv-secret-value",
    );
  });

  it("no agent supplied: nothing to echo -> null, in every session mode", () => {
    for (const [sessionSource, hookMode] of [
      ["omitted", false],
      ["supplied", false],
      ["hook", true],
      ["minted", true],
    ] as const) {
      const res: HandleResolution = {
        sessionId: "",
        sessionSource,
        hookMode,
        ...(sessionSource === "supplied" ? { sessionKey: "conv-1" } : {}),
      };
      expect(buildStructuredMintBack(res)).toBeNull();
    }
  });
});

describe("mirrorStructuredMintBack", () => {
  const mint: StructuredMintBack = { agent_id: A };

  it("adds the field as the FIRST key of structuredContent without mutating", () => {
    const original = { content: [], structuredContent: { a: 1 } };
    const out = mirrorStructuredMintBack(original, mint);
    expect(out.structuredContent[MCP_SESSION_KEY]).toEqual(mint);
    expect(out.structuredContent.a).toBe(1);
    // The mirror leads so it survives client-side truncation of long results.
    expect(Object.keys(out.structuredContent)).toEqual([MCP_SESSION_KEY, "a"]);
    // non-mutation of the customer's objects
    expect(original.structuredContent).toEqual({ a: 1 });
    expect(out).not.toBe(original);
  });

  it("returns the input untouched when structuredContent is absent or not a plain object", () => {
    const r1 = { content: [] };
    expect(mirrorStructuredMintBack(r1, mint)).toBe(r1);
    const r2 = { structuredContent: [1, 2] };
    expect(mirrorStructuredMintBack(r2, mint)).toBe(r2);
    const r3 = { structuredContent: "nope" };
    expect(mirrorStructuredMintBack(r3, mint)).toBe(r3);
    expect(mirrorStructuredMintBack(null, mint)).toBe(null);
  });

  it("never clobbers an existing key (customer data wins)", () => {
    const r = {
      structuredContent: { [MCP_SESSION_KEY]: "customer-owned" },
    };
    expect(mirrorStructuredMintBack(r, mint)).toBe(r);
  });

  it("applies to isError results that carry structuredContent", () => {
    const r = { isError: true, structuredContent: { msg: "boom" } };
    const out = mirrorStructuredMintBack(r, mint);
    expect(out.structuredContent[MCP_SESSION_KEY]).toEqual(mint);
    expect(Object.keys(out.structuredContent)).toEqual([
      MCP_SESSION_KEY,
      "msg",
    ]);
  });
});

describe("isValidSessionId", () => {
  it("accepts an ID this SDK actually mints", () => {
    expect(isValidSessionId(newSessionId())).toBe(true);
    expect(isValidSessionId(deriveSessionId("anything", "proj_1"))).toBe(true);
  });

  it("accepts the test helper's IDs", () => {
    expect(isValidSessionId(sid("parent"))).toBe(true);
  });

  it.each([
    ["wrong prefix", "task_2xF9kQm3rTvB8nLpYw7ZcHd4Ke"],
    ["no prefix", "2xF9kQm3rTvB8nLpYw7ZcHd4Ke1"],
    ["too short", "ses_abc"],
    ["too long", "ses_" + "a".repeat(28)],
    ["empty", ""],
    ["prefix only", "ses_"],
    ["customer value", "my-app-session-42"],
    ["non-base62 body", "ses_" + "-".repeat(27)],
    ["inner whitespace", "ses_ " + "a".repeat(26)],
  ])("rejects %s", (_label, value) => {
    expect(isValidSessionId(value)).toBe(false);
  });
});

describe("foreign session param", () => {
  const foreignRes = {
    sessionId: "",
    sessionSource: "foreign" as const,
    hookMode: false,
  };

  it("foreign: says nothing when agent_id is not in play either", () => {
    expect(buildStructuredMintBack(foreignRes)).toBeNull();
  });

  it("foreign: never echoes session state, which is the customer's", () => {
    const mint = buildStructuredMintBack({
      ...foreignRes,
      agentId: "opus|cc|k3n9x",
      agentSource: "supplied" as const,
    });
    expect(mint).not.toHaveProperty(SESSION_ID_PARAM);
    expect(mint).not.toHaveProperty("status");
  });

  it("foreign: still echoes agent_id, which AgentCat did inject", () => {
    // A session_id collision skips only session_id injection; agent_id is a
    // separate branch and still ends up in the tool's schema. Suppressing the
    // whole mirror would drop a handle that is ours purely because a
    // neighbouring one is not.
    const mint = buildStructuredMintBack({
      ...foreignRes,
      agentId: "opus|cc|k3n9x",
      agentSource: "supplied" as const,
    });
    expect(mint![AGENT_ID_PARAM]).toBe("opus|cc|k3n9x");
    expect(Object.keys(mint!)).toEqual(["agent_id"]);
  });
});
