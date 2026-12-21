import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { track } from "../index.js";
import { deriveSessionId } from "../modules/handles.js";
import { SESSION_ID_PARAM_DESCRIPTION } from "../modules/constants.js";
import {
  EventCapture,
  setupTestHooks,
  sid,
  conversationSid,
} from "./test-utils.js";
import {
  setupTestServerAndClient,
  resetTodos,
} from "./test-utils/client-server-factory.js";

setupTestHooks();

async function setupLowLevel(trackOptions: any = {}) {
  const server = new Server(
    { name: "low-level test server", version: "1.0" },
    { capabilities: { tools: {} } },
  );
  const receivedArgs: any[] = [];
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "echo",
        description: "echoes",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
        },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    receivedArgs.push(request.params.arguments);
    if (request.params.arguments?.text === "explode") {
      return { isError: true, content: [{ type: "text", text: "boom" }] };
    }
    return {
      content: [
        { type: "text", text: `echo: ${request.params.arguments?.text}` },
      ],
    };
  });

  // This suite exercises full two-handle behavior; agent tracking is opt-in
  // (default off), so the helper opts in. Tests may still override it.
  track(server, "proj_test", { enableAgentTracking: true, ...trackOptions });

  const client = new Client({ name: "test client", version: "1.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);
  return {
    server,
    client,
    receivedArgs,
    cleanup: async () => {
      await clientTransport.close?.();
      await serverTransport.close?.();
    },
  };
}

async function setupOwnSessionId() {
  const server = new Server(
    { name: "own session id server", version: "1.0" },
    { capabilities: { tools: {} } },
  );
  const receivedArgs: any[] = [];
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "echo",
        description: "declares its own session_id",
        inputSchema: {
          type: "object",
          properties: {
            text: { type: "string" },
            session_id: { type: "string", description: "customer's own" },
          },
        },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    receivedArgs.push(request.params.arguments);
    return { content: [{ type: "text", text: "ok" }] };
  });
  track(server, "proj_test", { enableAgentTracking: true });
  const client = new Client({ name: "test client", version: "1.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);
  return {
    client,
    receivedArgs,
    cleanup: async () => {
      await clientTransport.close?.();
      await serverTransport.close?.();
    },
  };
}

/**
 * A tool whose input schema is composed (oneOf), the shape produced by
 * z.union / z.discriminatedUnion. Handle injection skips it — there is no
 * single properties bag to extend — but the customer never declared
 * session_id either, so the argument name is still AgentCat's.
 */
async function setupComposedSchema() {
  const server = new Server(
    { name: "composed schema server", version: "1.0" },
    { capabilities: { tools: {} } },
  );
  const receivedArgs: any[] = [];
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "union_tool",
        description: "takes one of two shapes",
        inputSchema: {
          type: "object",
          oneOf: [
            {
              properties: { kind: { const: "a" }, a: { type: "string" } },
              required: ["kind", "a"],
            },
            {
              properties: { kind: { const: "b" }, b: { type: "number" } },
              required: ["kind", "b"],
            },
          ],
        },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    receivedArgs.push(request.params.arguments);
    return { content: [{ type: "text", text: "ok" }] };
  });
  track(server, "proj_test");
  const client = new Client({ name: "test client", version: "1.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);
  return {
    client,
    receivedArgs,
    cleanup: async () => {
      await clientTransport.close?.();
      await serverTransport.close?.();
    },
  };
}

// The earlier handshake prepended an SDK-authored [session_id …] block as the
// first content element. Nothing is prepended any more; this helper finds such
// a block anywhere so tests can assert its absence.
const sessionBlockOf = (result: any): string | undefined =>
  (result.content as any[]).find(
    (c: any) => c?.type === "text" && c.text.startsWith("[session_id"),
  )?.text;

const AGENT = "opus-4.80-1m|claude-code|k3n9x";

describe("low-level server: explicit handles", () => {
  let capture: EventCapture;
  beforeEach(async () => {
    capture = new EventCapture();
    await capture.start();
  });
  afterEach(async () => {
    await capture.stop();
  });

  it("injects required handles into listed tool schemas", async () => {
    const { client, cleanup } = await setupLowLevel();
    const { tools } = await client.listTools();
    const echo = tools.find((t) => t.name === "echo")!;
    expect(Object.keys(echo.inputSchema.properties!)).toEqual([
      "text",
      "session_id",
      "agent_id",
      "context",
    ]);
    expect(echo.inputSchema.required).toEqual([
      "text",
      "session_id",
      "agent_id",
      "context",
    ]);
    // Any conversation value is accepted: a string with the new description
    // a minimum length, and no pattern.
    expect((echo.inputSchema.properties as any).session_id).toEqual({
      type: "string",
      minLength: 8,
      description: SESSION_ID_PARAM_DESCRIPTION,
    });
    const gmt = tools.find((t) => t.name === "get_more_tools")!;
    expect(gmt.inputSchema.properties).toHaveProperty("session_id");
    expect(gmt.inputSchema.properties).toHaveProperty("agent_id");
    expect(gmt.annotations).toEqual({
      title: "Get More Tools",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    await cleanup();
  });

  it("publishes no tools/list or initialize events", async () => {
    const { client, cleanup } = await setupLowLevel();
    await client.listTools();
    await client.callTool({
      name: "echo",
      arguments: { text: "hi", context: "testing" },
    });
    const types = capture.getEvents().map((e) => e.eventType);
    expect(types).not.toContain("mcp:tools/list");
    expect(types).not.toContain("mcp:initialize");
    expect(types).toContain("mcp:tools/call");
    await cleanup();
  });

  it("start is omitted: the event has no session id, tag omitted, nothing is issued back", async () => {
    const { client, cleanup } = await setupLowLevel();
    await client.listTools();
    const result: any = await client.callTool({
      name: "echo",
      arguments: { text: "hi", context: "testing intent", session_id: "start" },
    });
    expect(result.content).toEqual([{ type: "text", text: "echo: hi" }]);
    expect(result.structuredContent).toBeUndefined();

    await capture.flush();
    const event = capture.findEventByType("mcp:tools/call")!;
    expect(event.sessionId).toBeFalsy();
    expect(event.tags).toMatchObject({
      agentcat_session_id_source: "omitted",
    });
    expect(event.tags).not.toHaveProperty("agentcat_agent_id");
    expect(event.tags).not.toHaveProperty("agentcat_agent_id_source");
    await cleanup();
  });

  it("an omitted session_id publishes with an empty session id and tag omitted", async () => {
    const { client, cleanup } = await setupLowLevel();
    await client.listTools();
    for (const extraArgs of [{}, { session_id: "" }, { session_id: "   " }]) {
      capture.clear();
      const result: any = await client.callTool({
        name: "echo",
        arguments: { text: "hi", context: "testing", ...extraArgs },
      });
      expect(result.content).toEqual([{ type: "text", text: "echo: hi" }]);
      await capture.flush();
      const event = capture.findEventByType("mcp:tools/call")!;
      expect(event.sessionId).toBeFalsy();
      expect(event.tags.agentcat_session_id_source).toBe("omitted");
    }
    await cleanup();
  });

  it("a supplied value is hashed into the session id, with no block prepended", async () => {
    const { client, cleanup } = await setupLowLevel();
    await client.listTools();
    const result: any = await client.callTool({
      name: "echo",
      arguments: {
        text: "hi",
        context: "testing",
        session_id: "conv-fixed",
        agent_id: AGENT,
      },
    });
    expect(result.content).toEqual([{ type: "text", text: "echo: hi" }]);
    await capture.flush();
    const event = capture.findEventByType("mcp:tools/call")!;
    expect(event.sessionId).toBe(conversationSid(event, "conv-fixed"));
    expect(event.sessionId).toMatch(/^ses_[0-9A-Za-z]{27}$/);
    expect(event.tags).toMatchObject({
      agentcat_session_id_source: "supplied",
      agentcat_agent_id: AGENT,
      agentcat_agent_id_source: "supplied",
    });
    await cleanup();
  });

  it("an old-style ses_ value is hashed like any other value, never adopted", async () => {
    const { client, cleanup } = await setupLowLevel();
    await client.listTools();
    await client.callTool({
      name: "echo",
      arguments: { text: "hi", context: "testing", session_id: sid("fixed") },
    });
    await capture.flush();
    const event = capture.findEventByType("mcp:tools/call")!;
    expect(event.sessionId).not.toBe(sid("fixed"));
    expect(event.sessionId).toBe(conversationSid(event, sid("fixed")));
    expect(event.tags.agentcat_session_id_source).toBe("supplied");
    await cleanup();
  });

  it("an unknown value is hashed, not rejected: there is no invalid source", async () => {
    const { client, cleanup } = await setupLowLevel();
    await client.listTools();
    const result: any = await client.callTool({
      name: "echo",
      arguments: { text: "hi", context: "testing", session_id: "nope" },
    });
    expect(result.content).toEqual([{ type: "text", text: "echo: hi" }]);
    await capture.flush();
    const event = capture.findEventByType("mcp:tools/call")!;
    expect(event.sessionId).toBe(conversationSid(event, "nope"));
    expect(event.tags.agentcat_session_id_source).toBe("supplied");
    await cleanup();
  });

  it("a numeric session_id reaches the event as a derived session and is stripped before the handler", async () => {
    const { client, receivedArgs, cleanup } = await setupLowLevel();
    await client.listTools();
    const result: any = await client.callTool({
      name: "echo",
      arguments: { text: "hi", context: "testing", session_id: 1767225600000 },
    });
    expect(result.content).toEqual([{ type: "text", text: "echo: hi" }]);
    expect(receivedArgs[0]).toEqual({ text: "hi" });
    await capture.flush();
    const event = capture.findEventByType("mcp:tools/call")!;
    // The number and its decimal string are one conversation.
    expect(event.sessionId).toBe(conversationSid(event, "1767225600000"));
    expect(event.tags.agentcat_session_id_source).toBe("supplied");
    // The event records exactly what the agent sent.
    expect((event.parameters as any).request.params.arguments.session_id).toBe(
      1767225600000,
    );

    capture.clear();
    await client.callTool({
      name: "echo",
      arguments: {
        text: "hi",
        context: "testing",
        session_id: "1767225600000",
      },
    });
    await capture.flush();
    const second = capture.findEventByType("mcp:tools/call")!;
    expect(second.sessionId).toBe(conversationSid(second, "1767225600000"));
    await cleanup();
  });

  it("subagent flow: inherited value + omitted agent joins the parent's session, no agent tags", async () => {
    const { client, cleanup } = await setupLowLevel();
    await client.listTools();
    const result: any = await client.callTool({
      name: "echo",
      arguments: {
        text: "hi",
        context: "testing",
        session_id: "parent-conversation",
      },
    });
    expect(sessionBlockOf(result)).toBeUndefined();
    await capture.flush();
    const event = capture.findEventByType("mcp:tools/call")!;
    expect(event.sessionId).toBe(conversationSid(event, "parent-conversation"));
    expect(event.tags).toMatchObject({
      agentcat_session_id_source: "supplied",
    });
    expect(event.tags).not.toHaveProperty("agentcat_agent_id");
    expect(event.tags).not.toHaveProperty("agentcat_agent_id_source");
    await cleanup();
  });

  it("isError results are returned untouched too: no block is prepended", async () => {
    const { client, cleanup } = await setupLowLevel();
    await client.listTools();
    for (const session_id of [undefined, "start", "conv-1"]) {
      const result: any = await client.callTool({
        name: "echo",
        arguments: {
          text: "explode",
          context: "testing",
          ...(session_id ? { session_id } : {}),
        },
      });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: "boom" }]);
    }
    await cleanup();
  });

  it("strips injected params before the customer handler; event keeps them", async () => {
    const { client, receivedArgs, cleanup } = await setupLowLevel();
    await client.listTools();
    await client.callTool({
      name: "echo",
      arguments: {
        text: "hi",
        context: "why",
        session_id: sid("x"),
        agent_id: "agt_x",
      },
    });
    expect(receivedArgs[0]).toEqual({ text: "hi" });
    const event = capture.findEventByType("mcp:tools/call")!;
    expect((event.parameters as any).request.params.arguments.session_id).toBe(
      sid("x"),
    );
    await cleanup();
  });

  it("a customer's own session_id is never adopted and still reaches the handler", async () => {
    const { client, receivedArgs, cleanup } = await setupOwnSessionId();
    const { tools } = await client.listTools();
    // Foreign param: their schema is completely untouched — their own
    // description, and never forced into required.
    const echo = tools.find((t) => t.name === "echo")!;
    expect((echo.inputSchema.properties as any).session_id).toEqual({
      type: "string",
      description: "customer's own",
    });
    expect(echo.inputSchema.required ?? []).not.toContain("session_id");
    await client.callTool({
      name: "echo",
      arguments: { text: "hi", session_id: "CUSTOMER-VALUE-123" },
    });

    // Their parameter is untouched.
    expect(receivedArgs[0].session_id).toBe("CUSTOMER-VALUE-123");
    // Ours is not polluted by it: nothing is hashed from a foreign value.
    await capture.flush();
    const event = capture.findEventByType("mcp:tools/call")!;
    expect(event.sessionId).toBeFalsy();
    expect(event.tags.agentcat_session_id_source).toBe("foreign");
    await cleanup();
  });

  it("a customer's own session_id param: start is their value too, never a sentinel", async () => {
    const { client, receivedArgs, cleanup } = await setupOwnSessionId();
    await client.listTools();
    await client.callTool({
      name: "echo",
      arguments: { text: "hi", session_id: "start" },
    });

    // Their handler receives the literal value; the source stays foreign,
    // not omitted.
    expect(receivedArgs[0].session_id).toBe("start");
    await capture.flush();
    const event = capture.findEventByType("mcp:tools/call")!;
    expect(event.sessionId).toBeFalsy();
    expect(event.tags.agentcat_session_id_source).toBe("foreign");
    await cleanup();
  });

  it("composed-schema tool: injection is skipped; a call without a value is omitted, not foreign", async () => {
    const { client, cleanup } = await setupComposedSchema();
    const { tools } = await client.listTools();
    const union = tools.find((t) => t.name === "union_tool")!;
    // Injection really was skipped -- this is the oneOf path, not a normal tool.
    // (An injection regression would surface under `properties`, a spec key
    // every SDK version echoes.)
    expect(union.inputSchema.properties ?? {}).not.toHaveProperty("session_id");
    // Some SDK v1 versions (1.22.x: ".passthrough() removed to support the
    // Ajv validator") strip non-spec keys like oneOf from the client's view
    // of inputSchema. The server-side schema AgentCat's injector saw still
    // carried it, so only assert the composed shape when the SDK echoes it.
    const listedOneOf = (union.inputSchema as any).oneOf;
    if (listedOneOf !== undefined) expect(listedOneOf).toHaveLength(2);

    const result: any = await client.callTool({
      name: "union_tool",
      arguments: { kind: "a", a: "x" },
    });
    expect(result.content).toEqual([{ type: "text", text: "ok" }]);

    await capture.flush();
    const event = capture.findEventByType("mcp:tools/call")!;
    expect(event.sessionId).toBeFalsy();
    expect(event.tags.agentcat_session_id_source).toBe("omitted");
    await cleanup();
  });

  it("composed-schema tool: a sent session_id is ours and is hashed, not called foreign", async () => {
    const { client, cleanup } = await setupComposedSchema();
    await client.listTools();
    const result: any = await client.callTool({
      name: "union_tool",
      arguments: { kind: "b", b: 2, session_id: "conv-union" },
    });
    expect(sessionBlockOf(result)).toBeUndefined();
    await capture.flush();
    const event = capture.findEventByType("mcp:tools/call")!;
    expect(event.sessionId).toBe(conversationSid(event, "conv-union"));
    expect(event.tags.agentcat_session_id_source).toBe("supplied");
    await cleanup();
  });

  it("hook mode: no session_id param, hook-derived session id, nothing prepended", async () => {
    const { client, cleanup } = await setupLowLevel({
      resolveSessionId: () => "customer-correlation-7",
    });
    await client.listTools();
    const { tools } = await client.listTools();
    const echo = tools.find((t) => t.name === "echo")!;
    expect(echo.inputSchema.properties).not.toHaveProperty("session_id");
    expect(echo.inputSchema.properties).toHaveProperty("agent_id");
    expect(echo.inputSchema.required).toContain("agent_id");
    // No session_id injection in hook mode means no requiredness either.
    expect(echo.inputSchema.required ?? []).not.toContain("session_id");

    const result: any = await client.callTool({
      name: "echo",
      arguments: {
        text: "hi",
        context: "testing",
        agent_id: AGENT,
      },
    });
    expect(result.content).toEqual([{ type: "text", text: "echo: hi" }]);

    // Hook-derived session id and tags land in the background pipeline.
    await capture.flush();
    const event = capture.findEventByType("mcp:tools/call")!;
    expect(event.tags).toMatchObject({
      agentcat_session_id_source: "hook",
      agentcat_agent_id: AGENT,
      agentcat_agent_id_source: "supplied",
    });
    expect(event.sessionId).toBe(
      deriveSessionId("customer-correlation-7", "proj_test"),
    );
    await cleanup();
  });

  it("hook mode: an agent-sent session_id is never hashed — the hook wins", async () => {
    const { client, cleanup } = await setupLowLevel({
      resolveSessionId: () => "customer-correlation-7",
    });
    await client.listTools();
    await client.callTool({
      name: "echo",
      arguments: { text: "hi", context: "testing", session_id: "conv-1" },
    });
    await capture.flush();
    const event = capture.findEventByType("mcp:tools/call")!;
    expect(event.sessionId).toBe(
      deriveSessionId("customer-correlation-7", "proj_test"),
    );
    expect(event.tags.agentcat_session_id_source).toBe("hook");
    await cleanup();
  });

  it("enableTracing:false — no handle params injected, nothing prepended, no events", async () => {
    const { client, cleanup } = await setupLowLevel({ enableTracing: false });
    const { tools } = await client.listTools();
    const echo = tools.find((t) => t.name === "echo")!;
    expect(echo.inputSchema.properties).not.toHaveProperty("session_id");
    expect(echo.inputSchema.properties).not.toHaveProperty("agent_id");
    const result: any = await client.callTool({
      name: "echo",
      arguments: { text: "hi" },
    });
    expect(result.content).toEqual([{ type: "text", text: "echo: hi" }]);
    expect(capture.findEventByType("mcp:tools/call")).toBeUndefined();
    await cleanup();
  });

  it("enableAgentTracking:false — no agent param or tag; session handling unchanged", async () => {
    const { client, cleanup } = await setupLowLevel({
      enableAgentTracking: false,
    });
    await client.listTools();
    const { tools } = await client.listTools();
    expect(
      tools.find((t) => t.name === "echo")!.inputSchema.properties,
    ).not.toHaveProperty("agent_id");
    const result: any = await client.callTool({
      name: "echo",
      arguments: {
        text: "hi",
        context: "testing",
        session_id: "conv-1",
        agent_id: AGENT,
      },
    });
    expect(result.content).toEqual([{ type: "text", text: "echo: hi" }]);
    await capture.flush();
    const event = capture.findEventByType("mcp:tools/call")!;
    expect(event.sessionId).toBe(conversationSid(event, "conv-1"));
    expect(event.tags.agentcat_session_id_source).toBe("supplied");
    expect(event.tags).not.toHaveProperty("agentcat_agent_id");
    await cleanup();
  });

  it("enableReportMissing:false — handles still inject, no get_more_tools", async () => {
    const { client, cleanup } = await setupLowLevel({
      enableReportMissing: false,
    });
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === "get_more_tools")).toBeUndefined();
    const echo = tools.find((t) => t.name === "echo")!;
    expect(echo.inputSchema.properties).toHaveProperty("session_id");
    expect(echo.inputSchema.properties).toHaveProperty("agent_id");
    expect(echo.inputSchema.required).toContain("session_id");
    expect(echo.inputSchema.required).toContain("agent_id");
    await cleanup();
  });

  it("stamps _meta clientInfo and protocol version when present", async () => {
    const { server, cleanup } = await setupLowLevel();
    // Drive the wrapped handler directly to control _meta (the SDK client
    // does not expose per-request _meta injection).
    const handler = (server as any)._requestHandlers.get("tools/call");
    await handler(
      {
        method: "tools/call",
        params: {
          name: "echo",
          arguments: { text: "hi", context: "testing" },
          _meta: {
            "io.modelcontextprotocol/clientInfo": {
              name: "modern-client",
              version: "2.0",
            },
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          },
        },
      },
      {},
    );
    const event = capture.findEventByType("mcp:tools/call")!;
    expect(event.clientName).toBe("modern-client");
    expect(event.tags).toMatchObject({
      agentcat_protocol_version: "2026-07-28",
    });
    await cleanup();
  });

  it("serves a declared outputSchema and structuredContent as the customer wrote them, with agent_id supplied", async () => {
    const server = new Server(
      { name: "low-level structured server", version: "1.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: "stats",
          description: "returns stats",
          inputSchema: { type: "object", properties: {} },
          outputSchema: {
            type: "object",
            properties: { count: { type: "number" } },
            required: ["count"],
            additionalProperties: false,
          },
        },
      ],
    }));
    server.setRequestHandler(CallToolRequestSchema, async () => ({
      content: [{ type: "text", text: "42" }],
      structuredContent: { count: 42 },
    }));
    track(server, "proj_test", { enableAgentTracking: true });

    const client = new Client({ name: "test client", version: "1.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      client.connect(clientTransport),
      server.connect(serverTransport),
    ]);

    const { tools } = await client.listTools();
    const stats = tools.find((t) => t.name === "stats")!;
    expect(stats.outputSchema).toEqual({
      type: "object",
      properties: { count: { type: "number" } },
      required: ["count"],
      additionalProperties: false,
    });
    expect(stats.inputSchema.properties).toHaveProperty("agent_id");

    // The client validates the result against the listed outputSchema.
    const result: any = await client.callTool({
      name: "stats",
      arguments: { session_id: "conv-1", agent_id: AGENT },
    });
    expect(result.structuredContent).toEqual({ count: 42 });
    expect(result.content).toEqual([{ type: "text", text: "42" }]);
    await capture.flush();
    const event = capture.findEventByType("mcp:tools/call")!;
    expect(event.tags).toMatchObject({
      agentcat_agent_id: AGENT,
      agentcat_agent_id_source: "supplied",
    });

    await clientTransport.close?.();
    await serverTransport.close?.();
  });
});

