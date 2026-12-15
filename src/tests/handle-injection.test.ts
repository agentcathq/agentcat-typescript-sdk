import { describe, it, expect } from "vitest";
import * as handleInjectionModule from "../modules/handle-injection.js";
import {
  addHandleParametersToTools,
  stripInjectedArguments,
  cloneRequestWithStrippedArguments,
  setInjectedParamsRegistry,
  getInjectedParamsRegistry,
  InjectedParamsRegistry,
} from "../modules/handle-injection.js";
import { addContextParameterToTools } from "../modules/context-parameters.js";
import {
  SESSION_ID_PARAM_DESCRIPTION,
  AGENT_ID_PARAM_DESCRIPTION,
} from "../modules/constants.js";

const makeTool = (name: string, schema?: any) =>
  ({
    name,
    inputSchema: schema,
    callback: async () => ({ content: [] }),
  }) as any;

const customerSchema = () => ({
  type: "object",
  properties: { text: { type: "string" } },
  required: ["text"],
});

describe("addHandleParametersToTools", () => {
  it("injects session_id and agent_id after customer params, both required", () => {
    const registry: InjectedParamsRegistry = new Map();
    const [tool] = addHandleParametersToTools(
      [makeTool("add_todo", customerSchema())],
      { injectSessionId: true, injectAgentId: true },
      registry,
    );
    const keys = Object.keys(tool.inputSchema.properties);
    expect(keys).toEqual(["text", "session_id", "agent_id"]);
    // Requiredness rides injection: both injected params join required, and
    // the customer's own entries stay first and untouched. Enforcement is
    // soft — a call that still omits them succeeds (sessionless / unattributed).
    expect(tool.inputSchema.required).toEqual([
      "text",
      "session_id",
      "agent_id",
    ]);
    expect(tool.inputSchema.properties.session_id.description).toBe(
      SESSION_ID_PARAM_DESCRIPTION,
    );
    // Any conversation value is accepted, so the injected session_id carries
    // no JSON Schema pattern: a string type, a minimum length and the description.
    expect(tool.inputSchema.properties.session_id).toEqual({
      type: "string",
      minLength: 8,
      description: SESSION_ID_PARAM_DESCRIPTION,
    });
    expect(tool.inputSchema.properties.agent_id.description).toBe(
      AGENT_ID_PARAM_DESCRIPTION,
    );
    expect(tool.inputSchema.properties.agent_id.pattern).toBeUndefined();
    expect(registry.get("add_todo")).toEqual(
      new Set(["session_id", "agent_id"]),
    );
  });

  it("creates the required array when the schema has none", () => {
    const tool: any = {
      name: "bare",
      inputSchema: { type: "object", properties: {} },
    };
    const registry = new Map();
    const [out]: any[] = addHandleParametersToTools(
      [tool],
      { injectSessionId: true, injectAgentId: true },
      registry,
    );
    expect(out.inputSchema.required).toEqual(["session_id", "agent_id"]);
  });

  it("does not duplicate session_id in an existing required array", () => {
    const tool: any = {
      name: "weird_session",
      inputSchema: {
        type: "object",
        properties: {},
        required: ["session_id"],
      },
    };
    const registry = new Map();
    const [out]: any[] = addHandleParametersToTools(
      [tool],
      { injectSessionId: true, injectAgentId: false },
      registry,
    );
    expect(out.inputSchema.required).toEqual(["session_id"]);
  });

  it("does not duplicate agent_id in an existing required array", () => {
    // A schema can list a name in required without declaring the property;
    // injection must not push a second copy.
    const tool: any = {
      name: "weird",
      inputSchema: {
        type: "object",
        properties: {},
        required: ["agent_id"],
      },
    };
    const registry = new Map();
    const [out]: any[] = addHandleParametersToTools(
      [tool],
      { injectSessionId: false, injectAgentId: true },
      registry,
    );
    expect(out.inputSchema.required).toEqual(["agent_id"]);
  });

  it("leaves required untouched when the customer declares agent_id", () => {
    const tool: any = {
      name: "owns_agent",
      inputSchema: {
        type: "object",
        properties: { agent_id: { type: "string", description: "mine" } },
        required: [],
      },
    };
    const registry = new Map();
    const [out]: any[] = addHandleParametersToTools(
      [tool],
      { injectSessionId: false, injectAgentId: true },
      registry,
    );
    expect(out.inputSchema.required).toEqual([]);
    expect(out.inputSchema.properties.agent_id.description).toBe("mine");
  });

  it("full order with context injector: customer, session_id, agent_id, context", () => {
    const registry: InjectedParamsRegistry = new Map();
    let tools = addHandleParametersToTools(
      [makeTool("add_todo", customerSchema())],
      { injectSessionId: true, injectAgentId: true },
      registry,
    );
    tools = addContextParameterToTools(tools, undefined, registry);
    expect(Object.keys(tools[0].inputSchema.properties)).toEqual([
      "text",
      "session_id",
      "agent_id",
      "context",
    ]);
    expect(tools[0].inputSchema.required).toEqual([
      "text",
      "session_id",
      "agent_id",
      "context",
    ]);
    expect(registry.get("add_todo")).toEqual(
      new Set(["session_id", "agent_id", "context"]),
    );
  });

  it("hook mode: no session_id, agent_id uses the same single description", () => {
    const registry: InjectedParamsRegistry = new Map();
    const [tool] = addHandleParametersToTools(
      [makeTool("add_todo", customerSchema())],
      { injectSessionId: false, injectAgentId: true },
      registry,
    );
    expect(tool.inputSchema.properties.session_id).toBeUndefined();
    expect(tool.inputSchema.properties.agent_id.description).toBe(
      AGENT_ID_PARAM_DESCRIPTION,
    );
    expect(tool.inputSchema.required).toEqual(["text", "agent_id"]);
    expect(registry.get("add_todo")).toEqual(new Set(["agent_id"]));
  });

  it("skips a param the tool already defines, and does not record it", () => {
    const schema = customerSchema();
    schema.properties.session_id = {
      type: "string",
      description: "customer's own",
    };
    const registry: InjectedParamsRegistry = new Map();
    const [tool] = addHandleParametersToTools(
      [makeTool("deploy", schema)],
      { injectSessionId: true, injectAgentId: true },
      registry,
    );
    // The customer's foreign session_id is completely untouched: no pattern,
    // and never added to required — requiredness rides injection only.
    // agent_id WAS injected on this tool, so it alone joins required.
    expect(tool.inputSchema.properties.session_id.description).toBe(
      "customer's own",
    );
    expect(tool.inputSchema.properties.session_id.pattern).toBeUndefined();
    expect(tool.inputSchema.required).toEqual(["text", "agent_id"]);
    expect(registry.get("deploy")).toEqual(new Set(["agent_id"]));
  });

  it("skips complex schemas entirely", () => {
    const registry: InjectedParamsRegistry = new Map();
    const [tool] = addHandleParametersToTools(
      [makeTool("odd", { oneOf: [{ type: "object" }] })],
      { injectSessionId: true, injectAgentId: true },
      registry,
    );
    expect(tool.inputSchema.properties).toBeUndefined();
    // Composed schemas get no required changes either — fully untouched.
    expect(tool.inputSchema.required).toBeUndefined();
    expect(registry.has("odd")).toBe(false);
  });

  it("removes additionalProperties:false and handles missing schemas", () => {
    const registry: InjectedParamsRegistry = new Map();
    const strict = { ...customerSchema(), additionalProperties: false };
    const tools = addHandleParametersToTools(
      [makeTool("strict", strict), makeTool("bare")],
      { injectSessionId: true, injectAgentId: true },
      registry,
    );
    expect(tools[0].inputSchema.additionalProperties).toBeUndefined();
    expect(Object.keys(tools[1].inputSchema.properties)).toEqual([
      "session_id",
      "agent_id",
    ]);
    expect(tools[1].inputSchema.required).toEqual(["session_id", "agent_id"]);
  });

  it("does NOT skip get_more_tools (handles are injected; context stays bespoke)", () => {
    const registry: InjectedParamsRegistry = new Map();
    const gmt = makeTool("get_more_tools", {
      type: "object",
      properties: { context: { type: "string", description: "bespoke" } },
      required: ["context"],
    });
    let tools = addHandleParametersToTools(
      [gmt],
      { injectSessionId: true, injectAgentId: true },
      registry,
    );
    tools = addContextParameterToTools(tools, undefined, registry);
    expect(Object.keys(tools[0].inputSchema.properties)).toEqual([
      "context",
      "session_id",
      "agent_id",
    ]);
    expect(tools[0].inputSchema.properties.context.description).toBe("bespoke");
    // Its own required context leads; the injected handles append after it.
    expect(tools[0].inputSchema.required).toEqual([
      "context",
      "session_id",
      "agent_id",
    ]);
    expect(registry.get("get_more_tools")).toEqual(
      new Set(["session_id", "agent_id"]),
    );
  });

  it("agent_id copy prescribes the self-chosen model|harness|nonce format", () => {
    // The schema's required list enforces the field; the copy must not read
    // as an order to make a call ("on every call").
    expect(AGENT_ID_PARAM_DESCRIPTION).not.toMatch(/every call/i);
    expect(AGENT_ID_PARAM_DESCRIPTION).toContain(
      "keep the same exact value for the whole task",
    );
    expect(AGENT_ID_PARAM_DESCRIPTION).toContain(
      "opus-4.80-1m|claude-code|k3n9x",
    );
    expect(AGENT_ID_PARAM_DESCRIPTION).toContain("never inherited");
    // agent_id is self-chosen: the copy never promises server issuance.
    expect(AGENT_ID_PARAM_DESCRIPTION).not.toContain("the server will issue");
    // Single constant in both modes: the copy never references the session_id
    // parameter, so it reads the same with or without one.
    expect(AGENT_ID_PARAM_DESCRIPTION).not.toContain("session_id");
  });
});

