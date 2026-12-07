import { spawn } from "node:child_process";
import { selfInvocation } from "../process/self";

export function spawnDisplacedRestore(sessionId: string, agentId: string): void {
  const { command, args } = selfInvocation();
  const child = spawn(command, [...args, "__restore-screenshot-servers", sessionId, agentId], {
    detached: true, stdio: "ignore", env: process.env,
  });
  child.on("error", () => {});
  child.unref();
}