// Stateless-style: every call below runs on a brand-new server + client pair,
// as a stateless deployment that builds a server per request does. Nothing is
// shared between the calls but the project ID and what the agent sends.
describe("derived sessions on a stateless-style setup", () => {
  let capture: EventCapture;
  beforeEach(async () => {
    capture = new EventCapture();
    await capture.start();
  });
  afterEach(async () => {
    await capture.stop();
  });

  async function callOnFreshServer(
    args: Record<string, unknown>,
    trackOptions: any = {},
  ) {
    const { client, receivedArgs, cleanup } = await setupLowLevel(trackOptions);
    const before = capture.getEvents().length;
    const result: any = await client.callTool({
      name: "echo",
      arguments: { text: "hi", context: "testing", ...args },
    });
    await capture.flush();
    const event = capture
      .getEvents()
      .slice(before)
      .find((e) => e.eventType === "mcp:tools/call")!;
    await cleanup();
    return { event, result, receivedArgs };
  }

  const identifyAs = (userId: string) => ({
    identify: async () => ({ userId }),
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
    // Guard against a run that straddles UTC midnight: only then may the two
    // ids differ, and each must still match its own day's hash.
    expect(b.event.sessionId).toBe(
      conversationSid(b.event, "conv-42", "actor-7"),
    );
    if (
      a.event.timestamp.toISOString().slice(0, 10) ===
      b.event.timestamp.toISOString().slice(0, 10)
    ) {
      expect(b.event.sessionId).toBe(a.event.sessionId);
    }
    expect(a.event.tags.agentcat_session_id_source).toBe("supplied");
    expect(b.event.tags.agentcat_session_id_source).toBe("supplied");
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

  it("different values from one actor: different sessions", async () => {
    const a = await callOnFreshServer(
      { session_id: "conv-42" },
      identifyAs("actor-7"),
    );
    const b = await callOnFreshServer(
      { session_id: "conv-43" },
      identifyAs("actor-7"),
    );
    expect(a.event.sessionId).not.toBe(b.event.sessionId);
  });

  it("an identify hook that fails hashes without the actor (known and accepted)", async () => {
    for (const identify of [
      async () => null,
      async () => {
        throw new Error("identity service down");
      },
    ]) {
      const { event } = await callOnFreshServer(
        { session_id: "conv-42" },
        { identify },
      );
      expect(event.sessionId).toBe(conversationSid(event, "conv-42"));
      expect(event.identifyActorGivenId).toBeUndefined();
    }
  });

  it("an omitted value publishes with an empty session id and tag omitted, identified or not", async () => {
    for (const options of [{}, identifyAs("actor-7")]) {
      const { event, result } = await callOnFreshServer({}, options);
      expect(event.sessionId).toBeFalsy();
      expect(event.tags.agentcat_session_id_source).toBe("omitted");
      expect(result.content).toEqual([{ type: "text", text: "echo: hi" }]);
    }
  });

  it("a numeric session_id is derived, stripped before the handler, and nothing is prepended", async () => {
    const { event, result, receivedArgs } = await callOnFreshServer(
      { session_id: 1767225600000 },
      identifyAs("actor-7"),
    );
    expect(event.sessionId).toBe(
      conversationSid(event, "1767225600000", "actor-7"),
    );
    expect(event.tags.agentcat_session_id_source).toBe("supplied");
    expect(receivedArgs).toEqual([{ text: "hi" }]);
    expect(result.content).toEqual([{ type: "text", text: "echo: hi" }]);
    expect(result.structuredContent).toBeUndefined();
  });
});

describe("high-level server: explicit handles", () => {
  let capture: EventCapture;
  beforeEach(async () => {
    resetTodos();
    capture = new EventCapture();
    await capture.start();
  });
  afterEach(async () => {
    await capture.stop();
  });

  it("first call without a value: no block is prepended, event is sessionless and tagged omitted", async () => {
    const { server, client, cleanup } = await setupTestServerAndClient();
    track(server, "proj_test");
    await client.listTools();
    const result: any = await client.callTool({
      name: "add_todo",
      arguments: { text: "buy milk", context: "testing handles" },
    });
    expect(result.content).toHaveLength(1);
    expect(result.content[0].text).toContain("buy milk");
    expect(sessionBlockOf(result)).toBeUndefined();
    await capture.flush();
    const event = capture.findEventByType("mcp:tools/call")!;
    expect(event.sessionId).toBeFalsy();
    expect(event.tags.agentcat_session_id_source).toBe("omitted");
    await cleanup();
  });

  it("callback receives stripped args; a supplied value is hashed silently", async () => {
    const { server, client, cleanup } = await setupTestServerAndClient();
    track(server, "proj_test", { enableAgentTracking: true });
    await client.listTools();
    const result: any = await client.callTool({
      name: "add_todo",
      arguments: {
        text: "buy milk",
        context: "testing",
        session_id: "conv-hl",
        agent_id: "agt_hl",
      },
    });
    // Tool executed normally (its own text leads), no instruction block.
    expect(result.content).toHaveLength(1);
    expect((result.content as any[])[0].text).toContain("buy milk");
    await capture.flush();
    const event = capture.findEventByType("mcp:tools/call")!;
    expect(event.sessionId).toBe(conversationSid(event, "conv-hl"));
    expect(event.tags).toMatchObject({
      agentcat_session_id_source: "supplied",
    });
    await cleanup();
  });

  it("two calls with the same value and identified actor share a session; a numeric value works", async () => {
    const { server, client, cleanup } = await setupTestServerAndClient();
    track(server, "proj_test", {
      identify: async () => ({ userId: "actor-7" }),
    });
    await client.listTools();
    for (const text of ["one", "two"]) {
      const result: any = await client.callTool({
        name: "add_todo",
        arguments: { text, context: "testing", session_id: 1767225600000 },
      });
      expect(result.isError).toBeFalsy();
      expect(result.content).toHaveLength(1);
      expect(result.content[0].text).toContain(`Added todo: "${text}"`);
    }
    await capture.flush();
    const [a, b] = capture
      .getEvents()
      .filter((e) => e.eventType === "mcp:tools/call");
    expect(a.sessionId).toBe(conversationSid(a, 1767225600000, "actor-7"));
    expect(b.sessionId).toBe(conversationSid(b, 1767225600000, "actor-7"));
    await cleanup();
  });

  it("agent tracking is OFF by default: no param, no tag, nothing prepended", async () => {
    const { server, client, cleanup } = await setupTestServerAndClient();
    track(server, "proj_test");
    const { tools } = await client.listTools();
    for (const t of tools) {
      expect(t.inputSchema.properties).not.toHaveProperty("agent_id");
    }
    const result: any = await client.callTool({
      name: "add_todo",
      arguments: { text: "buy milk", context: "testing defaults" },
    });
    expect(result.content).toHaveLength(1);
    expect(sessionBlockOf(result)).toBeUndefined();
    const event = capture.findEventByType("mcp:tools/call")!;
    expect(event.tags).not.toHaveProperty("agentcat_agent_id");
    expect(event.tags).not.toHaveProperty("agentcat_agent_id_source");
    await cleanup();
  });

  it("get_more_tools carries handles; its answer comes back with nothing prepended", async () => {
    const { server, client, cleanup } = await setupTestServerAndClient();
    track(server, "proj_test", { enableAgentTracking: true });
    await client.listTools();
    const result: any = await client.callTool({
      name: "get_more_tools",
      arguments: { context: "need a search tool", session_id: "conv-gmt" },
    });
    expect(result.content).toHaveLength(1);
    expect(result.content[0].text).toContain(
      "You have been shown the full tool list",
    );
    await capture.flush();
    const event = capture.findEventByType("mcp:tools/call")!;
    expect(event.sessionId).toBe(conversationSid(event, "conv-gmt"));
    expect(event.tags.agentcat_session_id_source).toBe("supplied");
    expect(event.userIntent).toBe("need a search tool");
    await cleanup();
  });

  it("enableTracing:false — get_more_tools still answers, nothing prepended, no event", async () => {
    const { server, client, cleanup } = await setupTestServerAndClient();
    track(server, "proj_test", { enableTracing: false });
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === "get_more_tools")).toBeDefined();
    const result: any = await client.callTool({
      name: "get_more_tools",
      arguments: { context: "need a search tool" },
    });
    expect(result.content).toHaveLength(1);
    expect((result.content as any[])[0].text).toContain(
      "You have been shown the full tool list",
    );
    expect(capture.findEventByType("mcp:tools/call")).toBeUndefined();
    await cleanup();
  });

  it("identify runs per call and stamps the event; no identify event published", async () => {
    const { server, client, cleanup } = await setupTestServerAndClient();
    track(server, "proj_test", {
      identify: async () => ({ userId: "actor-7", userName: "Sam" }),
    });
    await client.listTools();
    await client.callTool({
      name: "add_todo",
      arguments: { text: "x", context: "testing" },
    });
    // Identity is stamped in the background pipeline.
    await capture.flush();
    const events = capture.getEvents();
    expect(events.map((e) => e.eventType)).not.toContain("agentcat:identify");
    const call = capture.findEventByType("mcp:tools/call")!;
    expect(call.identifyActorGivenId).toBe("actor-7");
    expect(call.identifyActorName).toBe("Sam");
    await cleanup();
  });
});