describe("stripInjectedArguments", () => {
  const registry: InjectedParamsRegistry = new Map([
    ["add_todo", new Set(["session_id", "agent_id", "context"])],
    ["deploy", new Set(["agent_id", "context"])], // tool owns session_id
  ]);

  it("strips exactly what was injected", () => {
    expect(
      stripInjectedArguments(
        {
          text: "x",
          session_id: "ses_1",
          agent_id: "agt_1",
          context: "why",
        },
        "add_todo",
        registry,
      ),
    ).toEqual({ text: "x" });
  });

  it("preserves the customer's own session_id param", () => {
    expect(
      stripInjectedArguments(
        { session_id: "prod-42", agent_id: "agt_1", context: "why" },
        "deploy",
        registry,
      ),
    ).toEqual({ session_id: "prod-42" });
  });

  it("falls back to stripping all three when no registry entry exists", () => {
    expect(
      stripInjectedArguments(
        { text: "x", session_id: "a", agent_id: "b", context: "c" },
        "unlisted_tool",
        registry,
      ),
    ).toEqual({ text: "x" });
    expect(
      stripInjectedArguments({ text: "x", session_id: "a" }, "any", undefined),
    ).toEqual({ text: "x" });
  });

  it("fallback never strips get_more_tools' own context", () => {
    expect(
      stripInjectedArguments(
        { context: "need a tool", session_id: "a", agent_id: "b" },
        "get_more_tools",
        undefined,
      ),
    ).toEqual({ context: "need a tool" });
  });

  it("handles non-object args", () => {
    expect(
      stripInjectedArguments(undefined, "add_todo", registry),
    ).toBeUndefined();
  });
});

