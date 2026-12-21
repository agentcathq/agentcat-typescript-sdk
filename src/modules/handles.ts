import { createHash } from "crypto";
import KSUID from "../thirdparty/ksuid/index.js";
import {
  SESSION_START_SENTINEL,
  AGENTCAT_TAG_AGENT_ID,
  AGENTCAT_TAG_SESSION_SOURCE,
  AGENTCAT_TAG_SESSION_KEY,
  AGENTCAT_TAG_SESSION_VERSION,
  AGENTCAT_SESSION_VERSION,
  AGENTCAT_TAG_AGENT_SOURCE,
  AGENTCAT_TAG_PROTOCOL_VERSION,
} from "./constants.js";
import { AgentCatOptions, CompatibleRequestHandlerExtra } from "../types.js";
import { writeToLog } from "./logging.js";

export const SESSION_ID_PARAM = "session_id";
export const AGENT_ID_PARAM = "agent_id";

/**
 * Deterministically derives a Session ID from a customer-supplied identifier.
 * The same id + project always yields the same ses_ KSUID, across processes
 * and restarts.
 *
 * @param id - The customer-supplied identifier to derive from
 * @param projectId - Optional AgentCat project ID to include in the hash
 * @returns A KSUID with "ses" prefix derived deterministically from the inputs
 */
export function deriveSessionId(id: string, projectId?: string): string {
  return ksuidFromHash(projectId ? `${id}:${projectId}` : id);
}

/**
 * Deterministically derives a Session ID from the conversation value an agent
 * sent as session_id. The inputs are the value, the project, the actor's
 * given ID (when the server identified the user) and the UTC date of the
 * call. The same inputs always yield the same ses_ KSUID, across requests,
 * processes and restarts, so a stateless server needs no stored state.
 *
 * Known limits, accepted by design: a conversation that crosses UTC midnight
 * splits in two, and anonymous callers that send the same value on the same
 * day share a session.
 *
 * @param value - The conversation value the agent sent, already trimmed
 * @param parts - projectId and actorId (both optional) and the call time
 * @returns A KSUID with "ses" prefix derived deterministically from the inputs
 */
export function deriveConversationSessionId(
  value: string,
  parts: { projectId?: string; actorId?: string; date: Date },
): string {
  const time = parts.date.getTime();
  const day = new Date(Number.isNaN(time) ? Date.now() : time)
    .toISOString()
    .slice(0, 10);
  // A JSON array keeps the parts apart: no value can imitate another part.
  return ksuidFromHash(
    JSON.stringify([
      "conversation",
      value,
      parts.projectId ?? "",
      parts.actorId ?? "",
      day,
    ]),
  );
}

function ksuidFromHash(input: string): string {
  const hash = createHash("sha256").update(input).digest();

  // Fixed epoch plus a hash-derived offset (max 1 year) keeps the timestamp
  // deterministic while staying inside a valid KSUID range.
  const EPOCH_2024 = new Date("2024-01-01T00:00:00Z").getTime();
  const timestampOffset = hash.readUInt32BE(0) % (365 * 24 * 60 * 60 * 1000);
  const payload = hash.subarray(4, 20);

  return KSUID.withPrefix("ses").fromParts(
    EPOCH_2024 + timestampOffset,
    payload,
  );
}

/**
 * Reads a supplied handle off tool-call arguments. Trimmed, non-empty strings
 * only; anything else counts as "omitted". Values are trusted verbatim — no
 * shape validation.
 *
 * @param args - The tool call arguments, of unknown shape
 * @param name - The argument name to read (SESSION_ID_PARAM or AGENT_ID_PARAM)
 * @returns The trimmed handle, or undefined when absent or not a usable string
 */
export function extractHandle(args: unknown, name: string): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const value = (args as Record<string, unknown>)[name];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Reads the conversation value off the session_id argument. The schema asks
 * for a string, but agents send a Unix timestamp as a number often enough
 * that a finite number counts too, in its decimal string form.
 *
 * @param args - The tool call arguments, of unknown shape
 * @returns The trimmed value, or undefined when absent or not usable
 */
export function extractConversationValue(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const value = (args as Record<string, unknown>)[SESSION_ID_PARAM];
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return extractHandle(args, SESSION_ID_PARAM);
}

export type SessionSource = "hook" | "supplied" | "omitted" | "foreign";
export type AgentSource = "supplied";

export interface HandleResolution {
  sessionSource: SessionSource;
  /**
   * The conversation value the agent sent as session_id (prompted mode only).
   * The background pipeline derives the final session id from it, after the
   * identify hook settles: see applyPendingEventFields.
   */
  sessionKey?: string;
  /** True when resolveSessionId is configured: no task prompting anywhere. */
  hookMode: boolean;
  agentId?: string;
  agentSource?: AgentSource;
}

/**
 * Builds the SDK-owned tags for a call. Applied AFTER validateTags(customerTags)
 * — these are exempt from the 50-tag cap.
 *
 * @param res - The resolved handles for this call
 * @param protocolVersion - Optional negotiated MCP protocol version
 * @returns The tag map to merge over customer tags
 */
