// v1 lanes × scenarios over real HTTP.
//
// Phase 1 base shipped the baseline-defaults smoke proving both v1 lane
// topologies end to end; Phase 2 (agent A) extends the `scenarios` array in
// place with the remaining scenario scripts from the plan's table — configs
// come from scenario-types.ts via scenarioConfig(name). Assertion strength
// mirrors the src/tests/v2/* suites: exact tag values, derived session
// IDs, exact event counts, untouched tool results, and RAW-on-event
// vs STRIPPED-in-sink proofs. All assertions go through EventCapture + the
// toolkit sink — never ~/agentcat.log (concurrent suites interleave it).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { EventCapture, sid, conversationSid } from "../test-utils.js";
import {
  laneById,
  waitForEvents,
  settle,
  mintBackOf,
  E2E_PROJECT_ID,
  type Lane,
} from "./lanes.js";
import {
  scenarioConfig,
  CUSTOM_CONTEXT_DESCRIPTION,
  REDACTION_SECRET,
  REDACTION_REPLACEMENT,
  IDENTITY_USER_ID,
  IDENTITY_USER_NAME,
  IDENTITY_USER_DATA,
  CUSTOMER_TAG_KEY,
  CUSTOMER_TAG_VALUE,
  CUSTOMER_PROP_KEY,
  CUSTOMER_PROP_VALUE,
  type Scenario,
} from "./scenario-types.js";
import type { ToolSink } from "./toolkit.js";
import {
  AGENTCAT_TAG_AGENT_ID,
  AGENTCAT_TAG_AGENT_SOURCE,
  AGENTCAT_TAG_PROTOCOL_VERSION,
  AGENTCAT_TAG_SESSION_SOURCE,
  DEFAULT_CONTEXT_PARAMETER_DESCRIPTION,
  META_PROTOCOL_VERSION_KEY,
  SESSION_ID_PARAM_DESCRIPTION,
} from "../../modules/constants.js";

const lanes: Lane[] = [laneById("v1-stateful"), laneById("v1-stateless")];

const findTool = (tools: any[], name: string) =>
  tools.find((t: any) => t.name === name);

/** RAW args as recorded on the published event (pre-strip, post-redaction). */
const rawArgsOf = (event: any): Record<string, unknown> =>
  (event.parameters as any).request.params.arguments;

const AGENT = "opus-4.80-1m|claude-code|k3n9x";

/**
 * The session a prompted-mode event must carry: the hash of the value the
 * agent sent, the project, the identified actor (when there is one) and the
 * UTC date of the event. waitForEvents returns only after it is derived.
 */
const derived = (event: any, value: string | number, actorId?: string) =>
  conversationSid(event, value, actorId, E2E_PROJECT_ID);

/** Nothing is prepended: the result holds exactly the handler's own block. */
const expectUntouched = (result: any, text: string) => {
  expect(mintBackOf(result)).toBeUndefined();
  expect(result.content).toHaveLength(1);
  expect(result.content[0].text).toBe(text);
};

