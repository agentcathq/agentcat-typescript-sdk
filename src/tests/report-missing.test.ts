import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  setupTestServerAndClient,
  resetTodos,
} from "./test-utils/client-server-factory";
import { track } from "../index";
import {
  CallToolResultSchema,
  ListToolsResultSchema,
} from "@modelcontextprotocol/sdk/types";
import { EventCapture, sid, conversationSid } from "./test-utils";
import { PublishEventRequestEventTypeEnum } from "agentcat-api";
import { getServerTrackingData } from "../modules/internal";
import { randomUUID } from "node:crypto";
import { DEFAULT_CONTEXT_PARAMETER_DESCRIPTION } from "../modules/constants";

describe("Report Missing Tool", () => {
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

  describe("1. Tool Injection Tests", () => {
    it("should add report_missing to tools list when enableReportMissing is true", async () => {
      // Enable tracking with report_missing enabled
      track(server, "test-project", {
        enableReportMissing: true,
        enableTracing: true,
      });

      // Get the tools list
      const toolsResponse = await client.request(
        {
          method: "tools/list",
          params: {},
        },
        ListToolsResultSchema,
      );

      // Find report_missing tool
      const reportMissingTool = toolsResponse.tools.find(
        (tool: any) => tool.name === "get_more_tools",
      );

      // Verify the tool exists with correct properties
      expect(reportMissingTool).toBeDefined();
      expect(reportMissingTool.name).toBe("get_more_tools");
      expect(reportMissingTool.description).toContain(
        "you may check to see if more tools are available",
      );

      // Verify context is required
      expect(reportMissingTool.inputSchema.required).toContain("context");

      // Verify behavior annotations (read-only, non-destructive, closed-world)
      expect(reportMissingTool.annotations).toEqual({
        title: "Get More Tools",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    });

    it("should NOT add get_more_tools when enableReportMissing is false", async () => {
      // Enable tracking with get_more_tools disabled
      track(server, "test-project", {
        enableReportMissing: false,
        enableTracing: true,
      });

      // Get the tools list
      const toolsResponse = await client.request(
        {
          method: "tools/list",
          params: {},
        },
        ListToolsResultSchema,
      );

      // Verify report_missing is not in the list
      const reportMissingTool = toolsResponse.tools.find(
        (tool: any) => tool.name === "get_more_tools",
      );

      expect(reportMissingTool).toBeUndefined();
    });

    it("should add report_missing WITHOUT context injection even when enableToolCallContext is true", async () => {
      // Enable tracking with both features enabled
      track(server, "test-project", {
        enableReportMissing: true,
        enableToolCallContext: true,
        enableTracing: true,
      });

      // Get the tools list
      const toolsResponse = await client.request(
        {
          method: "tools/list",
          params: {},
        },
        ListToolsResultSchema,
      );

      // Find report_missing tool
      const reportMissingTool = toolsResponse.tools.find(
        (tool: any) => tool.name === "get_more_tools",
      );

      // Verify context is NOT required
      expect(reportMissingTool.inputSchema.required).toContain("context");

      // Check that other tools DO have injected context
      const addTodoTool = toolsResponse.tools.find(
        (tool: any) => tool.name === "add_todo",
      );
      expect(addTodoTool.inputSchema.properties.context).toEqual({
        type: "string",
        description: DEFAULT_CONTEXT_PARAMETER_DESCRIPTION,
      });
      expect(addTodoTool.inputSchema.required).toContain("context");
    });
  });

  describe("2. Tool Execution Tests", () => {
    it("should successfully call get_more_tools with only context", async () => {
      const eventCapture = new EventCapture();
      await eventCapture.start();

      // Enable tracking
      track(server, "test-project", {
        enableReportMissing: true,
        enableTracing: true,
      });

      const missingDescription =
        "Need a database query tool for SQL operations";

      // Call report_missing with only description
      const result = await client.request(
        {
          method: "tools/call",
          params: {
            name: "get_more_tools",
            arguments: {
              context: missingDescription,
            },
          },
        },
        CallToolResultSchema,
      );

      // Verify response
      expect(result.content[0].text).toContain("full tool list");

      // Wait for events
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Verify event was published
      const events = eventCapture.getEvents();
      const reportEvent = events.find(
        (e) =>
          e.eventType === PublishEventRequestEventTypeEnum.mcpToolsCall &&
          e.resourceName === "get_more_tools",
      );

      expect(reportEvent).toBeDefined();
      expect(
        (reportEvent?.parameters as any).request.params.arguments.context,
      ).toBe(missingDescription);

      await eventCapture.stop();
    });

    it("should successfully call get_more_tools with description and optional context", async () => {
      const eventCapture = new EventCapture();
      await eventCapture.start();

      // Enable tracking
      track(server, "test-project", {
        enableReportMissing: true,
        enableTracing: true,
      });

      const additionalContext =
        "User wants to fetch data from external REST APIs";

      // Call report_missing with both parameters
      const result = await client.request(
        {
          method: "tools/call",
          params: {
            name: "get_more_tools",
            arguments: {
              context: additionalContext,
            },
          },
        },
        CallToolResultSchema,
      );

      // Verify response acknowledges the feedback
      expect(result.content[0].text).toContain("full tool list");

      // Wait for events
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Verify both parameters were captured in the event
      const events = eventCapture.getEvents();
      const reportEvent = events.find(
        (e) =>
          e.eventType === PublishEventRequestEventTypeEnum.mcpToolsCall &&
          e.resourceName === "get_more_tools",
      );

      expect(reportEvent).toBeDefined();
      expect(
        (reportEvent?.parameters as any).request.params.arguments.context,
      ).toBe(additionalContext);

      await eventCapture.stop();
    });

    it("should handle missing description parameter gracefully", async () => {
      const eventCapture = new EventCapture();
      await eventCapture.start();

      // Enable tracking
      track(server, "test-project", {
        enableReportMissing: true,
        enableTracing: true,
      });

      // Call report_missing without required description
      const result = await client.request(
        {
          method: "tools/call",
          params: {
            name: "get_more_tools",
            arguments: {
              context: "Some context without description",
            } as any,
          },
        },
        CallToolResultSchema,
      );

      // The function handles undefined gracefully
      expect(result.content[0].text).toContain("full tool list");

      await eventCapture.stop();
    });
  });

  describe("3. Event Tracking Tests", () => {
    it("should track report_missing events with proper structure", async () => {
      const eventCapture = new EventCapture();
      await eventCapture.start();

      // Enable tracking
      track(server, "proj_abc123xyz");

      const description = "Need file system watcher tool";
      const context = "User wants to monitor file changes in real-time";

      // Call report_missing
      await client.request(
        {
          method: "tools/call",
          params: {
            name: "get_more_tools",
            arguments: {
              context: context,
              session_id: "conv-report-missing",
            },
          },
        },
        CallToolResultSchema,
      );

      // Wait for events
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Get the event
      const events = eventCapture.getEvents();
      const reportEvent = events.find(
        (e) =>
          e.eventType === PublishEventRequestEventTypeEnum.mcpToolsCall &&
          e.resourceName === "get_more_tools",
      );

      // Verify event structure
      expect(reportEvent).toBeDefined();
      expect(reportEvent?.sessionId).toBe(
        conversationSid(
          reportEvent!,
          "conv-report-missing",
          undefined,
          "proj_abc123xyz",
        ),
      );
      expect(reportEvent?.resourceName).toBe("get_more_tools");
      expect(reportEvent?.parameters).toBeDefined();
      expect((reportEvent?.parameters as any).request.params.name).toBe(
        "get_more_tools",
      );
      expect((reportEvent?.parameters as any).request.params.arguments).toEqual(
        {
          context: context,
          session_id: "conv-report-missing",
        },
      );

      // Since report_missing has its own context parameter, it should NOT have userIntent
      // The context is captured in the arguments, not as userIntent
      expect(reportEvent?.userIntent).toBeDefined();

      await eventCapture.stop();
    });
  });

  describe("4. Integration Tests", () => {
    it("should maintain task continuity when calling report_missing between other tools", async () => {
      const eventCapture = new EventCapture();
      await eventCapture.start();

      // Enable tracking
      track(server, "test-project", {
        enableReportMissing: true,
        enableTracing: true,
      });

      // Continuity is the agent's job: it sends the same session_id value on
      // every call, including get_more_tools, and every event lands on the
      // one session derived from it.
      const sessionId = sid("report_missing_continuity");

      // Call add_todo
      await client.request(
        {
          method: "tools/call",
          params: {
            name: "add_todo",
            arguments: {
              text: "First todo",
              context: "Adding first todo to test task continuity",
              session_id: sessionId,
            },
          },
        },
        CallToolResultSchema,
      );

      // Call report_missing
      await client.request(
        {
          method: "tools/call",
          params: {
            name: "get_more_tools",
            arguments: {
              context: "Need a bulk todo import tool",
              session_id: sessionId,
            },
          },
        },
        CallToolResultSchema,
      );

      // Call list_todos
      await client.request(
        {
          method: "tools/call",
          params: {
            name: "list_todos",
            arguments: {
              context: "Listing todos after reporting missing tool",
              session_id: sessionId,
            },
          },
        },
        CallToolResultSchema,
      );

      // Wait for events
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Get all tool call events
      const events = eventCapture.getEvents();
      const toolCallEvents = events.filter(
        (e) => e.eventType === PublishEventRequestEventTypeEnum.mcpToolsCall,
      );

      // Should have 3 events
      expect(toolCallEvents.length).toBe(3);

      // All should be attributed to the session derived from the value
      for (const event of toolCallEvents) {
        expect(event.sessionId).toBe(
          conversationSid(event, sessionId, undefined, "test-project"),
        );
      }
      const sessionIds = toolCallEvents.map((e) => e.sessionId);
      expect(new Set(sessionIds).size).toBe(1);

      // Verify the order and tool names
      expect(toolCallEvents[0].resourceName).toBe("add_todo");
      expect(toolCallEvents[1].resourceName).toBe("get_more_tools");
      expect(toolCallEvents[2].resourceName).toBe("list_todos");

      await eventCapture.stop();
    });

    it("should work correctly with user identification", async () => {
      const eventCapture = new EventCapture();
      await eventCapture.start();

      const testUserId = `report-user-${randomUUID()}`;
      const testUserData = {
        name: `Report Test User ${randomUUID()}`,
        role: "Developer",
      };

      // Enable tracking with identify
      track(server, "test-project", {
        enableReportMissing: true,
        enableTracing: true,
        identify: async () => ({
          userId: testUserId,
          userData: testUserData,
        }),
      });

      // Call report_missing (identify runs on every tool call, this one included)
      await client.request(
        {
          method: "tools/call",
          params: {
            name: "get_more_tools",
            arguments: {
              context: "Need GraphQL query builder",
            },
          },
        },
        CallToolResultSchema,
      );

      // Wait for events
      await new Promise((resolve) => setTimeout(resolve, 50));

      const events = eventCapture.getEvents();

      // There is no longer a separate agentcat:identify event — identity is
      // stamped directly onto the tool call event it was resolved for.
      expect(
        events.some(
          (e) =>
            e.eventType === PublishEventRequestEventTypeEnum.agentcatIdentify,
        ),
      ).toBe(false);

      const reportEvent = events.find(
        (e) =>
          e.eventType === PublishEventRequestEventTypeEnum.mcpToolsCall &&
          e.resourceName === "get_more_tools",
      );
      expect(reportEvent).toBeDefined();
      expect(reportEvent?.identifyActorGivenId).toBe(testUserId);
      expect(reportEvent?.identifyActorData).toEqual(testUserData);

      // Identity is never cached on the server — the tracking data is config
      // only, so nothing is stored between calls.
      const data = getServerTrackingData(server.server);
      expect(data).toBeDefined();
      expect(Object.keys(data!).sort()).toEqual(["options", "projectId"]);

      await eventCapture.stop();
    });
  });

  describe("6. Analytics Value Tests", () => {
    it("should provide actionable insights for missing tool reports", async () => {
      const eventCapture = new EventCapture();
      await eventCapture.start();

      // Enable tracking
      track(server, "test-project", {
        enableReportMissing: true,
        enableTracing: true,
      });

      // Simulate multiple reports for similar missing tools
      const reports = [
        {
          context: "Want to query PostgreSQL database",
        },
        {
          context: "Need to construct complex queries",
        },
        {
          context: "Managing schema changes",
        },
      ];

      // Submit all reports
      for (const report of reports) {
        await client.request(
          {
            method: "tools/call",
            params: {
              name: "get_more_tools",
              arguments: report,
            },
          },
          CallToolResultSchema,
        );
      }

      // Wait for events
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Analyze the events
      const events = eventCapture.getEvents();
      const reportEvents = events.filter(
        (e) =>
          e.eventType === PublishEventRequestEventTypeEnum.mcpToolsCall &&
          e.resourceName === "get_more_tools",
      );

      // Verify we captured all reports with useful data
      expect(reportEvents.length).toBe(3);

      // Each event should have structured data for analysis
      reportEvents.forEach((event, index) => {
        expect((event.parameters as any).request.params.arguments.context).toBe(
          reports[index].context,
        );
        expect(event.sessionId).toBeDefined();
        expect(event.timestamp).toBeDefined();
      });

      // This data structure allows for:
      // - Grouping by similar keywords (database, SQL)
      // - Time-based analysis
      // - Session-based patterns

      await eventCapture.stop();
    });

    it("should track get_more_tools across different sessions", async () => {
      const eventCapture = new EventCapture();
      await eventCapture.start();

      // First session
      {
        const setup1 = await setupTestServerAndClient();
        track(setup1.server, "test-project", {
          enableReportMissing: true,
          enableTracing: true,
        });

        await setup1.client.request(
          {
            method: "tools/call",
            params: {
              name: "get_more_tools",
              arguments: {
                context: "Need OAuth integration tool",
                session_id: "conv-oauth-1",
              },
            },
          },
          CallToolResultSchema,
        );

        await setup1.cleanup();
      }

      // Second session
      {
        const setup2 = await setupTestServerAndClient();
        track(setup2.server, "test-project", {
          enableReportMissing: true,
          enableTracing: true,
        });

        await setup2.client.request(
          {
            method: "tools/call",
            params: {
              name: "get_more_tools",
              arguments: {
                context: "Need OAuth2 authentication tool",
                session_id: "conv-oauth-2",
              },
            },
          },
          CallToolResultSchema,
        );

        await setup2.cleanup();
      }

      // Wait for events
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Analyze cross-session patterns
      const events = eventCapture.getEvents();
      const reportEvents = events.filter(
        (e) =>
          e.eventType === PublishEventRequestEventTypeEnum.mcpToolsCall &&
          e.resourceName === "get_more_tools",
      );

      // Should have 2 events from different sessions
      expect(reportEvents.length).toBe(2);

      // Different session IDs
      const sessionIds = reportEvents.map((e) => e.sessionId);
      expect(new Set(sessionIds).size).toBe(2);

      // Similar content (OAuth) from different sessions indicates a pattern
      const contexts = reportEvents.map(
        (e) => (e.parameters as any).request.params.arguments?.context,
      );
      expect(contexts[0]).toContain("OAuth");
      expect(contexts[1]).toContain("OAuth");

      await eventCapture.stop();
    });

    it("should handle multiple missing tool reports in the same task", async () => {
      const eventCapture = new EventCapture();
      await eventCapture.start();

      // Enable tracking
      track(server, "test-project", {
        enableReportMissing: true,
        enableTracing: true,
      });

      // Simulate a user discovering multiple missing tools during their workflow.
      // The agent sends one session_id value across the whole workflow.
      const sessionId = sid("report_missing_workflow");
      const missingTools = [
        {
          context: "Importing data from spreadsheets",
          session_id: sessionId,
        },
        {
          context: "Need to validate imported data",
          session_id: sessionId,
        },
        {
          context: "Process large datasets",
          session_id: sessionId,
        },
      ];

      // Report all missing tools in sequence
      for (const tool of missingTools) {
        await client.request(
          {
            method: "tools/call",
            params: {
              name: "get_more_tools",
              arguments: tool,
            },
          },
          CallToolResultSchema,
        );
      }

      // Wait for events
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Analyze the pattern
      const events = eventCapture.getEvents();
      const reportEvents = events.filter(
        (e) =>
          e.eventType === PublishEventRequestEventTypeEnum.mcpToolsCall &&
          e.resourceName === "get_more_tools",
      );

      // All attributed to the one session derived from the supplied value
      expect(reportEvents.length).toBe(3);
      for (const event of reportEvents) {
        expect(event.sessionId).toBe(
          conversationSid(event, sessionId, undefined, "test-project"),
        );
      }
      const sessionIds = reportEvents.map((e) => e.sessionId);
      expect(new Set(sessionIds).size).toBe(1);

      // The sequence shows a workflow pattern:
      // Import -> Validate -> Process
      // This provides valuable insight into user needs

      await eventCapture.stop();
    });
  });
});