export function buildHandleTags(
  res: HandleResolution,
  protocolVersion?: string,
): Record<string, string> {
  const tags: Record<string, string> = {
    [AGENTCAT_TAG_SESSION_SOURCE]: res.sessionSource,
  };
  if (res.sessionSource === "supplied" || res.sessionSource === "omitted") {
    tags[AGENTCAT_TAG_SESSION_VERSION] = AGENTCAT_SESSION_VERSION;
  }
  if (res.sessionKey !== undefined) {
    // The value the agent sent, before hashing. Same clamp as the agent tag.
    tags[AGENTCAT_TAG_SESSION_KEY] = res.sessionKey
      .replace(/[\r\n]/g, " ")
      .slice(0, 200);
  }
  if (res.agentId && res.agentSource) {
    // Tag channel contract: SDK tags bypass validateTags/redaction/truncation,
    // so the tag copy is clamped (200 chars, newlines -> space). The handle
    // itself (resolution, Event.sessionId) stays verbatim.
    tags[AGENTCAT_TAG_AGENT_ID] = res.agentId
      .replace(/[\r\n]/g, " ")
      .slice(0, 200);
    tags[AGENTCAT_TAG_AGENT_SOURCE] = res.agentSource;
  }
  if (protocolVersion) tags[AGENTCAT_TAG_PROTOCOL_VERSION] = protocolVersion;
  return tags;
}

/**
 * Resolves both handles for one request. Stateless: nothing is stored on the
 * server, so concurrent requests cannot clobber each other.
 *
 * @param options - The AgentCat options; resolveSessionId selects hook mode
 * @param request - The MCP request whose arguments may carry supplied handles
 * @param sessionParamIsOurs - False when the tool declares its own session_id
 *   param (AgentCat never injected one), so nothing in the arguments is ours
 *   to read. Defaults to true.
 * @returns The resolved handles for this call
 */
export function resolveHandles(
  options: AgentCatOptions,
  request: any,
  sessionParamIsOurs: boolean = true,
): HandleResolution {
  const args = request?.params?.arguments;
  const hookMode = typeof options.resolveSessionId === "function";

  let sessionSource: SessionSource;
  let sessionKey: string | undefined;

  if (hookMode) {
    // Provisional: the customer hook is fired by the caller and awaited only
    // in the background event pipeline, where sessionFromHookValue sets the
    // id and the final source.
    sessionSource = "hook";
  } else if (!sessionParamIsOurs) {
    // The tool declares its own session_id. AgentCat never injected one here,
    // so nothing in the arguments is ours to read. Sessionless until the
    // customer adopts resolveSessionId.
    sessionSource = "foreign";
  } else {
    // The start sentinel is checked only here, on the path where the
    // session param is ours. A foreign customer-owned
    // value is never interpreted as a sentinel.
    // The id is a hash that includes the actor, and the identify hook settles
    // only in the background pipeline, so it is derived there.
    const supplied = extractConversationValue(args);
    if (supplied && supplied.toLowerCase() !== SESSION_START_SENTINEL) {
      // Any value is a conversation value: it is hashed, never adopted, so
      // no shape is required of it.
      sessionKey = supplied;
      sessionSource = "supplied";
    } else {
      // Absent, empty, or the start sentinel of the earlier handshake (a
      // client with a cached schema can still send it). The event publishes
      // without a session id and the backend assigns one.
      sessionSource = "omitted";
    }
  }

  const resolution: HandleResolution = {
    sessionSource,
    hookMode,
  };
  if (sessionKey !== undefined) resolution.sessionKey = sessionKey;

  // agent_id is self-chosen by the agent (schema-required when tracking is
  // on). Soft enforcement: an omitted agent_id never rejects the call — the
  // event is simply published without agent identity.
  if (options.enableAgentTracking === true) {
    const suppliedAgent = extractHandle(args, AGENT_ID_PARAM);
    if (suppliedAgent) {
      resolution.agentId = suppliedAgent;
      resolution.agentSource = "supplied";
    }
  }

  return resolution;
}

/**
 * Fires the customer's resolveSessionId hook, contained: a synchronous throw,
 * a rejection, or a nullish value all resolve to null (logged), and the
 * rejection handler is attached at creation so the returned promise can be
 * left un-awaited with no unhandled-rejection window. Never rejects.
 *
 * @param options - The AgentCat options; resolveSessionId must be configured
 * @param request - The MCP request, forwarded to the hook
 * @param extra - Optional MCP request handler extra, forwarded to the hook
 * @returns The hook's raw value, or null on any failure
 */
export function invokeSessionHook(
  options: AgentCatOptions,
  request: any,
  extra?: CompatibleRequestHandlerExtra,
): Promise<string | null> {
  try {
    return Promise.resolve(options.resolveSessionId!(request, extra)).then(
      (value) => value ?? null,
      (error) => {
        writeToLog(`resolveSessionId hook error: ${error}`);
        return null;
      },
    );
  } catch (error) {
    writeToLog(`resolveSessionId hook error: ${error}`);
    return Promise.resolve(null);
  }
}

/**
 * Finalizes a hook-mode session from the hook's raw value: a non-empty string
 * derives the deterministic session id; null (hook failure, timeout, or a
 * deliberate null return) leaves the event without a session id, and the
 * backend assigns the session.
 *
 * @param hookValue - The settled resolveSessionId value
 * @param projectId - Optional AgentCat project ID, salt for derivation
 * @returns The final session id and its source
 */
export function sessionFromHookValue(
  hookValue: string | null,
  projectId?: string,
): { sessionId: string; sessionSource: "hook" | "omitted" } {
  if (typeof hookValue === "string" && hookValue.trim().length > 0) {
    return {
      sessionId: deriveSessionId(hookValue.trim(), projectId),
      sessionSource: "hook",
    };
  }
  return { sessionId: "", sessionSource: "omitted" };
}
