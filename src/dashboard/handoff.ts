import type { TackConfig } from "../config/schema";
import { isPrFixAgent } from "../db";
import { getAgent, getPrimaryLock, getProjection, listSessionPrs, releasePrimaryLock } from "../db";
import { CONFIG_PATH, collapseHome } from "../paths";
import { ensureConfigExists } from "../config/ensure";
import { loadConfig } from "../config/load";
import { formatConfigFile } from "../config/format";
import { currentConfigVersion } from "../process/version";
import { selfCommand } from "../process/self";
import { configEditorInvocation, editorInvocation } from "../util/editor";
import { refreshAllStaleSessions } from "../session/refresh";
import { worktreeEditSummary } from "../session/edit";
import { createManualWorkspace, openManualPrimary } from "../session/manual";
import { runWorkspaceShell, shellExitNotice, workspaceLabel } from "../session/shell";
import { tmuxAvailable, tmuxClientEnv, tmuxRunCommandArgs } from "../session/tmux";
import { primaryWorktreePath } from "../worktree/worktree";
import { dashboardChildEnv, dashboardLaunchCommand, type Launch } from "./launch";

function pagerInvocation(ref: string): { command: string; args: string[] } {
  const raw = process.env.PAGER?.trim();
  const parts = raw ? raw.split(/\s+/) : ["less", "-R"];
  return { command: parts[0]!, args: [...parts.slice(1), ref] };
}

