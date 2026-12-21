import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

/**
 * Connects a real v2 Client to the given (Mcp)Server over an in-memory
 * linked pair. Both transport halves come from @modelcontextprotocol/client
 * deliberately — the v2 packages bundle separate InMemoryTransport copies
 * and a linked pair must come from ONE package.
 */
export async function connectClient(server: {
  connect(t: unknown): Promise<void>;
}): Promise<Client> {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "agentcat-test-client", version: "1.0.0" });
  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);
  return client;
}

/**
 * Finds an SDK-authored [session_id …] text block at the head of a result.
 * The earlier two-step handshake prepended one as the FIRST content element;
 * nothing is prepended any more, so tests use this only to assert absence.
 */
export const mintBackOf = (result: any): string | undefined => {
  const first = (result.content as any[])[0];
  return first?.type === "text" && first.text.startsWith("[session_id")
    ? first.text
    : undefined;
};