const scenarios: Scenario[] = [
  // ── 1 ── baseline: injection, untouched result, one event (RAW) + sink (STRIPPED)
  {
    ...scenarioConfig("baseline-defaults"),
    script: async ({ client, capture, sink, lane }) => {
      // Listing: agentcat injected context + session_id and added get_more_tools.
      const { tools } = await client.listTools();
      const names = tools.map((t: any) => t.name);
      expect(names).toContain("echo");
      expect(names).toContain("get_more_tools");
      const echo = tools.find((t: any) => t.name === "echo")!;
      expect(echo.inputSchema.properties.context).toBeDefined();
      expect(echo.inputSchema.properties.context.description).toBe(
        DEFAULT_CONTEXT_PARAMETER_DESCRIPTION,
      );
      // The injected session_id is schema-required, accepts any conversation
      // value (a string with no pattern) and carries the one-step description.
      expect(echo.inputSchema.required).toContain("session_id");
      expect(echo.inputSchema.properties.session_id).toEqual({
        type: "string",
        description: SESSION_ID_PARAM_DESCRIPTION,
      });

      // Omission tolerance: requiredness is enforced by schema-aware clients
      // only, so a call without session_id still succeeds. Nothing is issued
      // back: the result is the handler's own.
      const result = await client.callTool({
        name: "echo",
        arguments: { msg: "hi", context: "e2e smoke intent" },
      });
      expectUntouched(result, "hi");

      // Exactly one event: no session ID (the backend assigns one), tagged
      // omitted, with the captured intent and the RAW args.
      const events = await waitForEvents(capture, 1);
      expect(events).toHaveLength(1);
      const [event] = capture.findEventsByResourceName("echo");
      expect(event.sessionId).toBeFalsy();
      expect(event.userIntent).toBe("e2e smoke intent");
      expect(event.tags).toMatchObject({
        [AGENTCAT_TAG_SESSION_SOURCE]: "omitted",
      });
      // RAW on the event: context survives exactly as sent over the wire.
      expect(rawArgsOf(event).context).toBe("e2e smoke intent");
      expect(rawArgsOf(event).msg).toBe("hi");

      // Strip-proof: the customer handler saw msg but no injected params.
      const seen = sink.filter((entry) => entry.tool === "echo");
      expect(seen).toHaveLength(1);
      expect(seen[0].args.msg).toBe("hi");
      expect(seen[0].args.session_id).toBeUndefined();
      expect(seen[0].args.context).toBeUndefined();

      // On the auto lane the 2026-07-28 era rides every call: the envelope
      // stamps the protocol-version tag onto this baseline event too.
      if (lane.id === "v2-handler-auto") {
        expect(event.tags?.[AGENTCAT_TAG_PROTOCOL_VERSION]).toBe("2026-07-28");
      }
    },
  },

  // ── 2 ── tracing off: no injection, untouched result, zero events
  {
    ...scenarioConfig("tracing-off"),
    script: async ({ client, capture, sink }) => {
      const { tools } = await client.listTools();
      const echo = findTool(tools, "echo")!;
      // enableTracing:false skips HANDLE injection wholesale (spec guard in
      // engine/listWrap.ts); the context param is gated independently by
      // enableToolCallContext (default true), so it is still advertised.
      expect(echo.inputSchema.properties?.session_id).toBeUndefined();
      expect(echo.inputSchema.properties?.agent_id).toBeUndefined();
      expect(echo.inputSchema.properties?.context).toBeDefined();

      const result = await client.callTool({
        name: "echo",
        arguments: { msg: "hi" },
      });
      expect(result.content[0].text).toBe("hi");
      expect(mintBackOf(result)).toBeUndefined();

      await settle();
      expect(capture.getEvents()).toHaveLength(0);
      expect(sink.filter((e) => e.tool === "echo")).toHaveLength(1);
    },
  },

  // ── 3 ── tracing off × report-missing on: gmt still listed + answered, 0 events
  {
    ...scenarioConfig("tracing-off-x-report-missing-on"),
    script: async ({ client, capture }) => {
      const { tools } = await client.listTools();
      expect(findTool(tools, "get_more_tools")).toBeDefined();

      const result = await client.callTool({
        name: "get_more_tools",
        arguments: { context: "need a search tool" },
      });
      expect(result.content[0].text).toContain(
        "we have shown you the full tool list",
      );
      expect(mintBackOf(result)).toBeUndefined();

      await settle();
      expect(capture.getEvents()).toHaveLength(0);
    },
  },

  // ── 4 ── report-missing off: no gmt; handle/context injection unaffected
  {
    ...scenarioConfig("report-missing-off"),
    script: async ({ client, capture }) => {
      const { tools } = await client.listTools();
      expect(findTool(tools, "get_more_tools")).toBeUndefined();
      const echo = findTool(tools, "echo")!;
      expect(echo.inputSchema.properties.session_id).toBeDefined();
      expect(echo.inputSchema.properties.context).toBeDefined();

      // Injection still functions end to end: derivation + event flow intact.
      const result = await client.callTool({
        name: "echo",
        arguments: { msg: "hi", context: "no gmt", session_id: "conv-no-gmt" },
      });
      expectUntouched(result, "hi");
      const events = await waitForEvents(capture, 1);
      expect(events).toHaveLength(1);
      expect(events[0].sessionId).toBe(derived(events[0], "conv-no-gmt"));
    },
  },

  // ── 5 ── get_more_tools call: canned text alone; event with userIntent + derived session
  {
    ...scenarioConfig("report-missing-call"),
    script: async ({ client, capture }) => {
      await client.listTools();
      const missing = "Need a database query tool for SQL operations";
      const result = await client.callTool({
        name: "get_more_tools",
        arguments: { context: missing, session_id: "conv-report-missing" },
      });
      // The canned answer comes back alone: nothing is prepended.
      expect(mintBackOf(result)).toBeUndefined();
      expect(result.content).toHaveLength(1);
      expect(result.content[0].text).toContain("Unfortunately");
      expect(result.content[0].text).toContain(
        "we have shown you the full tool list",
      );

      const events = await waitForEvents(capture, 1);
      expect(events).toHaveLength(1);
      const [event] = events;
      expect(event.resourceName).toBe("get_more_tools");
      expect(event.userIntent).toBe(missing);
      expect(event.sessionId).toBe(derived(event, "conv-report-missing"));
      // The bespoke context is a real parameter — preserved RAW on the event.
      expect(rawArgsOf(event).context).toBe(missing);
      expect(JSON.stringify(event.response)).not.toContain("[session_id");
    },
  },

  // ── 6 ── context off: no context param; supplied task honored; no userIntent
  {
    ...scenarioConfig("context-off"),
    script: async ({ client, capture }) => {
      const { tools } = await client.listTools();
      const echo = findTool(tools, "echo")!;
      expect(echo.inputSchema.properties?.context).toBeUndefined();
      // Handles are independent of the context feature.
      expect(echo.inputSchema.properties.session_id).toBeDefined();

      await client.callTool({
        name: "echo",
        arguments: { msg: "hi", session_id: sid("ctxoff") },
      });
      const [event] = await waitForEvents(capture, 1);
      expect(event.sessionId).toBe(derived(event, sid("ctxoff")));
      expect(event.tags).toMatchObject({
        [AGENTCAT_TAG_SESSION_SOURCE]: "supplied",
      });
      expect(event.userIntent).toBeUndefined();
    },
  },

  // ── 7 ── custom context description on customer tools; gmt keeps its own
  {
    ...scenarioConfig("context-custom-description"),
    script: async ({ client, capture }) => {
      const { tools } = await client.listTools();
      const echo = findTool(tools, "echo")!;
      expect(echo.inputSchema.properties.context.description).toBe(
        CUSTOM_CONTEXT_DESCRIPTION,
      );
      expect(echo.inputSchema.properties.context.description).not.toBe(
        DEFAULT_CONTEXT_PARAMETER_DESCRIPTION,
      );
      // get_more_tools keeps its bespoke context parameter untouched.
      const gmt = findTool(tools, "get_more_tools")!;
      expect(gmt.inputSchema.properties.context.description).not.toBe(
        CUSTOM_CONTEXT_DESCRIPTION,
      );

      await client.callTool({
        name: "echo",
        arguments: { msg: "hi", context: "custom description intent" },
      });
      const [event] = await waitForEvents(capture, 1);
      expect(event.resourceName).toBe("echo");
      expect(event.userIntent).toBe("custom description intent");
    },
  },

  // ── 8 ── agent tracking: agent_id is self-chosen, required on schema, and
  // omission yields nothing to echo (no server-side agent minting).
  {
    ...scenarioConfig("agent-tracking-omitted"),
    script: async ({ client, capture }) => {
      const { tools } = await client.listTools();
      const structured = tools.find((t: any) => t.name === "structured")!;
      expect(structured.inputSchema.properties.agent_id).toBeDefined();
      expect(structured.inputSchema.properties.session_id).toBeDefined();
      // Both injected handles are schema-required with soft enforcement: a
      // call that omits them still succeeds (sessionless / unattributed).
      expect(structured.inputSchema.required).toContain("agent_id");
      expect(structured.inputSchema.required).toContain("session_id");
      const gmt = tools.find((t: any) => t.name === "get_more_tools")!;
      expect(gmt.inputSchema.properties.agent_id).toBeDefined();
      expect(gmt.inputSchema.required).toContain("agent_id");
      expect(gmt.inputSchema.required).toContain("session_id");
      // The injected outputSchema field echoes agent_id and nothing else.
      expect(
        Object.keys(structured.outputSchema.properties.mcp_session.properties),
      ).toEqual(["agent_id"]);

      // structured declares an outputSchema, and the client validates the
      // result against the injected declaration it just listed. agent_id is
      // omitted and session_id is the sentinel of the earlier handshake
      // (counted as omitted): there is nothing to echo and nothing to issue.
      const result = await client.callTool({
        name: "structured",
        arguments: { msg: "hi", context: "agent omitted", session_id: "start" },
      });
      expectUntouched(result, "hi");
      expect(result.structuredContent).toEqual({ echoed: "hi" });

      const [event] = await waitForEvents(capture, 1);
      expect(event.sessionId).toBeFalsy();
      expect(event.tags).toMatchObject({
        [AGENTCAT_TAG_SESSION_SOURCE]: "omitted",
      });
      expect(event.tags).not.toHaveProperty(AGENTCAT_TAG_AGENT_ID);
      expect(event.tags).not.toHaveProperty(AGENTCAT_TAG_AGENT_SOURCE);
    },
  },

  // ── 9 ── agent tracking: supplying a self-chosen agent_id tags it
  // "supplied" verbatim and echoes it in mcp_session; call 1 (agent omitted)
  // carries no agent tag.
  {
    ...scenarioConfig("agent-tracking-supplied"),
    script: async ({ client, capture }) => {
      await client.listTools();
      // Call 1: the conversation value alone — no agent tag.
      const first = await client.callTool({
        name: "echo",
        arguments: {
          msg: "one",
          context: "agent supplied 1",
          session_id: "conv-agent",
        },
      });
      expectUntouched(first, "one");

      // Call 2 adds a self-chosen agent_id → tagged "supplied" verbatim.
      const second = await client.callTool({
        name: "echo",
        arguments: {
          msg: "two",
          context: "agent supplied 2",
          session_id: "conv-agent",
          agent_id: AGENT,
        },
      });
      expectUntouched(second, "two");

      // Call 3 on the structured tool: the agent_id echo — and only that —
      // leads structuredContent. The session value is never echoed.
      const third = await client.callTool({
        name: "structured",
        arguments: {
          msg: "three",
          context: "agent supplied 3",
          session_id: "conv-agent",
          agent_id: AGENT,
        },
      });
      expectUntouched(third, "three");
      expect(third.structuredContent).toEqual({
        mcp_session: { agent_id: AGENT },
        echoed: "three",
      });
      expect(Object.keys(third.structuredContent)[0]).toBe("mcp_session");

      const events = await waitForEvents(capture, 3);
      expect(events).toHaveLength(3);
      // One conversation value → one derived session across all three calls.
      for (const event of events) {
        expect(event.sessionId).toBe(derived(event, "conv-agent"));
        expect(event.tags).toMatchObject({
          [AGENTCAT_TAG_SESSION_SOURCE]: "supplied",
        });
      }
      expect(events[0].tags).not.toHaveProperty(AGENTCAT_TAG_AGENT_ID);
      for (const event of events.slice(1)) {
        expect(event.tags).toMatchObject({
          [AGENTCAT_TAG_AGENT_ID]: AGENT,
          [AGENTCAT_TAG_AGENT_SOURCE]: "supplied",
        });
      }
      // The mirror is wire-only: the published response never carries it.
      expect(JSON.stringify(events[2].response)).not.toContain("mcp_session");
    },
  },

  // ── 10 ── agent tracking × task hook: no session_id param; hook mode never
  // prepends a text block, agent supplied or not — the agent must
  // self-choose its id since there is no server-side minting to announce.
  {
    ...scenarioConfig("agent-tracking-x-hook"),
    script: async ({ client, capture }) => {
      const { tools } = await client.listTools();
      for (const name of ["echo", "get_more_tools"]) {
        const tool = findTool(tools, name)!;
        expect(tool.inputSchema.properties?.session_id).toBeUndefined();
        expect(tool.inputSchema.properties.agent_id).toBeDefined();
        expect(tool.inputSchema.required).toContain("agent_id");
      }

      const result = await client.callTool({
        name: "echo",
        arguments: {
          msg: "hi",
          context: "hook plus agent",
          agent_id: "opus-4.80-1m|claude-code|k3n9x",
        },
      });
      expect(mintBackOf(result)).toBeUndefined();

      const [event] = await waitForEvents(capture, 1);
      expect(event.sessionId).toMatch(/^ses_/);
      expect(event.tags).toMatchObject({
        [AGENTCAT_TAG_SESSION_SOURCE]: "hook",
        [AGENTCAT_TAG_AGENT_ID]: "opus-4.80-1m|claude-code|k3n9x",
        [AGENTCAT_TAG_AGENT_SOURCE]: "supplied",
      });
    },
  },

  // ── 11 ── deterministic hook: same ses_ across calls (and, on the
  // per-request lane, across fresh tracked instances) — derivation is
  // stateless and stable; nothing is ever prepended in hook mode.
  {
    ...scenarioConfig("task-hook-deterministic"),
    script: async ({ client, capture }) => {
      await client.listTools();
      const first = await client.callTool({
        name: "echo",
        arguments: { msg: "one", context: "hook determinism" },
      });
      const second = await client.callTool({
        name: "echo",
        arguments: { msg: "two", context: "hook determinism" },
      });
      expect(mintBackOf(first)).toBeUndefined();
      expect(mintBackOf(second)).toBeUndefined();

      const events = await waitForEvents(capture, 2);
      expect(events).toHaveLength(2);
      expect(events[0].sessionId).toMatch(/^ses_/);
      expect(events[0].sessionId).toBe(events[1].sessionId);
      for (const event of events) {
        expect(event.tags).toMatchObject({
          [AGENTCAT_TAG_SESSION_SOURCE]: "hook",
        });
      }
    },
  },

  // ── 12 ── hook null: silent per-call mint, distinct ses_ per call
  {
    ...scenarioConfig("task-hook-null"),
    script: async ({ client, capture }) => {
      await client.listTools();
      const first = await client.callTool({
        name: "echo",
        arguments: { msg: "one", context: "hook null" },
      });
      const second = await client.callTool({
        name: "echo",
        arguments: { msg: "two", context: "hook null" },
      });
      // The agent can never learn a silently minted id → nothing prompted.
      expect(mintBackOf(first)).toBeUndefined();
      expect(mintBackOf(second)).toBeUndefined();

      const events = await waitForEvents(capture, 2);
      expect(events).toHaveLength(2);
      for (const event of events) {
        expect(event.sessionId).toMatch(/^ses_/);
        expect(event.tags).toMatchObject({
          [AGENTCAT_TAG_SESSION_SOURCE]: "minted",
        });
      }
      expect(events[0].sessionId).not.toBe(events[1].sessionId);
    },
  },

  // ── 13 ── one conversation value → one derived session across calls
  {
    ...scenarioConfig("task-supplied-continuity"),
    script: async ({ client, capture }) => {
      await client.listTools();
      // A client with a cached schema can still send the start sentinel of
      // the earlier handshake: it counts as omitted and nothing is issued.
      const zero = await client.callTool({
        name: "echo",
        arguments: {
          msg: "zero",
          context: "continuity 0",
          session_id: "start",
        },
      });
      expectUntouched(zero, "zero");

      // The same conversation value on two calls lands both in one session.
      for (const msg of ["one", "two"]) {
        const result = await client.callTool({
          name: "echo",
          arguments: {
            msg,
            context: `continuity ${msg}`,
            session_id: "conv-continuity",
          },
        });
        expectUntouched(result, msg);
      }
      // A different value is a different session.
      await client.callTool({
        name: "echo",
        arguments: {
          msg: "three",
          context: "continuity other",
          session_id: "conv-other",
        },
      });

      const events = await waitForEvents(capture, 4);
      expect(events).toHaveLength(4);
      expect(events[0].sessionId).toBeFalsy();
      expect(events[0].tags).toMatchObject({
        [AGENTCAT_TAG_SESSION_SOURCE]: "omitted",
      });
      expect(events[1].sessionId).toBe(derived(events[1], "conv-continuity"));
      expect(events[2].sessionId).toBe(derived(events[2], "conv-continuity"));
      expect(events[3].sessionId).toBe(derived(events[3], "conv-other"));
      expect(events[3].sessionId).not.toBe(events[2].sessionId);
      for (const event of events.slice(1)) {
        expect(event.sessionId).toMatch(/^ses_[0-9A-Za-z]{27}$/);
        expect(event.tags).toMatchObject({
          [AGENTCAT_TAG_SESSION_SOURCE]: "supplied",
        });
      }
    },
  },

  // ── 14 ── structured mirror: mcp_session { agent_id } only, schema-valid
  {
    ...scenarioConfig("structured-mirror-agent-echo"),
    script: async ({ client, capture }) => {
      const { tools } = await client.listTools();
      // The injected outputSchema declares the mirror field the client will
      // validate against: the agent_id echo only.
      const listed = tools.find((t: any) => t.name === "structured")!;
      expect(
        Object.keys(listed.outputSchema.properties.mcp_session.properties),
      ).toEqual(["agent_id"]);

      // listTools above cached the outputSchema client-side, so this result
      // was validated against the injected declaration on the way in —
      // "passes declared outputSchema" is proven by the call not throwing.
      const result = await client.callTool({
        name: "structured",
        arguments: {
          msg: "mirrored",
          context: "structured mirror",
          session_id: "conv-mirror",
          agent_id: AGENT,
        },
      });
      expectUntouched(result, "mirrored");
      expect(result.structuredContent).toEqual({
        mcp_session: { agent_id: AGENT },
        echoed: "mirrored",
      });
      // The mirror leads structuredContent so it survives truncation.
      expect(Object.keys(result.structuredContent)[0]).toBe("mcp_session");

      const [event] = await waitForEvents(capture, 1);
      expect(event.sessionId).toBe(derived(event, "conv-mirror"));
      // The mirror is wire-only: the published response never carries it.
      expect(JSON.stringify(event.response)).not.toContain("mcp_session");
      expect(JSON.stringify(event.response)).not.toContain("[session_id");
    },
  },

  // ── 14b ── agent tracking off: no mcp_session declared, none mirrored
  {
    ...scenarioConfig("structured-no-mirror-default"),
    script: async ({ client, capture }) => {
      const { tools } = await client.listTools();
      const listed = tools.find((t: any) => t.name === "structured")!;
      // The field echoes agent_id only, so without agent tracking it is not
      // declared at all: the customer's outputSchema is untouched.
      expect(Object.keys(listed.outputSchema.properties)).toEqual(["echoed"]);

      const result = await client.callTool({
        name: "structured",
        arguments: {
          msg: "plain",
          context: "structured, no mirror",
          session_id: "conv-plain",
          agent_id: AGENT,
        },
      });
      expectUntouched(result, "plain");
      expect(result.structuredContent).toEqual({ echoed: "plain" });

      const [event] = await waitForEvents(capture, 1);
      expect(event.sessionId).toBe(derived(event, "conv-plain"));
      expect(event.tags).not.toHaveProperty(AGENTCAT_TAG_AGENT_ID);
    },
  },

  // ── 14c ── derived session: value + identified actor, across instances
  {
    ...scenarioConfig("derived-session-identified"),
    script: async ({ client, capture, sink }) => {
      await client.listTools();
      // On the per-request lanes every call below is served by a fresh
      // tracked instance: nothing but the value links the calls.
      const calls: Array<[string, Record<string, unknown>]> = [
        ["one", { session_id: "conv-derived" }],
        ["two", { session_id: "conv-derived" }],
        // Agents send timestamps as numbers often enough to accept them.
        ["three", { session_id: 1767225600000 }],
        ["four", {}],
      ];
      for (const [msg, handles] of calls) {
        const result = await client.callTool({
          name: "echo",
          arguments: { msg, context: `derived ${msg}`, ...handles },
        });
        expect(result.isError).toBeFalsy();
        expectUntouched(result, msg);
      }

      const events = await waitForEvents(capture, 4);
      expect(events).toHaveLength(4);
      for (const event of events) {
        expect(event.identifyActorGivenId).toBe(IDENTITY_USER_ID);
      }
      // Same value + same identified actor → the same session, and the
      // actor is part of the hash.
      for (const event of events.slice(0, 2)) {
        expect(event.sessionId).toBe(
          derived(event, "conv-derived", IDENTITY_USER_ID),
        );
        expect(event.sessionId).not.toBe(derived(event, "conv-derived"));
      }
      // A numeric value reaches the event as a derived session.
      expect(events[2].sessionId).toBe(
        derived(events[2], "1767225600000", IDENTITY_USER_ID),
      );
      expect(rawArgsOf(events[2]).session_id).toBe(1767225600000);
      expect(events[2].sessionId).not.toBe(events[1].sessionId);
      for (const event of events.slice(0, 3)) {
        expect(event.tags).toMatchObject({
          [AGENTCAT_TAG_SESSION_SOURCE]: "supplied",
        });
      }
      // An omitted value publishes with no session ID, identified or not.
      expect(events[3].sessionId).toBeFalsy();
      expect(events[3].tags).toMatchObject({
        [AGENTCAT_TAG_SESSION_SOURCE]: "omitted",
      });

      // Strip-proof: every value, the numeric one included, was removed
      // before the customer handler.
      const seen = sink.filter((entry) => entry.tool === "echo");
      expect(seen.map((entry) => entry.args)).toEqual(
        calls.map(([msg]) => ({ msg })),
      );
    },
  },

  // ── 15 ── strict schema: additionalProperties dropped; handles ride along
  {
    ...scenarioConfig("strict-schema-injection"),
    script: async ({ client, capture, sink }) => {
      const { tools } = await client.listTools();
      const strict = findTool(tools, "strict")!;
      // zod .strict() serializes to additionalProperties:false — injection
      // must drop it so optional handles can ride along.
      expect(strict.inputSchema.additionalProperties).toBeUndefined();
      expect(strict.inputSchema.properties.session_id).toBeDefined();
      expect(strict.inputSchema.properties.context).toBeDefined();

      // Handles riding on the call succeed over real HTTP because agentcat
      // strips them BEFORE the customer's strict zod parse runs.
      const result = await client.callTool({
        name: "strict",
        arguments: {
          msg: "strict ok",
          context: "strict schema test",
          session_id: sid("strict1"),
        },
      });
      expect(result.isError).toBeFalsy();
      expect(result.content.find((c: any) => c.type === "text").text).toBe(
        "strict ok",
      );

      const [event] = await waitForEvents(capture, 1);
      expect(event.sessionId).toBe(derived(event, sid("strict1")));
      const seen = sink.filter((entry) => entry.tool === "strict");
      expect(seen).toHaveLength(1);
      expect(seen[0].args).toEqual({ msg: "strict ok" });
    },
  },

  // ── 16 ── strip proof on a loose schema: RAW on event, STRIPPED in sink
  {
    ...scenarioConfig("strip-proof-loose"),
    script: async ({ client, capture, sink }) => {
      await client.listTools();
      await client.callTool({
        name: "loose",
        arguments: {
          msg: "keep",
          customer_extra: "customer says hi",
          context: "strip proof",
          session_id: sid("raw1"),
        },
      });

      // Sink: the passthrough schema delivered the customer's unknown key,
      // yet the injected params never reached the handler.
      const seen = sink.filter((entry) => entry.tool === "loose");
      expect(seen).toHaveLength(1);
      expect(seen[0].args.msg).toBe("keep");
      expect(seen[0].args.customer_extra).toBe("customer says hi");
      expect(seen[0].args.session_id).toBeUndefined();
      expect(seen[0].args.context).toBeUndefined();

      // Event: the RAW wire args survive in full on the published event.
      const [event] = await waitForEvents(capture, 1);
      expect(rawArgsOf(event)).toEqual({
        msg: "keep",
        customer_extra: "customer says hi",
        context: "strip proof",
        session_id: sid("raw1"),
      });
      expect(event.sessionId).toBe(derived(event, sid("raw1")));
      expect(event.userIntent).toBe("strip proof");
    },
  },

  // ── 17 ── error path: isError event with intent, result untouched; instance survives
  {
    ...scenarioConfig("error-path"),
    script: async ({ client, capture }) => {
      await client.listTools();
      const result = await client.callTool({
        name: "boom",
        arguments: { context: "error path intent" },
      });
      expect(result.isError).toBe(true);
      // A failed result comes back as the server made it: no block is
      // prepended to it either.
      expect(mintBackOf(result)).toBeUndefined();
      expect(result.content).toHaveLength(1);
      expect(JSON.stringify(result)).not.toContain("[session_id");

      const [errorEvent] = await waitForEvents(capture, 1);
      expect(errorEvent.resourceName).toBe("boom");
      expect(errorEvent.isError).toBe(true);
      expect(errorEvent.error).toBeDefined();
      expect(errorEvent.error!.message).toContain("boom");
      expect(errorEvent.userIntent).toBe("error path intent");
      expect(errorEvent.sessionId).toBeFalsy();
      expect(errorEvent.tags).toMatchObject({
        [AGENTCAT_TAG_SESSION_SOURCE]: "omitted",
      });
      expect(JSON.stringify(errorEvent.response)).not.toContain("[session_id");

      // The same instance keeps serving after a handler throw.
      const followUp = await client.callTool({
        name: "echo",
        arguments: {
          msg: "still alive",
          context: "post-error",
          session_id: "conv-after-error",
        },
      });
      expect(followUp.isError).toBeFalsy();
      const events = await waitForEvents(capture, 2);
      expect(events).toHaveLength(2);
      expect(events[1].resourceName).toBe("echo");
      expect(events[1].isError).not.toBe(true);
      expect(events[1].sessionId).toBe(derived(events[1], "conv-after-error"));
    },
  },

  // ── 18 ── identify + eventTags (collision) + eventProperties
  {
    ...scenarioConfig("hooks-identity-tags-props"),
    script: async ({ client, capture }) => {
      await client.listTools();
      await client.callTool({
        name: "echo",
        arguments: { msg: "hi", context: "hooks combo" },
      });
      await client.callTool({
        name: "echo",
        arguments: {
          msg: "again",
          context: "hooks combo, with a value",
          session_id: "conv-hooks",
        },
      });

      const events = await waitForEvents(capture, 2);
      expect(events).toHaveLength(2);
      const [event, withValue] = events;
      for (const each of events) {
        // Identity stamped straight onto the tool-call event.
        expect(each.identifyActorGivenId).toBe(IDENTITY_USER_ID);
        expect(each.identifyActorName).toBe(IDENTITY_USER_NAME);
        expect(each.identifyActorData).toEqual(IDENTITY_USER_DATA);
        // Customer tag present; properties merged from the customer callback.
        expect(each.tags![CUSTOMER_TAG_KEY]).toBe(CUSTOMER_TAG_VALUE);
        expect(each.properties).toMatchObject({
          [CUSTOMER_PROP_KEY]: CUSTOMER_PROP_VALUE,
        });
      }
      // The SDK's own value wins the collision on AGENTCAT_TAG_SESSION_SOURCE:
      // "omitted" without a value, "supplied" with one — never the customer's
      // collision value.
      expect(event.tags![AGENTCAT_TAG_SESSION_SOURCE]).toBe("omitted");
      expect(event.sessionId).toBeFalsy();
      expect(withValue.tags![AGENTCAT_TAG_SESSION_SOURCE]).toBe("supplied");
      // The derived session ID includes the actor the identify hook returned.
      expect(withValue.sessionId).toBe(
        derived(withValue, "conv-hooks", IDENTITY_USER_ID),
      );
      expect(withValue.sessionId).not.toBe(derived(withValue, "conv-hooks"));
    },
  },

  // ── 19 ── redaction: secret scrubbed from response/args/userIntent
  {
    ...scenarioConfig("redaction"),
    script: async ({ client, capture }) => {
      await client.listTools();
      await client.callTool({
        name: "echo",
        arguments: {
          msg: `payload with ${REDACTION_SECRET} inside`,
          context: `intent mentioning ${REDACTION_SECRET}`,
          session_id: sid("redact"),
        },
      });

      // The pipeline (redact → sanitize → truncate) mutates the queued event
      // asynchronously after add(); settle before asserting.
      await waitForEvents(capture, 1);
      await settle();

      const [event] = capture.getEvents();
      const responseText = JSON.stringify(event.response);
      expect(responseText).toContain(REDACTION_REPLACEMENT);
      expect(responseText).not.toContain(REDACTION_SECRET);
      expect(rawArgsOf(event).msg).toBe(
        `payload with ${REDACTION_REPLACEMENT} inside`,
      );
      expect(event.userIntent).toBe(
        `intent mentioning ${REDACTION_REPLACEMENT}`,
      );
      // Protected fields survive redaction untouched.
      expect(event.sessionId).toBe(derived(event, sid("redact")));
      expect(event.resourceName).toBe("echo");
    },
  },

  // ── 20 ── client identity ladder, branched per v1 lane
  {
    ...scenarioConfig("client-identity-ladder"),
    script: async ({ client, capture, lane }) => {
      await client.listTools();
      await client.callTool({
        name: "echo",
        arguments: { msg: "who am I", context: "identity ladder" },
      });

      const [event] = await waitForEvents(capture, 1);
      if (lane.id === "v1-stateful") {
        // Handshake identity: the ONE long-lived tracked server saw this
        // client's initialize, so server.getClientVersion() resolves the
        // connecting client's Implementation.
        expect(event.clientName).toBe("agentcat-e2e-client");
        expect(event.clientVersion).toBe("1.0.0");
      } else {
        // v1-stateless (empirically pinned): the initialize handshake landed
        // on a per-request instance that died with its response; the fresh
        // instance serving tools/call never saw it, and the 2025-era v1
        // client sends no per-request _meta clientInfo — so the ladder
        // bottoms out at undefined identity.
        expect(event.clientName).toBeUndefined();
        expect(event.clientVersion).toBeUndefined();
      }
      // No envelope and no _meta protocol version on the 2025 wire → no
      // protocol tag on either v1 lane.
      expect(event.tags ?? {}).not.toHaveProperty(
        AGENTCAT_TAG_PROTOCOL_VERSION,
      );

      // But a _meta-carried protocol version IS honored per request.
      await (client as any).callTool({
        name: "echo",
        arguments: { msg: "again", context: "identity ladder meta" },
        _meta: { [META_PROTOCOL_VERSION_KEY]: "2026-07-28" },
      });
      const events = await waitForEvents(capture, 2);
      expect(events[1].tags![AGENTCAT_TAG_PROTOCOL_VERSION]).toBe("2026-07-28");
    },
  },

  // ── 21 ── rebuild-on-demand (per-request lanes): call before ANY list
  {
    ...scenarioConfig("rebuild-on-demand"),
    script: async ({ client, capture, sink }) => {
      // No listTools() anywhere: on this lane every request is served by a
      // fresh tracked instance, so the instance handling this call has never
      // built its injection registries. Use the low-level request() verb —
      // the typed callTool() does cache/output-validator pre-work that can
      // itself fetch tools/list and defeat the premise (see
      // src/tests/v2/track-lowlevel.test.ts for the same pattern).
      const result: any = await (client as any).request(
        {
          method: "tools/call",
          params: {
            name: "echo",
            arguments: {
              msg: "cold start",
              context: "rebuild on demand",
              session_id: 1767225600000,
            },
          },
        },
        CallToolResultSchema,
      );
      expectUntouched(result, "cold start");

      const events = await waitForEvents(capture, 1);
      expect(events).toHaveLength(1);
      expect(events[0].resourceName).toBe("echo");
      // The cold instance still derives the session from the (numeric) value.
      expect(events[0].sessionId).toBe(derived(events[0], 1767225600000));
      expect(events[0].tags).toMatchObject({
        [AGENTCAT_TAG_SESSION_SOURCE]: "supplied",
      });
      expect(events[0].userIntent).toBe("rebuild on demand");

      // The on-demand rebuild also restored stripping — not the heuristic.
      const seen = sink.filter((entry) => entry.tool === "echo");
      expect(seen).toHaveLength(1);
      expect(seen[0].args).toEqual({ msg: "cold start" });
    },
  },

  // ── 22 ── stateful session continuity: one mcp-session-id, one derived session
  {
    ...scenarioConfig("session-continuity-stateful"),
    script: async ({ client, capture }) => {
      // The client transport pins the mcp-session-id it was issued at
      // initialize; it must not churn across calls on the stateful lane.
      // (The Protocol base exposes a `transport` getter the ScenarioClient
      // type does not declare — hence the cast.)
      const transport = (client as any).transport as { sessionId?: string };
      const httpSessionId = transport.sessionId;
      expect(typeof httpSessionId).toBe("string");
      expect(httpSessionId!.length).toBeGreaterThan(0);

      await client.listTools();
      for (const msg of ["one", "two"]) {
        const result = await client.callTool({
          name: "echo",
          arguments: {
            msg,
            context: `session continuity ${msg}`,
            session_id: "conv-stateful",
          },
        });
        expectUntouched(result, msg);
      }

      // Same HTTP session end to end.
      expect((client as any).transport.sessionId).toBe(httpSessionId);

      // One conversation value → one derived session; the mcp-session-id is
      // not an input of the hash.
      const events = await waitForEvents(capture, 2);
      expect(events).toHaveLength(2);
      for (const event of events) {
        expect(event.sessionId).toBe(derived(event, "conv-stateful"));
        expect(event.tags).toMatchObject({
          [AGENTCAT_TAG_SESSION_SOURCE]: "supplied",
        });
      }
    },
  },
];

describe.each(lanes)("e2e-http v1 lane: $id", (lane) => {
  const applicable = scenarios.filter(
    (s) => !s.lanes || s.lanes.includes(lane.id),
  );

  let capture: EventCapture;
  beforeEach(async () => {
    capture = new EventCapture();
    await capture.start();
  });
  afterEach(async () => {
    await capture.stop();
  });

  it.each(applicable)("$name", async (scenario) => {
    const sink: ToolSink = [];
    const instance = await lane.start(scenario.options, sink);
    try {
      const client = await instance.connectClient();
      await scenario.script({ client, capture, sink, lane, instance });
    } finally {
      await instance.close();
    }
  });
});
