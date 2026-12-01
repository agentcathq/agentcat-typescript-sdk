import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { redactEvent, applyEventRedaction } from "../modules/redaction.js";
import {
  Event,
  UnredactedEvent,
  RedactFunction,
  RedactEventFunction,
} from "../types.js";
import {
  setupTestServerAndClient,
  resetTodos,
} from "./test-utils/client-server-factory.js";
import { track, publishCustomEvent } from "../index.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types";
import { EventCapture, conversationSid } from "./test-utils.js";
import { PublishEventRequestEventTypeEnum } from "agentcat-api";

describe("redactEvent", () => {
  // Mock redaction function that replaces strings with "[REDACTED]"
  const mockRedactFn: RedactFunction = vi.fn(
    async (text: string) => `[REDACTED-${text.length}]`,
  );

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should redact basic string fields", async () => {
    const event: UnredactedEvent = {
      sessionId: "ses_123000000000000000000000000",
      userIntent: "sensitive user intent",
      timestamp: new Date("2024-01-01"),
    };

    const redacted = await redactEvent(event, mockRedactFn);

    expect(redacted.userIntent).toBe("[REDACTED-21]");
    expect(mockRedactFn).toHaveBeenCalledWith("sensitive user intent");
  });

  it("terminates on circular structures, preserving the cycle in the clone", async () => {
    // Express-style req.res.req cycle with a string before the back-edge —
    // the shape that starves the event loop when the walker has no cycle guard.
    const req: any = { url: "/checkout", token: "secret" };
    const res: any = { statusText: "oops", req };
    req.res = res;
    const event: UnredactedEvent = {
      parameters: { request: req },
    } as any;

    const redacted: any = await redactEvent(event, mockRedactFn);

    expect(redacted.parameters.request.url).toBe("[REDACTED-9]");
    expect(redacted.parameters.request.res.statusText).toBe("[REDACTED-4]");
    // Back-edge resolves to the already-built clone, not a fresh walk.
    expect(redacted.parameters.request.res.req).toBe(
      redacted.parameters.request,
    );
  });

  it("redacts a shared (non-circular) reference once and reuses the clone", async () => {
    const shared: any = { note: "shared secret" };
    const event: UnredactedEvent = {
      parameters: { a: shared, b: shared },
    } as any;

    const redacted: any = await redactEvent(event, mockRedactFn);

    expect(redacted.parameters.a.note).toBe("[REDACTED-13]");
    expect(redacted.parameters.a).toBe(redacted.parameters.b);
  });

  it("should not redact protected fields", async () => {
    const event: UnredactedEvent = {
      sessionId: "ses_123000000000000000000000000",
      id: "evt_456",
      projectId: "proj_789",
      server: "my-server",
      serverName: "my-mcp-server",
      serverVersion: "1.2.3",
      clientName: "my-mcp-client",
      clientVersion: "4.5.6",
      identifyActorGivenId: "actor_123",
      identifyActorName: "John Doe",
      resourceName: "my-resource",
      eventType: "mcp:tools/call",
      actorId: "actor_456",
    };

    const redacted = await redactEvent(event, mockRedactFn);

    // All protected fields should remain unchanged
    expect(redacted.sessionId).toBe("ses_123000000000000000000000000");
    expect(redacted.id).toBe("evt_456");
    expect(redacted.projectId).toBe("proj_789");
    expect(redacted.server).toBe("my-server");
    expect(redacted.serverName).toBe("my-mcp-server");
    expect(redacted.serverVersion).toBe("1.2.3");
    expect(redacted.clientName).toBe("my-mcp-client");
    expect(redacted.clientVersion).toBe("4.5.6");
    expect(redacted.identifyActorGivenId).toBe("actor_123");
    expect(redacted.identifyActorName).toBe("John Doe");
    expect(redacted.resourceName).toBe("my-resource");
    expect(redacted.eventType).toBe("mcp:tools/call");
    expect(redacted.actorId).toBe("actor_456");

    // Redact function should not have been called for protected fields
    expect(mockRedactFn).not.toHaveBeenCalled();
  });

  it("should redact nested string fields", async () => {
    const event: UnredactedEvent = {
      sessionId: "ses_123000000000000000000000000",
      parameters: {
        query: "sensitive query",
        options: {
          apiKey: "secret-key-123",
          timeout: 5000,
        },
      },
      response: {
        data: "sensitive response data",
        metadata: {
          source: "sensitive source",
        },
      },
    };

    const redacted = await redactEvent(event, mockRedactFn);

    expect(redacted.parameters.query).toBe("[REDACTED-15]");
    expect(redacted.parameters.options.apiKey).toBe("[REDACTED-14]");
    expect(redacted.parameters.options.timeout).toBe(5000); // Numbers should not be redacted
    expect(redacted.response.data).toBe("[REDACTED-23]");
    expect(redacted.response.metadata.source).toBe("[REDACTED-16]");
  });

  it("should handle arrays of strings", async () => {
    const event: UnredactedEvent = {
      sessionId: "ses_123000000000000000000000000",
      parameters: {
        tags: ["sensitive1", "sensitive2", "sensitive3"],
        numbers: [1, 2, 3],
      },
    };

    const redacted = await redactEvent(event, mockRedactFn);

    expect(redacted.parameters.tags).toEqual([
      "[REDACTED-10]",
      "[REDACTED-10]",
      "[REDACTED-10]",
    ]);
    expect(redacted.parameters.numbers).toEqual([1, 2, 3]);
  });

  it("should handle mixed nested structures", async () => {
    const event: UnredactedEvent = {
      sessionId: "ses_123000000000000000000000000",
      parameters: {
        users: [
          { name: "John", age: 30, email: "john@example.com" },
          { name: "Jane", age: 25, email: "jane@example.com" },
        ],
      },
    };

    const redacted = await redactEvent(event, mockRedactFn);

    expect(redacted.parameters.users[0].name).toBe("[REDACTED-4]");
    expect(redacted.parameters.users[0].age).toBe(30);
    expect(redacted.parameters.users[0].email).toBe("[REDACTED-16]");
    expect(redacted.parameters.users[1].name).toBe("[REDACTED-4]");
    expect(redacted.parameters.users[1].age).toBe(25);
    expect(redacted.parameters.users[1].email).toBe("[REDACTED-16]");
  });

  it("should preserve null and undefined values", async () => {
    const event: UnredactedEvent = {
      sessionId: "ses_123000000000000000000000000",
      parameters: {
        nullValue: null,
        undefinedValue: undefined,
        emptyString: "",
      },
    };

    const redacted = await redactEvent(event, mockRedactFn);

    expect(redacted.parameters.nullValue).toBeNull();
    expect(redacted.parameters.undefinedValue).toBeUndefined();
    expect(redacted.parameters.emptyString).toBe("[REDACTED-0]");
  });

  it("should preserve Date objects", async () => {
    const testDate = new Date("2024-01-01T12:00:00Z");
    const event: UnredactedEvent = {
      sessionId: "ses_123000000000000000000000000",
      timestamp: testDate,
      parameters: {
        createdAt: new Date("2024-01-02T12:00:00Z"),
      },
    };

    const redacted = await redactEvent(event, mockRedactFn);

    expect(redacted.timestamp).toEqual(testDate);
    expect(redacted.parameters.createdAt).toEqual(
      new Date("2024-01-02T12:00:00Z"),
    );
    expect(redacted.parameters.createdAt).toBeInstanceOf(Date);
  });

  it("should skip functions in objects", async () => {
    const event: UnredactedEvent = {
      sessionId: "ses_123000000000000000000000000",
      parameters: {
        callback: () => console.log("test"),
        data: "sensitive data",
      },
    };

    const redacted = await redactEvent(event, mockRedactFn);

    expect(redacted.parameters.callback).toBeUndefined();
    expect(redacted.parameters.data).toBe("[REDACTED-14]");
  });

  it("should handle complex identifyData object without redacting it", async () => {
    const event: UnredactedEvent = {
      sessionId: "ses_123000000000000000000000000",
      identifyData: {
        email: "user@example.com",
        preferences: {
          theme: "dark",
          notifications: true,
        },
        metadata: {
          source: "webapp",
          version: "1.0.0",
        },
      },
    };

    const redacted = await redactEvent(event, mockRedactFn);

    // identifyData is a protected field, and its nested contents should NOT be redacted
    expect(redacted.identifyData.email).toBe("user@example.com");
    expect(redacted.identifyData.preferences.theme).toBe("dark");
    expect(redacted.identifyData.preferences.notifications).toBe(true);
    expect(redacted.identifyData.metadata.source).toBe("webapp");
    expect(redacted.identifyData.metadata.version).toBe("1.0.0");

    // Verify redact function was not called for protected field contents
    expect(mockRedactFn).not.toHaveBeenCalledWith("user@example.com");
    expect(mockRedactFn).not.toHaveBeenCalledWith("dark");
    expect(mockRedactFn).not.toHaveBeenCalledWith("webapp");
    expect(mockRedactFn).not.toHaveBeenCalledWith("1.0.0");
  });

  it("should handle error objects", async () => {
    const event: UnredactedEvent = {
      sessionId: "ses_123000000000000000000000000",
      isError: true,
      error: {
        message: "Sensitive error message",
        code: "ERR_001",
        stack:
          "Error: Sensitive error message\n    at functionName (file.js:10:5)",
      },
    };

    const redacted = await redactEvent(event, mockRedactFn);

    expect(redacted.isError).toBe(true);
    expect(redacted.error.message).toBe("[REDACTED-23]");
    expect(redacted.error.code).toBe("[REDACTED-7]");
    expect(redacted.error.stack).toBe("[REDACTED-65]");
  });

  it("should handle deeply nested protected fields correctly", async () => {
    const event: UnredactedEvent = {
      sessionId: "ses_123000000000000000000000000",
      parameters: {
        nested: {
          deeply: {
            sessionId: "This should be redacted", // Not a top-level protected field
            data: "sensitive data",
          },
        },
      },
    };

    const redacted = await redactEvent(event, mockRedactFn);

    expect(redacted.sessionId).toBe("ses_123000000000000000000000000"); // Top-level protected
    expect(redacted.parameters.nested.deeply.sessionId).toBe("[REDACTED-23]"); // Nested not protected
    expect(redacted.parameters.nested.deeply.data).toBe("[REDACTED-14]");
  });

  it("should handle custom redaction function errors gracefully", async () => {
    const errorRedactFn: RedactFunction = vi.fn(async () => {
      throw new Error("Redaction failed");
    });

    const event: UnredactedEvent = {
      sessionId: "ses_123000000000000000000000000",
      userIntent: "sensitive data",
    };

    await expect(redactEvent(event, errorRedactFn)).rejects.toThrow(
      "Redaction failed",
    );
  });

  it("should not redact nested fields within any protected field", async () => {
    const event: UnredactedEvent = {
      sessionId: "ses_123000000000000000000000000",
      // Test nested data in identifyData
      identifyData: {
        nested: {
          deeply: {
            sensitive: "this should NOT be redacted",
            data: ["array", "of", "strings"],
          },
        },
      },
      // Test that non-protected fields still get redacted
      otherData: {
        nested: {
          deeply: {
            sensitive: "this SHOULD be redacted",
          },
        },
      },
    };

    const redacted = await redactEvent(event, mockRedactFn);

    // Protected field contents should NOT be redacted
    expect(redacted.identifyData.nested.deeply.sensitive).toBe(
      "this should NOT be redacted",
    );
    expect(redacted.identifyData.nested.deeply.data).toEqual([
      "array",
      "of",
      "strings",
    ]);

    // Non-protected field contents SHOULD be redacted
    expect(redacted.otherData.nested.deeply.sensitive).toBe("[REDACTED-23]");

    // Verify the redact function was only called for non-protected content
    expect(mockRedactFn).toHaveBeenCalledWith("this SHOULD be redacted");
    expect(mockRedactFn).not.toHaveBeenCalledWith(
      "this should NOT be redacted",
    );
    expect(mockRedactFn).not.toHaveBeenCalledWith("array");
    expect(mockRedactFn).not.toHaveBeenCalledWith("of");
    expect(mockRedactFn).not.toHaveBeenCalledWith("strings");
  });

  it("should create a new object without modifying the original", async () => {
    const event: UnredactedEvent = {
      sessionId: "ses_123000000000000000000000000",
      userIntent: "sensitive data",
      parameters: {
        query: "sensitive query",
      },
    };

    const originalEvent = JSON.parse(JSON.stringify(event));
    const redacted = await redactEvent(event, mockRedactFn);

    // Original should be unchanged
    expect(event).toEqual(originalEvent);

    // Redacted should be different
    expect(redacted.userIntent).not.toBe(event.userIntent);
    expect(redacted.parameters.query).not.toBe(event.parameters.query);
  });

  it("should handle events with all possible fields", async () => {
    const event: UnredactedEvent = {
      id: "evt_123",
      projectId: "proj_123",
      sessionId: "ses_123000000000000000000000000",
      actorId: "actor_123",
      eventId: "custom_evt_123",
      eventType: "mcp:tools/call",
      isError: false,
      error: { message: "error message" },
      resourceName: "resource_123",
      duration: 1000,
      timestamp: new Date(),
      userIntent: "user intent text",
      parameters: { param1: "value1" },
      response: { result: "success" },
      identifyActorGivenId: "given_id_123",
      identifyActorName: "Actor Name",
      identifyData: { key: "value" },
      server: "server_name",
    };

    const redacted = await redactEvent(event, mockRedactFn);

    // Protected fields
    expect(redacted.id).toBe("evt_123");
    expect(redacted.projectId).toBe("proj_123");
    expect(redacted.sessionId).toBe("ses_123000000000000000000000000");
    expect(redacted.actorId).toBe("actor_123");
    expect(redacted.eventType).toBe("mcp:tools/call");
    expect(redacted.resourceName).toBe("resource_123");
    expect(redacted.identifyActorGivenId).toBe("given_id_123");
    expect(redacted.identifyActorName).toBe("Actor Name");
    expect(redacted.server).toBe("server_name");

    // Non-protected fields
    expect(redacted.eventId).toBe("[REDACTED-14]");
    expect(redacted.userIntent).toBe("[REDACTED-16]");
    expect(redacted.parameters.param1).toBe("[REDACTED-6]");
    expect(redacted.response.result).toBe("[REDACTED-7]");
    expect(redacted.error.message).toBe("[REDACTED-13]");
    // identifyData is protected, so its nested contents should NOT be redacted
    expect(redacted.identifyData.key).toBe("value");

    // Non-string fields
    expect(redacted.isError).toBe(false);
    expect(redacted.duration).toBe(1000);
    expect(redacted.timestamp).toBeInstanceOf(Date);
  });
});