export async function runHandoff(launch: Launch, config: TackConfig | null): Promise<{ config: TackConfig | null; notice: string }> {
  let notice = "";
  if (process.stdin.isTTY) {
    try {
      process.stdin.setRawMode(false);
    } catch {}
  }
  process.stdin.pause();

  if (launch.kind === "config") {
    ensureConfigExists();
    const before = currentConfigVersion();
    const { command, args } = configEditorInvocation(CONFIG_PATH);
    await Bun.spawn([command, ...args], { env: dashboardChildEnv(launch.kind), stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited;
    if (currentConfigVersion() === before) {
      return { config, notice: "config unchanged" };
    }
    const formatting = await formatConfigFile();
    let newConfig: TackConfig;
    try {
      newConfig = await loadConfig();
    } catch (err) {
      return { config, notice: `config has errors: ${err instanceof Error ? err.message : String(err)} — sessions not refreshed` };
    }
    config = newConfig;
    console.log("Refreshing sessions onto new config…");
    const results = await refreshAllStaleSessions(config);
    const count = (status: string) => results.filter((result) => result.status === status).length;
    const blocked = count("blocked");
    const failed = count("error");
    notice =
      `config saved · refreshed ${count("refreshed")} session(s)` +
      (blocked ? ` · ${blocked} blocked (restart with r)` : "") +
      (failed ? ` · ${failed} failed` : "") +
      (formatting.error ? ` · not formatted: ${formatting.error.split(/\r?\n/)[0]}` : "");
    return { config, notice };
  }

  if (launch.kind === "manual") {
    // Created here, on the normal screen, so the fetch's wait is visible; then it
    // takes exactly the `shell` or `e` path below.
    const prId = launch.prId;
    console.log(`Creating a ${prId ? "PR" : "scratch"} workspace for ${launch.project}…`);
    try {
      if (!config) throw new Error("config is unavailable");
      const pr = prId ? listSessionPrs(launch.sessionId).find((p) => p.id === prId) : undefined;
      if (prId && !pr) throw new Error("The selected PR no longer exists");
      const created = launch.primary ? openManualPrimary(config, launch.sessionId, launch.project, pr) : createManualWorkspace(config, launch.sessionId, launch.project, pr);
      notice = `${workspaceLabel(created, pr ? [pr] : [])} workspace · ${collapseHome(created.worktree_path!)}`;
      const target = { path: created.worktree_path!, agentId: created.id };
      launch = launch.open === "shell" ? { kind: "shell", ...target } : { kind: "edit", ...target };
    } catch (err) {
      return { config, notice: `could not create a workspace: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  if (launch.kind === "shell" || launch.kind === "edit") {
    const agent = getAgent(launch.agentId);
    const ran = !!agent && !agent.workspace_type && !isPrFixAgent(agent);
    // A worker's own lock must not admit the editor: closing it would release the running agent's lock.
    if (agent && launch.path === primaryWorktreePath(agent.session_id, agent.project_name) && (ran || getPrimaryLock(agent.session_id, agent.project_name)?.holder_agent_id !== agent.id)) {
      try {
        if (!config) throw new Error("config is unavailable");
        const manual = openManualPrimary(config, agent.session_id, agent.project_name, undefined, agent);
        launch.path = manual.worktree_path!;
        launch.agentId = manual.id;
      } catch (err) {
        return { config, notice: `could not open primary: ${err instanceof Error ? err.message : String(err)}` };
      }
    }
  }
  if (launch.kind === "shell") {
    const agent = getAgent(launch.agentId);
    if (!agent) {
      return { config, notice: `${launch.agentId} no longer exists` };
    }
    const parked = await runWorkspaceShell(
      agent,
      listSessionPrs(agent.session_id),
      launch.path,
      "dashboard",
      launch.path === primaryWorktreePath(agent.session_id, agent.project_name) ? false : config?.dashboard.shellInTmux,
    );
    if (!parked) releasePrimaryLock(agent.session_id, agent.project_name, agent.id);
    try {
      notice = shellExitNotice(agent, listSessionPrs(agent.session_id), undefined, parked);
    } catch (err) {
      notice = `could not summarize ${agent.id}: ${(err as Error).message}`;
    }
    return { config, notice };
  }

  if (launch.kind === "projectionEdit") {
    const { command, args } = dashboardLaunchCommand(launch);
    const env: NodeJS.ProcessEnv = { ...dashboardChildEnv(launch.kind), TACK_RETURN_TO: "dashboard" };
    const useTmux = config?.dashboard.shellInTmux !== false && tmuxAvailable();
    const forwarded = Object.fromEntries(["TACK_RETURN_TO", "TACK_HOME", "PATH", "VISUAL", "EDITOR"].flatMap((k) => (env[k] ? [[k, env[k]!]] : [])));
    await Bun.spawn(useTmux ? ["tmux", ...tmuxRunCommandArgs(`tack-${launch.projectionId}`, forwarded, [command, ...args])] : [command, ...args], {
      env: useTmux ? tmuxClientEnv(env) : env,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }).exited;
    const error = getProjection(launch.projectionId)?.error;
    if (error) return { config, notice: `${launch.projectionId}: ${error.split("\n")[0]}` };
  }

  // Runs on the normal screen so the child keeps real scrollback.
  const { command, args } =
    launch.kind === "output"
      ? pagerInvocation(launch.ref)
      : launch.kind === "edit"
        ? editorInvocation(".")
        : launch.kind === "follow"
          ? selfCommand(["session", "follow", launch.agentId])
          : dashboardLaunchCommand(launch);
  const proc = Bun.spawn([command, ...args], {
    cwd: launch.kind === "edit" ? launch.path : undefined,
    env: dashboardChildEnv(launch.kind),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  await proc.exited;
  if (launch.kind === "edit") {
    const agent = getAgent(launch.agentId);
    if (agent) {
      try {
        worktreeEditSummary(agent, listSessionPrs(agent.session_id), launch.path).forEach((line) => console.log(line));
      } catch (err) {
        console.error(`Could not summarize the worktree: ${(err as Error).message}`);
      }
    }
    let parked = false;
    if (agent && config?.dashboard.shellAfterEdit !== false) {
      parked = await runWorkspaceShell(
        agent,
        listSessionPrs(agent.session_id),
        launch.path,
        "dashboard",
        launch.path === primaryWorktreePath(agent.session_id, agent.project_name) ? false : config?.dashboard.shellInTmux,
      );
      try {
        notice = shellExitNotice(agent, listSessionPrs(agent.session_id), undefined, parked);
      } catch (err) {
        notice = `could not summarize ${agent.id}: ${(err as Error).message}`;
      }
    }
    if (agent && !parked) releasePrimaryLock(agent.session_id, agent.project_name, agent.id);
  }
  return { config, notice };
}
