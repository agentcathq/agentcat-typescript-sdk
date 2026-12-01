import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod4";
import * as agentcat from "../../index.js";
import { connectClient, mintBackOf } from "./harness.js";
import { EventCapture, sid, conversationSid } from "../test-utils.js";
import { deriveSessionId } from "../../modules/handles.js";
import { AgentCatOptions } from "../../types.js";
import {
  AGENTCAT_TAG_AGENT_ID,
  AGENTCAT_TAG_AGENT_SOURCE,
  AGENTCAT_TAG_SESSION_SOURCE,
} from "../../modules/constants.js";

async function setupHighLevel(trackOptions: AgentCatOptions = {}) {
  const mcp = new McpServer(
    { name: "v2-session-modes", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  const receivedArgs: unknown[] = [];
  mcp.registerTool(
    "echo",
    { description: "Echo", inputSchema: z.object({ msg: z.string() }) },
    async (args: { msg: string }) => {
      receivedArgs.push(args);
      return {
        content: [{ type: "text" as const, text: `echo: ${args.msg}` }],
      };
    },
  );
  agentcat.track(mcp, "proj_test", trackOptions);
  const client = await connectClient(mcp);
  await client.listTools();
  return { mcp, client, receivedArgs };
}

describe("v2 session modes: resolveSessionId hook", () => {
  let capture: EventCapture;
  beforeEach(async () => {
    capture = new EventCapture();
    await capture.start();
  });
  afterEach(async () => {
    await capture.stop();
  });

  it("advertises no session_id param; agent_id stays available", async () => {
    const { client } = await setupHighLevel({
      resolveSessionId: () => "customer-correlation-7",
      enableAgentTracking: true,
    });
    const { tools } = await client.listTools();
    const echo = tools.find((t) => t.name === "echo")!;
    expect((echo.inputSchema as any).properties).not.toHaveProperty(
      "session_id",
    );
    expect((echo.inputSchema as any).properties).toHaveProperty("agent_id");
    expect((echo.inputSchema as any).required).toContain("agent_id");
    // No session_id injection in hook mode → no session_id requiredness.
    expect((echo.inputSchema as any).required ?? []).not.toContain(
      "session_id",
    );
    // get_more_tools follows the same policy — it publishes events too.
    const gmt = tools.find((t) => t.name === "get_more_tools")!;
    expect((gmt.inputSchema as any).properties).not.toHaveProperty(
      "session_id",
    );
    expect((gmt.inputSchema as any).properties).toHaveProperty("agent_id");
    await client.close();
  });

  it("derives a deterministic ses_ id: same hook value + project → same id across calls and instances", async () => {
    const { client } = await setupHighLevel({
      resolveSessionId: () => "customer-correlation-7",
    });
    await client.callTool({
      name: "echo",
      arguments: { msg: "one", context: "hook determinism" },
    });
    await client.callTool({
      name: "echo",
      arguments: { msg: "two", context: "hook determinism" },
    });
    await capture.flush();
    const [first, second] = capture.getEvents();
    expect(first.sessionId).toBe(
      deriveSessionId("customer-correlation-7", "proj_test"),
    );
    expect(first.sessionId).toBe(second.sessionId);
    expect(first.tags).toMatchObject({
      [AGENTCAT_TAG_SESSION_SOURCE]: "hook",
    });
    await client.close();

    // A completely fresh server instance with the same hook value and project
    // resolves the SAME session id — the derivation is stateless and stable.
    const { client: client2 } = await setupHighLevel({
      resolveSessionId: () => "customer-correlation-7",
    });
    await client2.callTool({
      name: "echo",
      arguments: { msg: "three", context: "hook determinism" },
    });
    const third = capture.getEvents()[2];
    expect(third.sessionId).toBe(first.sessionId);
    await client2.close();

    // A different hook value maps to a different task.
    const { client: client3 } = await setupHighLevel({
      resolveSessionId: () => "customer-correlation-8",
    });
    await client3.callTool({
      name: "echo",
      arguments: { msg: "four", context: "hook determinism" },
    });
    const fourth = capture.getEvents()[3];
    expect(fourth.sessionId).toMatch(/^ses_/);
    expect(fourth.sessionId).not.toBe(first.sessionId);
    await client3.close();
  });

  it("emits no mint-back in hook mode; a supplied agent_id is tagged as supplied", async () => {
    const { client } = await setupHighLevel({
      resolveSessionId: () => "customer-correlation-7",
      enableAgentTracking: true,
    });
    const result: any = await client.callTool({
      name: "echo",
      arguments: {
        msg: "hi",
        context: "hook mint-back",
        agent_id: "opus-4.80-1m|claude-code|k3n9x",
      },
    });
    expect(mintBackOf(result)).toBeUndefined();
    const [event] = capture.getEvents();
    expect(event.tags).toMatchObject({
      [AGENTCAT_TAG_AGENT_ID]: "opus-4.80-1m|claude-code|k3n9x",
      [AGENTCAT_TAG_AGENT_SOURCE]: "supplied",
    });
    await client.close();
  });

  it("hook mode + tracking on + omitted agent_id: no mint-back at all, no agent tags", async () => {
    const { client } = await setupHighLevel({
      resolveSessionId: () => "customer-correlation-7",
      enableAgentTracking: true,
    });
    const result: any = await client.callTool({
      name: "echo",
      arguments: { msg: "hi", context: "hook, no agent supplied" },
    });
    expect(mintBackOf(result)).toBeUndefined();
    expect(result.structuredContent).toBeUndefined();
    const [event] = capture.getEvents();
    expect(event.tags).not.toHaveProperty(AGENTCAT_TAG_AGENT_ID);
    expect(event.tags).not.toHaveProperty(AGENTCAT_TAG_AGENT_SOURCE);
    await client.close();
  });

  it("mints silently on hook null: fresh ses_ per call, minted source, no mint-back", async () => {
    const { client } = await setupHighLevel({
      resolveSessionId: () => null,
    });
    const first: any = await client.callTool({
      name: "echo",
      arguments: { msg: "one", context: "hook null" },
    });
    const second: any = await client.callTool({
      name: "echo",
      arguments: { msg: "two", context: "hook null" },
    });
    // The agent can never learn a silently minted id, so nothing is prompted.
    expect(mintBackOf(first)).toBeUndefined();
    expect(mintBackOf(second)).toBeUndefined();

    // Hook-mode minting is finalized in the background pipeline.
    await capture.flush();
    const events = capture.getEvents();
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.sessionId).toMatch(/^ses_/);
      expect(event.tags).toMatchObject({
        [AGENTCAT_TAG_SESSION_SOURCE]: "minted",
      });
    }
    // One single-event task per null return — never a shared session.
    expect(events[0].sessionId).not.toBe(events[1].sessionId);
    await client.close();
  });
});