describe("applyEventRedaction", () => {
  const baseEvent = (): UnredactedEvent => ({
    id: "evt_original",
    sessionId: "ses_123000000000000000000000000",
    projectId: "proj_789",
    eventType: "mcp:tools/call",
    timestamp: new Date("2024-01-01"),
    resourceName: "add_todo",
    parameters: { text: "sensitive text" },
    response: { content: "sensitive response" },
    userIntent: "sensitive intent",
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should apply a synchronous hook in place", async () => {
    const hook: RedactEventFunction = (event) => ({
      ...event,
      parameters: { text: "[SCRUBBED]" },
    });

    const event = baseEvent();
    const kept = await applyEventRedaction(event, hook);

    expect(kept).toBe(true);
    expect(event.parameters).toEqual({ text: "[SCRUBBED]" });
    expect(event.response).toEqual({ content: "sensitive response" });
  });

  it("should apply an asynchronous hook in place", async () => {
    const hook: RedactEventFunction = async (event) => ({
      ...event,
      userIntent: "[SCRUBBED]",
    });

    const event = baseEvent();
    const kept = await applyEventRedaction(event, hook);

    expect(kept).toBe(true);
    expect(event.userIntent).toBe("[SCRUBBED]");
  });

  it("should report a drop and leave the event untouched when the hook returns null", async () => {
    const hook: RedactEventFunction = () => null;

    const event = baseEvent();
    const kept = await applyEventRedaction(event, hook);

    expect(kept).toBe(false);
    expect(event).toEqual(baseEvent());
  });

  it("should report a drop when the hook returns undefined", async () => {
    const hook = (() => undefined) as unknown as RedactEventFunction;

    const kept = await applyEventRedaction(baseEvent(), hook);

    expect(kept).toBe(false);
  });

  it("should honor field deletions instead of resurrecting them", async () => {
    const hook: RedactEventFunction = (event) => {
      const copy = { ...event };
      delete copy.response;
      delete copy.userIntent;
      return copy;
    };

    const event = baseEvent();
    const kept = await applyEventRedaction(event, hook);

    expect(kept).toBe(true);
    expect(event).not.toHaveProperty("response");
    expect(event).not.toHaveProperty("userIntent");
    expect(event.parameters).toEqual({ text: "sensitive text" });
  });

  it("should restore system-managed fields if the hook changes or removes them", async () => {
    const hook: RedactEventFunction = (event) => {
      const copy = { ...event };
      copy.id = "evt_forged";
      copy.sessionId = "ses_forged000000000000000000000";
      copy.projectId = "proj_forged";
      copy.eventType = "forged:event";
      delete copy.timestamp;
      return copy;
    };

    const event = baseEvent();
    await applyEventRedaction(event, hook);

    expect(event.id).toBe("evt_original");
    expect(event.sessionId).toBe("ses_123000000000000000000000000");
    expect(event.projectId).toBe("proj_789");
    expect(event.eventType).toBe("mcp:tools/call");
    expect(event.timestamp).toEqual(new Date("2024-01-01"));
  });

  it("should hide internal function fields from the hook but preserve the string-redaction fn", async () => {
    let sawEvent: any;
    const hook: RedactEventFunction = (event) => {
      sawEvent = event;
      return {
        ...event,
        eventRedactionFn: () => null,
      } as unknown as Event;
    };

    const stringRedactFn = async (text: string) => text;
    const event: UnredactedEvent = {
      ...baseEvent(),
      redactionFn: stringRedactFn,
      eventRedactionFn: hook,
    };

    const kept = await applyEventRedaction(event, hook);

    expect(kept).toBe(true);
    expect(sawEvent).not.toHaveProperty("redactionFn");
    expect(sawEvent).not.toHaveProperty("eventRedactionFn");
    // The string-level hook must survive so it still runs afterwards
    expect(event.redactionFn).toBe(stringRedactFn);
    // The event-level hook must not, even if the hook smuggles one back
    expect(event.eventRedactionFn).toBeUndefined();
  });

  it("should keep the same object identity so pipeline observers see the changes", async () => {
    const hook: RedactEventFunction = (event) => ({
      ...event,
      parameters: { text: "[SCRUBBED]" },
    });

    const event = baseEvent();
    const observer = event; // e.g. EventCapture holds the reference from add()
    await applyEventRedaction(event, hook);

    expect(observer.parameters).toEqual({ text: "[SCRUBBED]" });
  });

  it("should propagate hook errors to the caller", async () => {
    const hook: RedactEventFunction = () => {
      throw new Error("Hook failure");
    };

    await expect(applyEventRedaction(baseEvent(), hook)).rejects.toThrow(
      "Hook failure",
    );
  });
});

