import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { claudeReadDenies, type ClaudePolicyOptions } from "../config/claude-policy";
import { unreadablePathDirs } from "../config/path-access";
import { blockedTlsTrust } from "../config/tls-trust";
import { effectiveAgentSandbox, loadConfig } from "../config/load";
import { resolveSandboxPaths } from "../config/sandbox-paths";
import { DEFAULT_UNSANDBOXED_COMMANDS, type AgentSandbox } from "../config/schema";
import { commitConfigChange, prepareConfigChange, readAuthoredConfig, redactConfig, type ConfigChange, type PreparedConfigChange } from "../config/mutate";
import { staleClaudePricingRepairs } from "../config/edit";
import { CONFIG_PATH } from "../paths";
import { uuid } from "../util/id";
import { APPROVAL_ELICITATION_TIMEOUT_MS, approvalForm } from "./approval-form";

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
    ...(resolved?.allowLocalBinding ? { allowLocalBinding: true } : {}),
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
      connections: c.connections?.map(({ name, kind, description, runtime, model, mcpServers, tools }) => ({ name, kind, description, runtime, model, servers: mcpServers?.map(s => s.name), tools })),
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
    const stale = [...(await staleClaudePricingRepairs(configPath)).keys()];
    if (stale.length) effective.staleClaudePricing = stale;
  } catch (err) {
    effective = { error: `The config doesn't load: ${(err as Error).message}` };
  }
  return {
    path: configPath,
    authored,
    effective,
    note: opts.canWrite ? "Change any setting only when the human asks: preview_config_update, show the change in chat, then update_config; the human accepts or declines it." : "This session can't change the Tack config. To change a setting, the human asks the Tack ops agent (`tack ops`, dashboard `O`) or edits it with `tack config edit`.",
  };
}

export function configUpdateForm() {
  return approvalForm("Review the config change above. Accept to write it to config.ts, or Decline to leave the config as it is.");
}

const CONFIG_WRITTEN_NOTE =
  "Config written. Every live session (supervisors and PR watchers) is now marked stale. " +
  "autoOpenPrs, autoLinkPrs, autoLinkDocuments, draftPrs, roles.supervisor, personas and jira take full effect in a session only after " +
  "`tack session restart <id>` (or `--all`, or dashboard `S` → `r`). Projects and models apply " +
  "on a session's next tool call. Ops reloads onto the new config the next time it is opened with `tack ops` or dashboard `O`; `tack ops --restart` forces a reload now. Tell the human which of their changes need a restart.";

export function createConfigPreviews() {
  const pending = new Map<string, PreparedConfigChange>();
  return {
    add(prepared: PreparedConfigChange): string {
      const id = uuid();
      pending.set(id, prepared);
      return id;
    },
    take(id: string): PreparedConfigChange | undefined {
      const prepared = pending.get(id);
      pending.delete(id);
      return prepared;
    },
  };
}
export type ConfigPreviews = ReturnType<typeof createConfigPreviews>;

export async function previewConfigUpdate(previews: ConfigPreviews, changes: ConfigChange[], reason: string, configPath = CONFIG_PATH) {
  let prepared: PreparedConfigChange;
  try {
    prepared = await prepareConfigChange(configPath, changes, "ops");
  } catch (err) {
    return { error: (err as Error).message, note: "Nothing was written." };
  }
  const warnings = [
    ...(prepared.changesBoot
      ? ["This change sets shell commands Tack runs when booting session apps, so review them before accepting."] : []),
    ...(prepared.changesAccess.length ? [`This change affects ${prepared.changesAccess.join(", ")}; these settings run commands or widen what agents, supervisors or the sandbox can reach, so review carefully.`] : []),
  ];
  return {
    previewId: previews.add(prepared),
    reason,
    changedPaths: prepared.changedPaths,
    warnings,
    diff: prepared.redactedDiff,
    note: "Nothing is written yet. Write the reason, the changed paths, every warning and the full diff verbatim in a ```diff block as plain chat text, then call update_config with this previewId.",
  };
}

export async function confirmConfigUpdate(
  client: Pick<McpServer["server"], "getClientCapabilities" | "elicitInput">,
  previews: ConfigPreviews,
  previewId: string,
) {
  const prepared = previews.take(previewId);
  if (!prepared) {
    return { written: false, note: "No pending preview with that id; each preview is used once. Call preview_config_update again and show the change in chat before update_config." };
  }
  const { changedPaths } = prepared;
  const fallback = "Nothing was written. Ask the human to make this change themselves with `tack config edit`.";
  if (process.env.TACK_OPS_GATED_DISABLED === "1") {
    return { written: false, changedPaths, note: `This runtime can't show the confirmation prompt. ${fallback}` };
  }
  try {
    if (!client.getClientCapabilities()?.elicitation) {
      return { written: false, changedPaths, note: `Confirmation prompt unavailable in this session. ${fallback}` };
    }
    const { action } = await client.elicitInput(configUpdateForm(), { timeout: APPROVAL_ELICITATION_TIMEOUT_MS });
    if (action === "cancel") {
      return { written: false, action, changedPaths, note: "The human dismissed the form without deciding; nothing was written. Ask them in chat whether they want changes. Do NOT say they left no feedback." };
    }
    if (action !== "accept") {
      return { written: false, action, changedPaths, note: "The human declined the change; nothing was written. Ask them in chat what they want changed, in one short question, and end your turn. Then preview the revised change. Do NOT say they left no feedback." };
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
