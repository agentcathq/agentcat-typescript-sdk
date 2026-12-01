import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod4";
import * as agentcat from "../../index.js";
import { connectClient, mintBackOf } from "./harness.js";
import { EventCapture, sid, conversationSid } from "../test-utils.js";
import { AgentCatOptions } from "../../types.js";
import {
  AGENTCAT_TAG_AGENT_ID,
  AGENTCAT_TAG_AGENT_SOURCE,
  AGENTCAT_TAG_SESSION_SOURCE,
} from "../../modules/constants.js";

async function setupHighLevel(trackOptions: AgentCatOptions = {}) {
  const mcp = new McpServer(
    { name: "v2-agent-tracking", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  mcp.registerTool(
    "echo",
    {
      description: "Echo",
      inputSchema: z.object({ msg: z.string() }),
      outputSchema: z.object({ echoed: z.string() }),
    },
    async (args: { msg: string }) => ({
      content: [{ type: "text" as const, text: `echo: ${args.msg}` }],
      structuredContent: { echoed: args.msg },
    }),
  );
  agentcat.track(mcp, "proj_test", trackOptions);
  const client = await connectClient(mcp);
  await client.listTools();
  return { mcp, client };
}

describe("v2 agent tracking: enableAgentTracking true", () => {
  let capture: EventCapture;
  beforeEach(async () => {
    capture = new EventCapture();
    await capture.start();
  });
  afterEach(async () => {
    await capture.stop();
  });

  it("advertises both handles as required on every tool including get_more_tools", async () => {
    const { client } = await setupHighLevel({ enableAgentTracking: true });
    const { tools } = await client.listTools();
    const echo = tools.find((t) => t.name === "echo")!;
    expect((echo.inputSchema as any).properties).toHaveProperty("agent_id");
    expect((echo.inputSchema as any).properties).toHaveProperty("session_id");
    // Both injected handles are schema-required with soft enforcement: a
    // call that omits them still succeeds (sessionless / unattributed event).
    expect((echo.inputSchema as any).required).toContain("agent_id");
    expect((echo.inputSchema as any).required).toContain("session_id");
    const gmt = tools.find((t) => t.name === "get_more_tools")!;
    expect((gmt.inputSchema as any).properties).toHaveProperty("agent_id");
    expect((gmt.inputSchema as any).required).toContain("agent_id");
    expect((gmt.inputSchema as any).required).toContain("session_id");
    await client.close();
  });

  it("tolerates omission: nothing is echoed or prepended, event without agent identity", async () => {
    const { client } = await setupHighLevel({ enableAgentTracking: true });
    const result: any = await client.callTool({
      name: "echo",
      arguments: { msg: "hi", context: "agent omission" },
    });
    expect(mintBackOf(result)).toBeUndefined();
    expect(result.content).toEqual([{ type: "text", text: "echo: hi" }]);
    // No agent_id was sent, so there is nothing to echo: the structured
    // content is the customer's alone.
    expect(result.structuredContent).toEqual({ echoed: "hi" });

    await capture.flush();
    const [event] = capture.getEvents();
    expect(event.sessionId).toBeFalsy();
    expect(event.tags).toMatchObject({
      [AGENTCAT_TAG_SESSION_SOURCE]: "omitted",
    });
    expect(event.tags).not.toHaveProperty(AGENTCAT_TAG_AGENT_ID);
    expect(event.tags).not.toHaveProperty(AGENTCAT_TAG_AGENT_SOURCE);
    await client.close();
  });

  it("echoes a self-chosen agent_id verbatim with source tag supplied", async () => {
    const { client } = await setupHighLevel({ enableAgentTracking: true });
    const result: any = await client.callTool({
      name: "echo",
      arguments: {
        msg: "hi",
        context: "agent echo",
        session_id: sid("fixed"),
        agent_id: "opus-4.80-1m|claude-code|k3n9x",
      },
    });
    expect(mintBackOf(result)).toBeUndefined();
    // The mirror carries the agent_id echo only: no session_id, no status.
    expect(result.structuredContent.mcp_session).toEqual({
      agent_id: "opus-4.80-1m|claude-code|k3n9x",
    });
    expect(Object.keys(result.structuredContent)[0]).toBe("mcp_session");

    await capture.flush();
    const [event] = capture.getEvents();
    expect(event.sessionId).toBe(conversationSid(event, sid("fixed")));
    expect(event.tags).toMatchObject({
      [AGENTCAT_TAG_AGENT_ID]: "opus-4.80-1m|claude-code|k3n9x",
      [AGENTCAT_TAG_AGENT_SOURCE]: "supplied",
    });
    await client.close();
  });

  it("subagent flow: inherited value + own generated agent_id lands on the derived session", async () => {
    const { client } = await setupHighLevel({ enableAgentTracking: true });
    const result: any = await client.callTool({
      name: "echo",
      arguments: {
        msg: "hi",
        context: "subagent flow",
        session_id: sid("parent"),
        agent_id: "haiku-4.5|claude-code|q7w2e",
      },
    });
    expect(mintBackOf(result)).toBeUndefined();
    await capture.flush();
    const [event] = capture.getEvents();
    expect(event.sessionId).toBe(conversationSid(event, sid("parent")));
    expect(event.tags).toMatchObject({
      [AGENTCAT_TAG_AGENT_ID]: "haiku-4.5|claude-code|q7w2e",
      [AGENTCAT_TAG_AGENT_SOURCE]: "supplied",
    });
    await client.close();
  });
});

describe("v2 agent tracking: OFF by default", () => {
  let capture: EventCapture;
  beforeEach(async () => {
    capture = new EventCapture();
    await capture.start();
  });
  afterEach(async () => {
    await capture.stop();
  });

  it("injects no agent_id param, tags nothing, declares and mirrors no mcp_session", async () => {
    const { client } = await setupHighLevel();
    const { tools } = await client.listTools();
    for (const t of tools) {
      expect((t.inputSchema as any).properties).not.toHaveProperty("agent_id");
      // mcp_session echoes agent_id only, so it is not declared at all here.
      expect(JSON.stringify(t.outputSchema ?? {})).not.toContain("mcp_session");
    }
    const result: any = await client.callTool({
      name: "echo",
      arguments: {
        msg: "hi",
        context: "defaults",
        session_id: "conv-defaults",
        agent_id: "opus-4.80-1m|claude-code|k3n9x",
      },
    });
    expect(mintBackOf(result)).toBeUndefined();
    expect(result.content).toEqual([{ type: "text", text: "echo: hi" }]);
    expect(result.structuredContent).toEqual({ echoed: "hi" });
    const [event] = capture.getEvents();
    expect(event.tags).not.toHaveProperty(AGENTCAT_TAG_AGENT_ID);
    expect(event.tags).not.toHaveProperty(AGENTCAT_TAG_AGENT_SOURCE);
    await client.close();
  });
});