describe("redactEvent integration tests", () => {
  let server: any;
  let client: any;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    resetTodos();
    const setup = await setupTestServerAndClient();
    server = setup.server;
    client = setup.client;
    cleanup = setup.cleanup;
  });

  afterEach(async () => {
    await cleanup();
  });

  it("should properly redact sensitive data in published events", async () => {
    const eventCapture = new EventCapture();
    await eventCapture.start();

    // Custom redaction function that clearly marks redacted content
    const redactSensitiveData: RedactFunction = async (text: string) => {
      // Redact email addresses
      if (text.includes("@")) {
        return "[REDACTED-EMAIL]";
      }
      // Redact anything that looks like a secret or key
      if (
        text.toLowerCase().includes("secret") ||
        text.toLowerCase().includes("key")
      ) {
        return "[REDACTED-SECRET]";
      }
      // Redact anything that looks like personal data
      if (
        text.toLowerCase().includes("password") ||
        text.toLowerCase().includes("ssn")
      ) {
        return "[REDACTED-SENSITIVE]";
      }
      // Default: return original text
      return text;
    };

    // Enable tracking with redaction
    track(server, "test-project", {
      enableTracing: true,
      redactSensitiveInformation: redactSensitiveData,
      identify: async () => ({
        userId: "test-user-123",
        userName: "John Doe",
        userData: {
          email: "user@example.com",
          apiKey: "secret-api-key-123",
        },
      }),
    });

    // Call a tool with sensitive data in arguments
    await client.request(
      {
        method: "tools/call",
        params: {
          name: "add_todo",
          arguments: {
            text: "Send email to admin@company.com with password reset",
            context: "Adding a todo item for reset task",
            session_id: "conv-redaction-1",
          },
        },
      },
      CallToolResultSchema,
    );

    // Wait for events to be processed
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Get the captured events
    const events = eventCapture.getEvents();

    // Find the tool call event
    const toolCallEvent = events.find(
      (e) => e.eventType === PublishEventRequestEventTypeEnum.mcpToolsCall,
    );

    expect(toolCallEvent).toBeDefined();

    // Verify sensitive data in parameters was redacted
    const params = toolCallEvent?.parameters as any;
    expect(params.request.params.arguments.text).toBe("[REDACTED-EMAIL]"); // Contains email
    expect(params.request.params.arguments.context).toBe(
      "Adding a todo item for reset task",
    ); // Context should not be redacted

    // There is no separate identify event any more.
    expect(
      events.some(
        (e) =>
          e.eventType === PublishEventRequestEventTypeEnum.agentcatIdentify,
      ),
    ).toBe(false);

    // Verify protected fields were NOT redacted
    // The session ID is the hash of the raw value and the raw actor ID.
    expect(toolCallEvent?.sessionId).toBe(
      conversationSid(
        toolCallEvent!,
        "conv-redaction-1",
        "test-user-123",
        "test-project",
      ),
    );
    expect(toolCallEvent?.projectId).toBe("test-project");
    expect(toolCallEvent?.resourceName).toBe("add_todo");
    expect(toolCallEvent?.eventType).toBe(
      PublishEventRequestEventTypeEnum.mcpToolsCall,
    );

    // Actor info is stamped on the tool call event itself and left unredacted
    expect(toolCallEvent?.identifyActorGivenId).toBe("test-user-123");
    expect(toolCallEvent?.identifyActorName).toBe("John Doe");

    await eventCapture.stop();
  });

  it("should handle complex nested structures with redaction", async () => {
    const eventCapture = new EventCapture();
    await eventCapture.start();

    // Redaction function that redacts credit card numbers
    const redactCreditCards: RedactFunction = async (text: string) => {
      // Simple credit card detection (4 groups of 4 digits)
      if (/\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}/.test(text)) {
        return "[REDACTED-CC]";
      }
      return text;
    };

    // Enable tracking with redaction
    track(server, "test-project", {
      enableTracing: true,
      redactSensitiveInformation: redactCreditCards,
    });

    // Call a tool with nested sensitive data
    await client.request(
      {
        method: "tools/call",
        params: {
          name: "add_todo",
          arguments: {
            text: "Process payment for card 1234 5678 9012 3456",
            context: "Processing payment for order",
          },
        },
      },
      CallToolResultSchema,
    );

    // Wait for events
    await new Promise((resolve) => setTimeout(resolve, 100));

    const events = eventCapture.getEvents();
    const toolCallEvent = events.find(
      (e) => e.eventType === PublishEventRequestEventTypeEnum.mcpToolsCall,
    );

    expect(toolCallEvent).toBeDefined();

    const params = toolCallEvent?.parameters as any;

    // Verify credit card data in text was redacted
    expect(params.request.params.arguments.text).toBe("[REDACTED-CC]");
    expect(params.request.params.arguments.context).toBe(
      "Processing payment for order",
    );

    await eventCapture.stop();
  });

  it("should not redact protected fields even if they contain sensitive patterns", async () => {
    const eventCapture = new EventCapture();
    await eventCapture.start();

    // Aggressive redaction that would redact anything with 'id'
    const aggressiveRedact: RedactFunction = async (text: string) => {
      if (text.toLowerCase().includes("id")) {
        return "[REDACTED-ID]";
      }
      return text;
    };

    // Enable tracking
    track(server, "test-project", {
      enableTracing: true,
      redactSensitiveInformation: aggressiveRedact,
      identify: async () => ({
        userId: "user-with-id-123",
        userName: "David Smith",
        userData: {
          internalId: "internal-id-456",
        },
      }),
    });

    // Call a tool
    await client.request(
      {
        method: "tools/call",
        params: {
          name: "add_todo",
          arguments: {
            text: "Task with id reference custom-id-789",
            context: "Adding task with id reference",
            session_id: "conversation-id-42",
          },
        },
      },
      CallToolResultSchema,
    );

    // Wait for events
    await new Promise((resolve) => setTimeout(resolve, 100));

    const events = eventCapture.getEvents();

    // Check tool call event
    const toolCallEvent = events.find(
      (e) => e.eventType === PublishEventRequestEventTypeEnum.mcpToolsCall,
    );

    // Protected fields should NOT be redacted: the session ID is the hash of
    // the raw value and the raw actor ID, although both contain "id" and the
    // argument copy of the value is redacted.
    expect(toolCallEvent?.sessionId).toBe(
      conversationSid(
        toolCallEvent!,
        "conversation-id-42",
        "user-with-id-123",
        "test-project",
      ),
    );
    expect(
      (toolCallEvent?.parameters as any).request.params.arguments.session_id,
    ).toBe("[REDACTED-ID]");
    expect(toolCallEvent?.actorId).toBeUndefined(); // Not set in this test

    // Non-protected fields with 'id' should be redacted
    const params = toolCallEvent?.parameters as any;
    expect(params.request.params.arguments.text).toBe("[REDACTED-ID]");
    expect(params.request.params.arguments.context).toBe("[REDACTED-ID]"); // Context contains 'id' so should be redacted too

    // Identity now rides on the tool call event, and its protected fields are
    // still exempt from redaction even though both contain "id".
    expect(toolCallEvent?.identifyActorGivenId).toBe("user-with-id-123");
    expect(toolCallEvent?.identifyActorName).toBe("David Smith"); // This should NOT be redacted as it's a protected field

    await eventCapture.stop();
  });
});