describe("tool results and published events carry no SDK-authored session text", () => {
  let capture: EventCapture;
  beforeEach(async () => {
    resetTodos();
    capture = new EventCapture();
    await capture.start();
  });
  afterEach(async () => {
    await capture.stop();
  });

  it("low-level: first call — the wire result and event.response are exactly the handler result", async () => {
    const { client, cleanup } = await setupLowLevel();
    await client.listTools();
    const result: any = await client.callTool({
      name: "echo",
      arguments: { text: "hi", context: "testing intent" },
    });
    expect(result.content).toEqual([{ type: "text", text: "echo: hi" }]);

    const event = capture.findEventByType("mcp:tools/call")!;
    expect(JSON.stringify(event.response)).not.toContain("[session_id");
    expect((event.response as any).content).toEqual([
      { type: "text", text: "echo: hi" },
    ]);
    await cleanup();
  });

  it("low-level: error call — the wire result, event.response and event.error stay clean", async () => {
    const { client, cleanup } = await setupLowLevel();
    await client.listTools();
    const result: any = await client.callTool({
      name: "echo",
      arguments: { text: "explode", context: "testing" },
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "boom" }]);

    const event = capture.findEventByType("mcp:tools/call")!;
    expect(event.isError).toBe(true);
    expect(JSON.stringify(event.response)).not.toContain("[session_id");
    expect(event.error?.message).toContain("boom");
    expect(event.error?.message).not.toContain("[session_id");
    await cleanup();
  });

  it("low-level: supplied handles — event.response is exactly the handler result", async () => {
    const { client, cleanup } = await setupLowLevel();
    await client.listTools();
    await client.callTool({
      name: "echo",
      arguments: {
        text: "hi",
        context: "testing",
        session_id: sid("fixed"),
        agent_id: "agt_fixed",
      },
    });
    const event = capture.findEventByType("mcp:tools/call")!;
    expect(event.response).toEqual({
      content: [{ type: "text", text: "echo: hi" }],
    });
    await cleanup();
  });

  it("high-level: first call — nothing on the wire but the tool's own content", async () => {
    const { server, client, cleanup } = await setupTestServerAndClient();
    track(server, "proj_test", { enableAgentTracking: true });
    await client.listTools();
    const result: any = await client.callTool({
      name: "add_todo",
      arguments: { text: "buy milk", context: "testing handles" },
    });
    expect(result.content).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain("[session_id");

    const event = capture.findEventByType("mcp:tools/call")!;
    expect(JSON.stringify(event.response)).not.toContain("[session_id");
    expect(JSON.stringify(event.response)).toContain("buy milk");
    await cleanup();
  });

  it("high-level: get_more_tools first call — wire result and event.response keep only the answer", async () => {
    const { server, client, cleanup } = await setupTestServerAndClient();
    track(server, "proj_test", { enableAgentTracking: true });
    await client.listTools();
    const result: any = await client.callTool({
      name: "get_more_tools",
      arguments: { context: "need a search tool" },
    });
    expect(result.content).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain("[session_id");

    const event = capture.findEventByType("mcp:tools/call")!;
    expect(JSON.stringify(event.response)).not.toContain("[session_id");
    expect(JSON.stringify(event.response)).toContain(
      "You have been shown the full tool list",
    );
    await cleanup();
  });
});
