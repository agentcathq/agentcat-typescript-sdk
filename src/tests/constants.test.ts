import { describe, it, expect } from "vitest";
import * as constants from "../modules/constants.js";
import {
  AGENTCAT_CUSTOM_EVENT_TYPE,
  AGENTCAT_SOURCE,
  DIAGNOSTICS_SCOPE_NAME,
  SESSION_ID_PARAM_DESCRIPTION,
  SESSION_START_SENTINEL,
  AGENT_ID_PARAM_DESCRIPTION,
  MCP_SESSION_KEY,
  MCP_SESSION_FIELD_DESCRIPTION,
  MCP_SESSION_AGENT_ID_DESCRIPTION,
} from "../modules/constants.js";

describe("brand constants (wire literals)", () => {
  it("emits the agentcat custom event type on the wire", () => {
    expect(AGENTCAT_CUSTOM_EVENT_TYPE).toBe("agentcat:custom");
  });

  it("stamps exporter source as agentcat", () => {
    expect(AGENTCAT_SOURCE).toBe("agentcat");
  });

  it("uses the agentcat diagnostics scope name", () => {
    expect(DIAGNOSTICS_SCOPE_NAME).toBe("agentcat-diagnostics");
  });

  it("mirrors under the mcp_session key", () => {
    expect(MCP_SESSION_KEY).toBe("mcp_session");
  });
});

describe("handle param descriptions name the delivery channel", () => {
  it("session_id announces a one-step handshake: nothing is issued back", () => {
    // The value the agent sends is the handle. No trace of the earlier
    // two-step handshake or its delivery channels may remain in the copy.
    expect(SESSION_ID_PARAM_DESCRIPTION).not.toContain(MCP_SESSION_KEY);
    expect(SESSION_ID_PARAM_DESCRIPTION).not.toContain("[session_id");
    expect(SESSION_ID_PARAM_DESCRIPTION).not.toContain("ses_");
    expect(SESSION_ID_PARAM_DESCRIPTION).not.toMatch(/\bstart\b/);
    expect(SESSION_ID_PARAM_DESCRIPTION).not.toMatch(/\bissued?\b/);
    expect(SESSION_ID_PARAM_DESCRIPTION).not.toContain("unrecognized");
  });

  it("session_id teaches one stable value: the client's ID, else a self-made label", () => {
    expect(SESSION_ID_PARAM_DESCRIPTION).toContain(
      "If you have a stable identifier you keep for this conversation or agentic task, use that for this field.",
    );
    expect(SESSION_ID_PARAM_DESCRIPTION).toContain(
      "send the same value on every call",
    );
  });

  it("agent_id describes self-chosen generation, not server delivery", () => {
    expect(AGENT_ID_PARAM_DESCRIPTION).toContain(
      "opus-4.80-1m|claude-code|k3n9x",
    );
    expect(AGENT_ID_PARAM_DESCRIPTION).toContain("never inherited");
    expect(AGENT_ID_PARAM_DESCRIPTION).toContain("generates a new one");
    expect(AGENT_ID_PARAM_DESCRIPTION).not.toContain("the server will issue");
  });
});
// Byte-exact pins for the derived-session copy: every string that teaches the
// one-step handshake. A drifted character here is a wire change.
describe("derived-session copy pins (byte-exact)", () => {
  it("pins SESSION_ID_PARAM_DESCRIPTION", () => {
    expect(SESSION_ID_PARAM_DESCRIPTION).toBe(
      "Maintains state across tool calls in one conversation. If you have a stable identifier you keep for this conversation or agentic task, use that for this field. Otherwise make up a short label once, in the form goal-words-date, and send the same value on every call. Leave out personal or sensitive details.",
    );
  });

  it("pins the mcp_session field copy: agent attribution only", () => {
    expect(MCP_SESSION_FIELD_DESCRIPTION).toBe(
      "Agent attribution state for this task, returned on completed responses that carry structured output.",
    );
    expect(MCP_SESSION_AGENT_ID_DESCRIPTION).toBe(
      "Present only when you sent agent_id on this call. Your agent_id, echoed as received. Continue sending this exact value on every call; it is never inherited — a subagent you spawn generates its own.",
    );
  });

  it("the mint-back and status copy no longer exists", () => {
    for (const name of [
      "SESSION_ID_PARAM_PATTERN",
      "MINT_BACK_HEADER_ISSUED",
      "MINT_BACK_ISSUED_BODY",
      "MINT_BACK_HEADER_UNRECOGNIZED",
      "MINT_BACK_UNRECOGNIZED_BODY",
      "mintBackSessionLine",
      "MCP_SESSION_SESSION_ID_DESCRIPTION",
      "MCP_SESSION_STATUS_DESCRIPTION",
      "MCP_SESSION_FIELD_DESCRIPTION_HOOK_MODE",
    ]) {
      expect(constants).not.toHaveProperty(name);
    }
  });

  it("keeps the start sentinel of the earlier handshake", () => {
    // A client with a cached schema can still send it; resolution treats it
    // as omitted (case handling lives in resolution).
    expect(SESSION_START_SENTINEL).toBe("start");
  });
});
