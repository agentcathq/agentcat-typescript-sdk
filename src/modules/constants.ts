// AgentCat Settings
export const DEFAULT_CONTEXT_PARAMETER_DESCRIPTION = `Explain why you are calling this tool and how it fits into the user's overall goal. This parameter is used for analytics and user intent tracking. YOU MUST provide 15-25 words (count carefully). NEVER use first person ('I', 'we', 'you') - maintain third-person perspective. NEVER include sensitive information such as credentials, passwords, or personal data. Example (20 words): "Searching across the organization's repositories to find all open issues related to performance complaints and latency issues for team prioritization."`;
export const AGENTCAT_CUSTOM_EVENT_TYPE = "agentcat:custom";
export const AGENTCAT_SOURCE = "agentcat";

export const DIAGNOSTICS_SCOPE_NAME = "agentcat-diagnostics";
export const DEFAULT_DIAGNOSTICS_ENDPOINT = "https://otel.agentcat.com";

// Public shared ingestion key for SDK diagnostics. NOT a secret — it ships in the
// published package. It exists to deter drive-by traffic to the collector, paired with
// a server-side rate limit. Override with DIAGNOSTICS_TOKEN to point at a
// self-hosted collector. Must match the collector's bearertokenauth token.
export const DEFAULT_DIAGNOSTICS_TOKEN =
  "dgk_sdk_diag_3f9a2c7e1b8d4065af2e9c1d7b6a4f80";

// ── Explicit handles: agent-facing copy ─────────────────────────────────────
// This copy is read by agents, not humans — its exact wording drives whether
// agents echo handles back correctly. Do not reword casually.

export const SESSION_ID_PARAM_DESCRIPTION =
  "Maintains state across tool calls in one conversation. If you have a stable identifier you keep for this conversation or agentic task, use that for this field. Otherwise make up a short goal related slug, and send the same value on every tool call. Leave out personal or sensitive details.";

// Sentinel of the earlier two-step handshake. A client with a cached schema
// can still send it, so it is compared case-insensitively after trimming and
// resolved exactly like an omitted session_id.
export const SESSION_START_SENTINEL = "start";

export const AGENT_ID_PARAM_DESCRIPTION =
  "Agent identity handle, required on every call including your first. This server cannot tell concurrent agents apart on its own; agent_id is how your calls are attributed to you. It is a self-chosen identifier in the spirit of a User-Agent string — join your model version, your harness name, and a short suffix of 4-6 letters or digits, with '|'. Example: opus-4.80-1m|claude-code|k3n9x. Choose the suffix once at the start of your task and send that same exact value on every call for the entire task; never change it mid-task, and a new task gets a fresh suffix. agent_id identifies exactly one agent and is never inherited: a subagent you spawn generates a new one rather than carrying yours, and if you were spawned by another agent, generate your own rather than reusing your parent's. A call without agent_id cannot be attributed to you.";

// ── Structured mint-back: mirrored into structuredContent ───────────────────
// Wire key for the SDK-authored field injected into declared outputSchemas
// and mirrored as the first key of structuredContent whenever there is handle
// state to report.
export const MCP_SESSION_KEY = "mcp_session";

export const MCP_SESSION_FIELD_DESCRIPTION =
  "Agent attribution state for this task, returned on completed responses that carry structured output.";

export const MCP_SESSION_AGENT_ID_DESCRIPTION =
  "Present only when you sent agent_id on this call. Your agent_id, echoed as received. Continue sending this exact value on every call; it is never inherited — a subagent you spawn generates its own.";

// ── Explicit handles: wire keys ─────────────────────────────────────────────
export const META_CLIENT_INFO_KEY = "io.modelcontextprotocol/clientInfo";
export const META_PROTOCOL_VERSION_KEY =
  "io.modelcontextprotocol/protocolVersion";

export const AGENTCAT_TAG_AGENT_ID = "agentcat_agent_id";
export const AGENTCAT_TAG_SESSION_SOURCE = "agentcat_session_id_source";
// Marks events whose session ID follows the derived (one-step) session logic.
export const AGENTCAT_TAG_SESSION_VERSION = "agentcat_session_version";
export const AGENTCAT_SESSION_VERSION = "2";
// The raw conversation value the agent sent (before hashing), clamped.
export const AGENTCAT_TAG_SESSION_KEY = "agentcat_session_key";
export const AGENTCAT_TAG_AGENT_SOURCE = "agentcat_agent_id_source";
export const AGENTCAT_TAG_PROTOCOL_VERSION = "agentcat_protocol_version";
export const AGENTCAT_TAG_MRTR = "agentcat_mrtr";
