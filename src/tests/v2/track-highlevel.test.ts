import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod4";
import * as agentcat from "../../index.js";
import { connectClient } from "./harness.js";
import { EventCapture, sid, conversationSid } from "../test-utils.js";

// Module-scope capture of what a tool handler actually received — result
// payload smuggling won't survive the wire schema, so assert through this.
let lastSeenArgs: Record<string, unknown> | undefined;

describe("track() on v2 McpServer", () => {
  let capture: EventCapture;
  beforeEach(async () => {
    capture = new EventCapture();
    await capture.start();
  });
  afterEach(async () => {
    await capture.stop();
  });

  it("injects params + get_more_tools into tools/list; outputSchema stays the customer's", async () => {
    const mcp = new McpServer(
      { name: "v2-high", version: "1.0.0" },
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
        content: [{ type: "text" as const, text: args.msg }],
        structuredContent: { echoed: args.msg },
      }),
    );
    agentcat.track(mcp, "proj_test");
    const client = await connectClient(mcp);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("echo");
    expect(names).toContain("get_more_tools");
    const echo = tools.find((t) => t.name === "echo")!;
    expect((echo.inputSchema as any).properties.session_id).toBeDefined();
    expect((echo.inputSchema as any).properties.context).toBeDefined();
    expect(Object.keys((echo.outputSchema as any).properties)).toEqual([
      "echoed",
    ]);
    await client.close();
  });

  it("with agent tracking, tools/list serves the same outputSchema as an untracked server and the call returns the customer's structuredContent alone", async () => {
    const build = () => {
      const built = new McpServer(
        { name: "v2-high", version: "1.0.0" },
        { capabilities: { tools: {} } },
      );
      built.registerTool(
        "echo",
        {
          description: "Echo",
          inputSchema: z.object({ msg: z.string() }),
          outputSchema: z.object({ echoed: z.string() }),
        },
        async (args: { msg: string }) => ({
          content: [{ type: "text" as const, text: args.msg }],
          structuredContent: { echoed: args.msg },
        }),
      );
      return built;
    };
    const untrackedClient = await connectClient(build());
    const declared = (await untrackedClient.listTools()).tools.find(
      (t) => t.name === "echo",
    )!.outputSchema;
    await untrackedClient.close();

    const mcp = build();
    agentcat.track(mcp, "proj_test", { enableAgentTracking: true });
    const client = await connectClient(mcp);

    const { tools } = await client.listTools();
    const echo = tools.find((t) => t.name === "echo")!;
    expect(echo.outputSchema).toEqual(declared);
    expect((echo.inputSchema as any).properties.agent_id).toBeDefined();

    // The client validates the result against the listed outputSchema.
    const result = (await client.callTool({
      name: "echo",
      arguments: {
        msg: "hi",
        session_id: "conv-1",
        agent_id: "opus-4.80-1m|claude-code|k3n9x",
      },
    })) as any;
    expect(result.structuredContent).toEqual({ echoed: "hi" });
    expect(result.content).toEqual([{ type: "text", text: "hi" }]);

    await capture.flush();
    const [event] = capture.getEvents();
    expect(event.tags).toMatchObject({
      agentcat_agent_id: "opus-4.80-1m|claude-code|k3n9x",
      agentcat_agent_id_source: "supplied",
    });
    await client.close();
  });

  it("captures events, strips injected args (loose schema), returns the result with nothing prepended or added", async () => {
    const mcp = new McpServer(
      { name: "v2-high", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    mcp.registerTool(
      "echo",
      {
        description: "Echo",
        inputSchema: z.looseObject({ msg: z.string() }),
        outputSchema: z.object({ echoed: z.string() }),
      },
      async (args: Record<string, unknown>) => {
        lastSeenArgs = args;
        return {
          content: [{ type: "text" as const, text: String(args.msg) }],
          structuredContent: { echoed: String(args.msg) },
        };
      },
    );
    agentcat.track(mcp, "proj_test");
    const client = await connectClient(mcp);
    await client.listTools(); // populate registries + trigger inner-tap sweep

    const result = (await client.callTool({
      name: "echo",
      arguments: { msg: "hi", context: "test intent", session_id: "conv-1" },
    })) as any;

    // Inner tap stripped what the loose schema passed through:
    expect(lastSeenArgs).toBeDefined();
    expect(lastSeenArgs!.session_id).toBeUndefined();
    expect(lastSeenArgs!.context).toBeUndefined();
    expect(lastSeenArgs!.msg).toBe("hi");

    // The content is the handler's own single block, and the structured
    // content is the customer's alone.
    expect(result.content).toEqual([{ type: "text", text: "hi" }]);
    expect(result.structuredContent).toEqual({ echoed: "hi" });

    // Event: derived session, userIntent from context, raw args preserved.
    await capture.flush();
    const events = capture.getEvents();
    expect(events).toHaveLength(1);
    expect(events[0].resourceName).toBe("echo");
    expect(events[0].sessionId).toBe(conversationSid(events[0], "conv-1"));
    expect(events[0].tags?.agentcat_session_id_source).toBe("supplied");
    expect(events[0].userIntent).toBe("test intent");
    expect(
      (events[0].parameters as any).request.params.arguments.session_id,
    ).toBe("conv-1");
    await client.close();
  });

  it("derives the session from a supplied session_id and captures error stacks via the executor tap", async () => {
    const mcp = new McpServer(
      { name: "v2-high", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    const boom = new Error("kaboom with stack");
    mcp.registerTool(
      "explode",
      { description: "Throws", inputSchema: z.object({}) },
      async () => {
        throw boom;
      },
    );
    agentcat.track(mcp, "proj_test");
    const client = await connectClient(mcp);
    await client.listTools();

    const result = (await client.callTool({
      name: "explode",
      arguments: { session_id: sid("fixed123") },
    })) as any;
    expect(result.isError).toBe(true); // v2 McpServer converts throws

    await capture.flush();
    const [event] = capture.getEvents();
    expect(event.sessionId).toBe(conversationSid(event, sid("fixed123")));
    expect(event.isError).toBe(true);
    expect(event.error?.message).toContain("kaboom with stack");
    expect(event.error?.stack).toBeTruthy(); // full stack via __agentcat_error
    await client.close();
  });

  it("re-wraps the regenerated executor after update() on the next list", async () => {
    const mcp = new McpServer(
      { name: "v2-high", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    let seen: Record<string, unknown> | undefined;
    const registered = mcp.registerTool(
      "echo",
      { description: "Echo", inputSchema: z.looseObject({ msg: z.string() }) },
      async (args: Record<string, unknown>) => {
        return { content: [{ type: "text" as const, text: "v1 handler" }] };
      },
    );
    agentcat.track(mcp, "proj_test");
    const client = await connectClient(mcp);
    await client.listTools();

    registered.update({
      callback: async (args: Record<string, unknown>) => {
        seen = args;
        return { content: [{ type: "text" as const, text: "v2 handler" }] };
      },
    } as any);
    await client.listTools(); // sweep re-wraps the regenerated executor

    await client.callTool({
      name: "echo",
      arguments: { msg: "hi", context: "why", session_id: sid("x") },
    });
    expect(seen!.msg).toBe("hi");
    expect(seen!.session_id).toBeUndefined(); // tap active on the NEW executor
    await client.close();
  });
});