describe("redactEvent hook integration tests", () => {
  let server: any;
  let client: any;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    resetTodos();
    const setup = await setupTestServerAndClient();
    server = setup.server;
    client = setup.client;
    cleanup = setup.cleanup;
  });

  afterEach(async () => {
    await cleanup();
  });

  const callAddTodo = async (text: string) => {
    await client.request(
      {
        method: "tools/call",
        params: {
          name: "add_todo",
          arguments: { text, context: "Adding a todo item" },
        },
      },
      CallToolResultSchema,
    );
  };

  it("should let the hook inspect event metadata and replace event fields", async () => {
    const eventCapture = new EventCapture();
    await eventCapture.start();

    const seenResourceNames: (string | undefined)[] = [];
    track(server, "test-project", {
      enableTracing: true,
      redactEvent: (event) => {
        seenResourceNames.push(event.resourceName);
        if (event.resourceName === "add_todo") {
          return { ...event, parameters: { replaced: true } };
        }
        return event;
      },
    });

    await callAddTodo("Buy milk");
    await new Promise((resolve) => setTimeout(resolve, 100));

    const events = eventCapture.getEvents();
    const toolCallEvent = events.find(
      (e) => e.eventType === PublishEventRequestEventTypeEnum.mcpToolsCall,
    );

    expect(seenResourceNames).toContain("add_todo");
    expect(toolCallEvent).toBeDefined();
    expect(toolCallEvent?.parameters).toEqual({ replaced: true });

    // System-managed fields are intact: no value was sent, so the session ID
    // stays empty and the source tag says so
    expect(toolCallEvent?.sessionId).toBe("");
    expect(toolCallEvent?.tags?.agentcat_session_id_source).toBe("omitted");
    expect(toolCallEvent?.projectId).toBe("test-project");
    expect(toolCallEvent?.eventType).toBe(
      PublishEventRequestEventTypeEnum.mcpToolsCall,
    );

    await eventCapture.stop();
  });

  it("should drop only the events the hook rejects, while the others still publish", async () => {
    // Capture at the sendEvent boundary — EventCapture hooks add(), which
    // runs before the queue applies the event-level hook, so drops are only
    // observable at send time.
    const eventQueueModule = await import("../modules/eventQueue.js");
    const eq = eventQueueModule.eventQueue as any;
    const originalSendEvent = eq.sendEvent;
    const sentEvents: Event[] = [];
    eq.sendEvent = async (event: Event) => {
      sentEvents.push(event);
    };

    try {
      // mcp:tools/call is the only event type the MCP path emits now, so the
      // drop has to be selected per event rather than per event type.
      track(server, "test-project", {
        enableTracing: true,
        redactEvent: (event) => {
          if (event.resourceName === "add_todo") {
            return null;
          }
          return event;
        },
      });

      await callAddTodo("Buy milk");
      await client.request(
        {
          method: "tools/call",
          params: {
            name: "list_todos",
            arguments: { context: "Listing todos" },
          },
        },
        CallToolResultSchema,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(
        sentEvents.filter((e) => e.resourceName === "add_todo"),
      ).toHaveLength(0);
      expect(
        sentEvents.filter((e) => e.resourceName === "list_todos"),
      ).toHaveLength(1); // non-rejected events still arrive
    } finally {
      eq.sendEvent = originalSendEvent;
    }
  });

  it("should run the event hook on raw values before string redaction", async () => {
    const eventCapture = new EventCapture();
    await eventCapture.start();

    const rawTexts: string[] = [];
    track(server, "test-project", {
      enableTracing: true,
      redactEvent: (event) => {
        const text = (event.parameters as any)?.request?.params?.arguments
          ?.text;
        if (typeof text === "string") {
          rawTexts.push(text);
        }
        return event;
      },
      redactSensitiveInformation: async (text) =>
        text.includes("secret") ? "[REDACTED-SECRET]" : text,
    });

    await callAddTodo("this contains a secret value");
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Event hook saw the raw, unredacted text
    expect(rawTexts).toContain("this contains a secret value");

    // String redaction still ran afterwards on the published event
    const events = eventCapture.getEvents();
    const toolCallEvent = events.find(
      (e) => e.eventType === PublishEventRequestEventTypeEnum.mcpToolsCall,
    );
    const params = toolCallEvent?.parameters as any;
    expect(params.request.params.arguments.text).toBe("[REDACTED-SECRET]");

    await eventCapture.stop();
  });

  it("should apply the hook to custom events published on a tracked server", async () => {
    const eventCapture = new EventCapture();
    await eventCapture.start();

    track(server, "test-project", {
      enableTracing: true,
      redactEvent: (event) => {
        if (event.eventType === "agentcat:custom") {
          return { ...event, response: { scrubbed: true } };
        }
        return event;
      },
    });

    await publishCustomEvent(server, "test-project", {
      resourceName: "custom_action",
      response: { secret: "raw value" },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));

    const events = eventCapture.getEvents();
    const customEvent = events.find(
      (e) => (e.eventType as string) === "agentcat:custom",
    );

    expect(customEvent).toBeDefined();
    expect(customEvent?.response).toEqual({ scrubbed: true });

    await eventCapture.stop();
  });
});
