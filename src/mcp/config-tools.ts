import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { claudeReadDenies, type ClaudePolicyOptions } from "../config/claude-policy";
import { unreadablePathDirs } from "../config/path-access";
import { blockedTlsTrust } from "../config/tls-trust";
import { effectiveAgentSandbox, loadConfig } from "../config/load";
import { resolveSandboxPaths } from "../config/sandbox-paths";
import { DEFAULT_UNSANDBOXED_COMMANDS, type AgentSandbox } from "../config/schema";
import { commitConfigChange, prepareConfigChange, readAuthoredConfig, redactConfig, type ConfigChange } from "../config/mutate";
import { CONFIG_PATH } from "../paths";

/** What agents actually get after glob expansion and pruning; `readable` includes `writable`. */
function resolvedAgentSandbox(sandbox: AgentSandbox | undefined, env?: NodeJS.ProcessEnv) {
  const { sandbox: resolved, redundant } = resolveSandboxPaths(sandbox);
  const writable = resolved?.writePaths ?? [];
  const readable = [...new Set([...(resolved?.readPaths ?? []), ...writable])];
  return {
    readable,
    pathUnreadable: unreadablePathDirs(readable, env),
    writable,
    allowedDomains: resolved?.allowedDomains ?? [],
    unsandboxedCommands: sandbox?.unsandboxedCommands ?? DEFAULT_UNSANDBOXED_COMMANDS,
    redundant,
  };
}

export async function readConfigView(configPath = CONFIG_PATH, opts: { canWrite?: boolean; claudePolicy?: ClaudePolicyOptions; env?: NodeJS.ProcessEnv } = {}) {
  const authored = redactConfig(await readAuthoredConfig(configPath));
  let effective: Record<string, unknown>;
  try {
    const c = await loadConfig(configPath);
    const denies = claudeReadDenies(opts.claudePolicy);
    effective = {
      supervisorConnectors: c.supervisorConnectors.map(({ name, description, tools }) => ({ name, description, read: tools.filter(t => t.readOnly).map(t => t.name), write: tools.filter(t => !t.readOnly).map(t => t.name) })),
      projectsDir: c.projectsDir, prWatch: c.prWatch, baseCache: c.baseCache, agentReuse: c.agentReuse, dashboard: c.dashboard,
      autoOpenPrs: c.autoOpenPrs, autoLinkPrs: c.autoLinkPrs, autoLinkDocuments: c.autoLinkDocuments, draftPrs: c.draftPrs, roles: c.roles,
      agentSandbox: {
        ...resolvedAgentSandbox(c.agentSandbox, opts.env),
        claudeReadDenies: denies,
        tlsTrustBlocked: blockedTlsTrust(denies, opts.env),
        projects: Object.fromEntries(c.projects.filter((p) => p.agentSandbox)
          .map((p) => [p.name, resolvedAgentSandbox(effectiveAgentSandbox(c, p.name), opts.env)])),
      },
    };
  } catch (err) {
    effective = { error: `The config doesn't load: ${(err as Error).message}` };
  }
  return {
    path: configPath,
    authored,
    effective,
    note: opts.canWrite ? "Change any setting with update_config only when the human asks; the human confirms the diff." : "This session can't change the Tack config. To change a setting, the human asks the Tack ops agent (`tack ops`, dashboard `O`) or edits it with `tack config edit`.",
  };
}

const CONFIG_ELICITATION_TIMEOUT_MS = 24 * 60 * 60 * 1000;

export function configUpdateForm(reason: string, changedPaths: string[], diff: string, changesBoot: boolean, changesAccess: string[] = []) {
  // Claude Code truncates `message` after a few lines, so the change rides in a field description.
  const message = "The Tack ops agent wants to change your Tack config. Review the change below. Accept to write it; decline to leave the config as it is.";
  const lines = [
    `Reason: ${reason.trim() || "(none given)"}`,
    "",
    "Changes:",
    ...changedPaths.map((p) => `- ${p}`),
    "",
    ...(changesBoot
      ? ["This change sets shell commands Tack runs when booting session apps, so review them before accepting.", ""] : []),
    ...(changesAccess.length ? [`This change affects ${changesAccess.join(", ")}; these settings run commands or widen what agents, supervisors or the sandbox can reach, so review carefully.`, ""] : []),
    diff,
  ].join("\n").replace(/\r\n/g, "\n").split("\n").map((line) => line.trimEnd());
  while (lines.length && !lines[0]) lines.shift();
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  const properties = { confirm: { type: "boolean" as const, title: "Write this change to config.ts", description: lines.join("\n"), default: true } };
  return { message, requestedSchema: { type: "object" as const, properties } };
}

const CONFIG_WRITTEN_NOTE =
  "Config written. Every live session (supervisors and PR watchers) is now marked stale. " +
  "autoOpenPrs, autoLinkPrs, autoLinkDocuments, draftPrs, roles.supervisor, personas and jira take full effect in a session only after " +
  "`tack session restart <id>` (or `--all`, or dashboard `S` → `r`). roles.agent, projects and models apply " +
  "on a session's next tool call. Ops reloads onto the new config the next time it is opened with `tack ops` or dashboard `O`; `tack ops --restart` forces a reload now. Tell the human which of their changes need a restart.";

export async function requestConfigUpdate(
  client: Pick<McpServer["server"], "getClientCapabilities" | "elicitInput">,
  changes: ConfigChange[],
  reason: string,
  configPath = CONFIG_PATH,
) {
  const fallback = "Nothing was written. Ask the human to make this change themselves with `tack config edit`.";
  let prepared;
  try {
    prepared = await prepareConfigChange(configPath, changes);
  } catch (err) {
    return { written: false, error: (err as Error).message, note: "Nothing was written." };
  }
  const { changedPaths, diff } = prepared;
  try {
    if (!client.getClientCapabilities()?.elicitation) {
      return { written: false, changedPaths, note: `Confirmation prompt unavailable in this session. ${fallback}` };
    }
    const form = configUpdateForm(reason, changedPaths, diff, prepared.changesBoot, prepared.changesAccess);
    const result = await client.elicitInput(form, { timeout: CONFIG_ELICITATION_TIMEOUT_MS });
    if (result.action !== "accept" || result.content?.confirm === false) {
      return { written: false, action: result.action, changedPaths, note: `The human did not confirm the change. ${fallback}` };
    }
  } catch (err) {
    return { written: false, changedPaths, error: (err as Error).message, note: fallback };
  }
  try {
    await commitConfigChange(prepared);
  } catch (err) {
    return { written: false, changedPaths, error: (err as Error).message, note: "Nothing was written." };
  }
  return { written: true, changedPaths, note: CONFIG_WRITTEN_NOTE };
}

