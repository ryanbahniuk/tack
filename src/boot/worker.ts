import { bootSession, unbootSession, restartServers, listSessionServers } from "./index";
import type { TackConfig } from "../config/schema";

declare const self: { onmessage: ((event: MessageEvent<any>) => void) | null; postMessage: (data: unknown) => void };

// Shell steps can take arbitrarily long; the dashboard must keep rendering while
// a worker runs the synchronous boot operation.
self.onmessage = (event: MessageEvent<{ config: TackConfig; session: string; action: "boot" | "unboot" | "restart" | "status"; agents: Record<string, string>; projects?: string[]; steal?: boolean; checkouts?: string[] }>) => {
  const { config, session, action, agents, projects, steal, checkouts } = event.data;
  try {
    if (action === "status") { self.postMessage({ servers: listSessionServers(config, session, { probe: true }) }); return; }
    const results = action === "restart" ? restartServers(config, session, { projects, steal, checkouts, onProgress: message => self.postMessage({ progress: message }) }) : action === "boot"
      ? bootSession(config, session, { agents, projects, steal, checkouts, onProgress: message => self.postMessage({ progress: message }) })
      : unbootSession(config, session, { projects });
    self.postMessage({ results });
  } catch (error) { self.postMessage({ error: error instanceof Error ? error.message : String(error) }); }
};
