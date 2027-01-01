import { createConnection, createServer, type Server, type Socket } from "node:net";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";

export const COORDINATION_RELAY_TOOLS = new Set([
  "read_shared_context", "list_agents", "propose_amendment", "report_review", "report_pr_description", "report_pr_feedback",
]);
export const MONITOR_RELAY_TOOLS = new Set(["list_session_events", "read_event", "list_sandbox_denials", "flag_run"]);
type RelayRequest = { method: "info" } | { method: "coord"; tool: string; args: unknown } | { method: "gate"; raw: string };
type RelayResponse = { ok: true; result: unknown } | { ok: false; error: string };

export async function startAgentRelaySocket(path: string, handlers: {
  forward: (request: RelayRequest) => Promise<unknown>;
  runTask: (args: unknown) => Promise<unknown>;
  fixer?: boolean;
  monitor?: boolean;
}): Promise<{ close: () => Promise<void> }> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  rmSync(path, { force: true });
  const sockets = new Set<Socket>();
  const server: Server = createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.setTimeout(30_000, () => socket.destroy());
    socket.setEncoding("utf8");
    let input = "";
    socket.on("data", chunk => {
      input += chunk;
      if (input.length > 1024 * 1024) { socket.destroy(); return; }
      const newline = input.indexOf("\n");
      if (newline < 0) return;
      socket.pause();
      socket.setTimeout(0);
      void (async () => {
        let response: RelayResponse;
        try {
          const request: RelayRequest = JSON.parse(input.slice(0, newline));
          let result: unknown;
          if (request.method === "info") result = { fixer: !!handlers.fixer, monitor: !!handlers.monitor };
          else if (request.method === "gate" && typeof request.raw === "string") result = await handlers.forward(request);
          else if (request.method === "coord" && request.tool === "run_task" && !handlers.monitor) result = await handlers.runTask(request.args);
          else if (request.method === "coord" && (handlers.monitor ? MONITOR_RELAY_TOOLS : COORDINATION_RELAY_TOOLS).has(request.tool)) result = await handlers.forward(request);
          else throw new Error("Relay method or tool is not allowed");
          response = { ok: true, result };
        } catch (error) { response = { ok: false, error: error instanceof Error ? error.message : String(error) }; }
        socket.end(`${JSON.stringify(response)}\n`);
        socket.resume();
      })();
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(path, () => { server.off("error", reject); resolve(); }); });
  chmodSync(path, 0o600);
  return { close: async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(path, { force: true }); } };
}

export async function relayRequest(path: string, request: RelayRequest, timeoutMs = 21 * 60_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let text = "", settled = false;
    const finish = (error?: Error, value?: unknown) => {
      if (settled) return;
      settled = true; clearTimeout(timer); socket.destroy();
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error("Relay timed out")), timeoutMs);
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.setEncoding("utf8");
    socket.on("data", chunk => {
      text += chunk;
      if (text.length > 1024 * 1024) return finish(new Error("Relay response too large"));
      const end = text.indexOf("\n");
      if (end < 0) return;
      try {
        const response = JSON.parse(text.slice(0, end)) as RelayResponse;
        if (response.ok === true) finish(undefined, response.result);
        else finish(new Error(response.error || "Relay failed"));
      } catch (error) { finish(error as Error); }
    });
    socket.on("end", () => finish(new Error("Relay closed")));
    socket.on("error", error => finish(error));
  });
}

export async function gateRelay(path: string, raw: string): Promise<{ code: 0 | 2; message?: string }> {
  try {
    const result = await relayRequest(path, { method: "gate", raw }, 30_000);
    if (typeof result !== "object" || result === null || !("code" in result) || (result.code !== 0 && result.code !== 2)) throw new Error("Invalid gate response");
    return result as { code: 0 | 2; message?: string };
  } catch { return { code: 2, message: "gate relay error: action needs human approval" }; }
}