describe("v2 session modes: supplied vs omitted (no hook)", () => {
  let capture: EventCapture;
  beforeEach(async () => {
    capture = new EventCapture();
    await capture.start();
  });
  afterEach(async () => {
    await capture.stop();
  });

  const ECHO = (msg: string) => [{ type: "text", text: `echo: ${msg}` }];

  // Stateless-style: one brand-new McpServer + client per call, as a
  // deployment that builds a server per request does. Nothing is shared
  // between calls but the project ID and what the agent sends.
  async function callOnFreshServer(
    args: Record<string, unknown>,
    trackOptions: AgentCatOptions = {},
  ) {
    const { client, receivedArgs } = await setupHighLevel(trackOptions);
    const before = capture.getEvents().length;
    const result: any = await client.callTool({
      name: "echo",
      arguments: { msg: "hi", context: "stateless call", ...args },
    });
    await capture.flush();
    const event = capture.getEvents()[before];
    await client.close();
    return { event, result, receivedArgs };
  }

  const identifyAs = (userId: string): AgentCatOptions => ({
    identify: async () => ({ userId }),
  });

  it("tags a supplied session_id as supplied and hashes it, never adopting it; nothing is prepended", async () => {
    const { client } = await setupHighLevel();
    const result: any = await client.callTool({
      name: "echo",
      arguments: {
        msg: "hi",
        context: "supplied task",
        session_id: sid("fixed"),
      },
    });
    expect(mintBackOf(result)).toBeUndefined();
    expect(result.content).toEqual(ECHO("hi"));
    await capture.flush();
    const [event] = capture.getEvents();
    expect(event.sessionId).not.toBe(sid("fixed"));
    expect(event.sessionId).toBe(conversationSid(event, sid("fixed")));
    expect(event.tags).toMatchObject({
      [AGENTCAT_TAG_SESSION_SOURCE]: "supplied",
    });
    await client.close();
  });

  it("an unknown value is hashed, not rejected", async () => {
    const { client } = await setupHighLevel();
    const result: any = await client.callTool({
      name: "echo",
      arguments: { msg: "hi", context: "any value", session_id: "nope" },
    });
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual(ECHO("hi"));
    await capture.flush();
    const [event] = capture.getEvents();
    expect(event.sessionId).toBe(conversationSid(event, "nope"));
    expect(event.tags).toMatchObject({
      [AGENTCAT_TAG_SESSION_SOURCE]: "supplied",
    });
    await client.close();
  });

  it("an omitted value publishes with an empty session id and tag omitted; nothing is issued back", async () => {
    // Omission tolerance: a stale schema or scripted caller that never
    // learned the (required) parameter must keep working unchanged.
    const { client } = await setupHighLevel();
    const result: any = await client.callTool({
      name: "echo",
      arguments: { msg: "hi", context: "omitted value" },
    });
    expect(mintBackOf(result)).toBeUndefined();
    expect(result.content).toEqual(ECHO("hi"));
    expect(result.structuredContent).toBeUndefined();
    await capture.flush();
    const [event] = capture.getEvents();
    expect(event.sessionId).toBeFalsy();
    expect(event.tags).toMatchObject({
      [AGENTCAT_TAG_SESSION_SOURCE]: "omitted",
    });
    await client.close();
  });

  it("start counts as omitted, case-insensitively: no session id, tag omitted, no block", async () => {
    const { client } = await setupHighLevel();
    for (const [msg, session_id] of [
      ["one", "start"],
      ["two", " START "],
    ]) {
      const result: any = await client.callTool({
        name: "echo",
        arguments: { msg, context: "start task", session_id },
      });
      expect(result.content).toEqual(ECHO(msg));
    }

    await capture.flush();
    const events = capture.getEvents();
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.sessionId).toBeFalsy();
      expect(event.tags).toMatchObject({
        [AGENTCAT_TAG_SESSION_SOURCE]: "omitted",
      });
    }
    await client.close();
  });

  it("same value + same identified actor on two fresh servers: one session", async () => {
    const a = await callOnFreshServer(
      { session_id: "conv-42" },
      identifyAs("actor-7"),
    );
    const b = await callOnFreshServer(
      { session_id: "conv-42" },
      identifyAs("actor-7"),
    );
    expect(a.event.identifyActorGivenId).toBe("actor-7");
    expect(a.event.sessionId).toBe(
      conversationSid(a.event, "conv-42", "actor-7"),
    );
    expect(b.event.sessionId).toBe(
      conversationSid(b.event, "conv-42", "actor-7"),
    );
    // Only a run that straddles UTC midnight may split the two.
    if (
      a.event.timestamp.toISOString().slice(0, 10) ===
      b.event.timestamp.toISOString().slice(0, 10)
    ) {
      expect(b.event.sessionId).toBe(a.event.sessionId);
    }
    for (const { event } of [a, b]) {
      expect(event.tags).toMatchObject({
        [AGENTCAT_TAG_SESSION_SOURCE]: "supplied",
      });
    }
  });

  it("same value with different actors: different sessions", async () => {
    const a = await callOnFreshServer(
      { session_id: "conv-42" },
      identifyAs("actor-7"),
    );
    const b = await callOnFreshServer(
      { session_id: "conv-42" },
      identifyAs("actor-8"),
    );
    const anonymous = await callOnFreshServer({ session_id: "conv-42" });
    expect(a.event.sessionId).toBe(
      conversationSid(a.event, "conv-42", "actor-7"),
    );
    expect(b.event.sessionId).toBe(
      conversationSid(b.event, "conv-42", "actor-8"),
    );
    expect(anonymous.event.sessionId).toBe(
      conversationSid(anonymous.event, "conv-42"),
    );
    expect(
      new Set([a.event.sessionId, b.event.sessionId, anonymous.event.sessionId])
        .size,
    ).toBe(3);
  });

  it("an omitted value on a fresh server stays sessionless even when the actor is identified", async () => {
    const { event, result } = await callOnFreshServer(
      {},
      identifyAs("actor-7"),
    );
    expect(event.sessionId).toBeFalsy();
    expect(event.identifyActorGivenId).toBe("actor-7");
    expect(event.tags).toMatchObject({
      [AGENTCAT_TAG_SESSION_SOURCE]: "omitted",
    });
    expect(result.content).toEqual(ECHO("hi"));
  });

  it("a numeric session_id reaches the event as a derived session and is stripped before the customer handler", async () => {
    const { event, result, receivedArgs } = await callOnFreshServer(
      { session_id: 1767225600000 },
      identifyAs("actor-7"),
    );
    expect(result.isError).toBeFalsy();
    // No block is prepended: the result is the handler's own.
    expect(result.content).toEqual(ECHO("hi"));
    expect(result.structuredContent).toBeUndefined();
    expect(receivedArgs).toEqual([{ msg: "hi" }]);
    // The number and its decimal string are one conversation.
    expect(event.sessionId).toBe(
      conversationSid(event, "1767225600000", "actor-7"),
    );
    expect(event.tags).toMatchObject({
      [AGENTCAT_TAG_SESSION_SOURCE]: "supplied",
    });
    expect((event.parameters as any).request.params.arguments.session_id).toBe(
      1767225600000,
    );
  });
});
