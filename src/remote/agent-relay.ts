import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createCoordinationServer } from "../mcp/coordination-server";
import { relayRequest } from "./relay";

export async function runAgentRelay(path: string): Promise<void> {
  const info = await relayRequest(path, { method: "info" });
  if (!info || typeof info !== "object" || !("fixer" in info) || typeof info.fixer !== "boolean" || !("builder" in info) || typeof info.builder !== "boolean") throw new Error("Invalid relay metadata");
  const coordination = createCoordinationServer("", "", {
    fixer: info.fixer,
    builder: info.builder,
    relay: async (tool, args) => await relayRequest(path, { method: "coord", tool, args }) as { content: Array<{ type: "text"; text: string }> },
  });
  await coordination.server.connect(new StdioServerTransport());
}
