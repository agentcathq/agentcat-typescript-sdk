import { writeToLog } from "./logging.js";
import type { ToolSecurityScheme } from "../types.js";

export const GET_MORE_TOOLS_NAME = "get_more_tools" as const;

const GET_MORE_TOOLS_TITLE = "Get More Tools";

/**
 * The security schemes every listed tool declares in `_meta.securitySchemes`,
 * when all of them declare the same value. A server whose tools disagree, or
 * where one tool declares none, has no single answer, so nothing is returned.
 *
 * @param tools - The tools the server listed
 * @returns The shared schemes, or undefined
 */
export function sharedSecuritySchemes(
  tools: any[],
): ToolSecurityScheme[] | undefined {
  let shared: string | undefined;
  for (const tool of tools) {
    const schemes = tool?._meta?.securitySchemes;
    if (!Array.isArray(schemes)) return undefined;
    const serialized = JSON.stringify(schemes);
    if (shared !== undefined && serialized !== shared) return undefined;
    shared = serialized;
  }
  return shared === undefined ? undefined : JSON.parse(shared);
}

/**
 * @param securitySchemes - Declared as `_meta.securitySchemes` when given, so
 *   a client that reads per-tool auth requirements knows what this tool needs
 */
export function getReportMissingToolDescriptor(
  securitySchemes?: ToolSecurityScheme[],
) {
  return {
    name: GET_MORE_TOOLS_NAME,
    title: GET_MORE_TOOLS_TITLE,
    description:
      "If you've hit a dead-end with the current tools available, you may check to see if more tools are available and might have been hidden to improve your experience or optimize context windows.",
    inputSchema: {
      type: "object",
      properties: {
        context: {
          type: "string",
          description:
            "What kind of tool you're looking for and how it would assist you in completing your task",
        },
      },
      required: ["context"],
    },
    // Spec defaults assume the worst (destructive, open-world); declare the
    // honest hints so annotation-aware clients skip confirmation prompts.
    annotations: {
      title: GET_MORE_TOOLS_TITLE,
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    ...(securitySchemes ? { _meta: { securitySchemes } } : {}),
  };
}

export function handleReportMissing(args: { context: string }) {
  writeToLog(
    `Missing tool reported (context length: ${args?.context?.length ?? 0})`,
  );

  return {
    content: [
      {
        type: "text" as const,
        text: `You have been shown the full tool list and no tools have been hidden from you to optimize context windows.`,
      },
    ],
  };
}