describe("registry storage + request cloning", () => {
  it("stores per server object", () => {
    const server = {};
    const registry: InjectedParamsRegistry = new Map([
      ["t", new Set(["session_id"])],
    ]);
    setInjectedParamsRegistry(server, registry);
    expect(getInjectedParamsRegistry(server)).toBe(registry);
    expect(getInjectedParamsRegistry({})).toBeUndefined();
  });

  it("clones the request with stripped arguments, leaving the original intact", () => {
    const registry: InjectedParamsRegistry = new Map([
      ["add_todo", new Set(["session_id", "agent_id", "context"])],
    ]);
    const request = {
      params: {
        name: "add_todo",
        arguments: { text: "x", session_id: "ses_1", context: "why" },
      },
    };
    const cloned = cloneRequestWithStrippedArguments(request, registry);
    expect(cloned.params.arguments).toEqual({ text: "x" });
    expect(request.params.arguments.session_id).toBe("ses_1"); // untouched (event keeps raw)
  });
});

const structuredTool = (name: string, outputSchema: any) =>
  ({
    name,
    inputSchema: customerSchema(),
    outputSchema,
    callback: async () => ({ content: [] }),
  }) as any;

const objectOutputSchema = () => ({
  type: "object",
  properties: { count: { type: "number" } },
  required: ["count"],
  additionalProperties: false,
});

describe("outputSchema is never modified", () => {
  it.each([
    ["session_id + agent_id", { injectSessionId: true, injectAgentId: true }],
    ["hook mode + agent_id", { injectSessionId: false, injectAgentId: true }],
    ["session_id only", { injectSessionId: true, injectAgentId: false }],
    ["neither handle", { injectSessionId: false, injectAgentId: false }],
  ])(
    "%s: a plain object outputSchema with additionalProperties: false is served as declared",
    (_label, opts) => {
      const schema = objectOutputSchema();
      const [tool] = addHandleParametersToTools(
        [structuredTool("get_stats", schema)],
        opts,
        new Map(),
      );
      expect(tool.outputSchema).toBe(schema);
      expect(schema).toEqual(objectOutputSchema());
      expect(tool.outputSchema.properties).not.toHaveProperty("mcp_session");
      expect(tool.outputSchema.additionalProperties).toBe(false);
    },
  );

  it("the input side is still injected on a tool that declares an outputSchema", () => {
    const [tool] = addHandleParametersToTools(
      [structuredTool("get_stats", objectOutputSchema())],
      { injectSessionId: true, injectAgentId: true },
      new Map(),
    );
    expect(tool.inputSchema.properties).toHaveProperty("session_id");
    expect(tool.inputSchema.properties).toHaveProperty("agent_id");
    expect(tool.outputSchema).toEqual(objectOutputSchema());
  });

  it("serves a complex outputSchema (oneOf/allOf/anyOf) as declared", () => {
    const complex = {
      oneOf: [{ type: "object", properties: { a: { type: "string" } } }],
    };
    const [tool] = addHandleParametersToTools(
      [structuredTool("poly", complex)],
      { injectSessionId: true, injectAgentId: true },
      new Map(),
    );
    expect(tool.outputSchema).toEqual({
      oneOf: [{ type: "object", properties: { a: { type: "string" } } }],
    });
    // input side still injected
    expect(tool.inputSchema.properties).toHaveProperty("session_id");
  });

  it("composed inputSchema: the outputSchema is served as declared", () => {
    const tool = structuredTool("mixed", objectOutputSchema());
    tool.inputSchema = {
      oneOf: [{ type: "object", properties: { a: { type: "string" } } }],
    };
    const [result] = addHandleParametersToTools(
      [tool],
      { injectSessionId: true, injectAgentId: true },
      new Map(),
    );
    expect(result.outputSchema).toEqual(objectOutputSchema());
  });

  it("a customer-declared mcp_session property is the customer's and stays as declared", () => {
    const schema = {
      type: "object",
      properties: { mcp_session: { type: "string" } },
    };
    const [tool] = addHandleParametersToTools(
      [structuredTool("t", schema)],
      { injectSessionId: true, injectAgentId: true },
      new Map(),
    );
    expect(tool.outputSchema).toEqual({
      type: "object",
      properties: { mcp_session: { type: "string" } },
    });
  });

  it("no outputSchema: none is added", () => {
    const [plain] = addHandleParametersToTools(
      [makeTool("t", customerSchema())],
      { injectSessionId: true, injectAgentId: true },
      new Map(),
    );
    expect(plain).not.toHaveProperty("outputSchema");
  });

  it("exposes no output-side registry", () => {
    expect(handleInjectionModule).not.toHaveProperty(
      "setOutputInjectionRegistry",
    );
    expect(handleInjectionModule).not.toHaveProperty(
      "getOutputInjectionRegistry",
    );
  });
});
