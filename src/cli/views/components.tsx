import React from "react";
import { agentRole, isMonitorAgent } from "../../db";
import { existsSync } from "node:fs";
import { Box, Text } from "ink";
import { collapseHome } from "../../paths";
import { readArtifact } from "../../artifacts/store";
import type { ShellOption } from "../../session/shell";
import { renderStatus, statusLabel, type RowStatus } from "../dashboard-status";
import { agentDisplayStatus } from "../liveness";
import type { View } from "./data";
import { AgentCost, placementBadge, agentLabel, agentViewTarget, fixRunCount } from "./format";

export function Pane({ focused, ...props }: React.ComponentProps<typeof Box> & { focused: boolean }) {
  return <Box borderStyle="round" borderColor={focused ? "cyan" : undefined} borderDimColor={!focused} flexDirection="column" overflowX="hidden" overflowY="hidden" {...props} />;
}

export function Picker({ hint, children }: { hint: string; children: React.ReactNode }) {
  return <Box flexDirection="column"><Pane focused>{children}</Pane><Text dimColor>{hint}</Text></Box>;
}

export function StatusLine({ status, frame }: { status: RowStatus; frame: number }) {
  return <Text color={renderStatus(status, frame).color} wrap="truncate">{statusLabel(status, frame)}</Text>;
}

export type WorktreesPick = {
  sessionId: string; step: "list" | "new"; options: ShellOption[]; cursor: number; projects: string[]; projectCursor: number;
};

export function WorktreesPanel({ pick, status, frame, confirmText }: {
  pick: WorktreesPick; status: RowStatus | null; frame: number; confirmText: string | null;
}) {
  const adding = pick.step === "new";
  return (
    <Box flexDirection="column">
      <Pane focused>
        <Text bold>
          Worktrees · {pick.sessionId}{adding ? " · new · project" : ""}
        </Text>
        {adding ? pick.projects.map((project, i) => (
          <Text key={project}>
            <Text color={i === pick.projectCursor ? "cyan" : undefined}>{i === pick.projectCursor ? "❯ " : "  "}</Text>
            <Text>{project}</Text>
          </Text>
        )) : pick.options.length === 0 ? <Text dimColor>No worktrees yet · n to create one</Text> : pick.options.map((o, i) => (
          <Text key={o.kind === "pr" ? `pr:${o.pr.id}` : o.kind === "agent" ? o.agent.id : o.workspace.id}>
            <Text color={i === pick.cursor ? "cyan" : undefined}>{i === pick.cursor ? "❯ " : "  "}</Text>
            <Text bold>{o.label}</Text>
            {o.detail ? <Text dimColor> · {o.detail}</Text> : null}
          </Text>
        ))}
      </Pane>
      <Box marginTop={1} flexDirection="column">
        {status ? <StatusLine status={status} frame={frame} /> : null}
        {confirmText ? <Text color="yellow">{confirmText}</Text> : null}
        <Text dimColor>{adding ? "j/k move · enter shell · e editor · esc/q back" : "j/k move · enter shell · e editor · n new worktree · D discard workspace · esc/q back"}</Text>
      </Box>
    </Box>
  );
}

export function AgentsPanel({ view, cursor, status, frame, confirmText, showPlacement }: {
  showPlacement: boolean; view: View; cursor: number; status: RowStatus | null; frame: number; confirmText: string | null;
}) {
  return (
    <Box flexDirection="column">
      <Pane focused>
        <Text bold>
          Agents of {view.session.id} <Text dimColor>{view.session.title ?? ""}</Text>
        </Text>
        {view.shownAgents.length === 0 && <Text dimColor>No agents.</Text>}
        {view.shownAgents.map((a, i) => {
          const display = agentDisplayStatus(a);
          const target = agentViewTarget(a, existsSync);
          const runs = fixRunCount(a, view);
          return (
            <Text key={a.id}>
              <Text color={i === cursor ? "cyan" : undefined}>{i === cursor ? "❯ " : "  "}</Text>
              <Text bold>{a.id}</Text>
              {agentRole(a) || isMonitorAgent(a) ? <Text color="cyan"> {agentLabel(a, view.prs)}</Text> : null}{" "}
              <Text color={display.color}>{display.label.padEnd(8)}</Text>
              {a.runtime ? (
                <Text dimColor>
                  {" "}
                  {a.runtime}:{a.model}{a.routed_model ? ` → ${a.routed_model}` : ""}
                </Text>
              ) : null}
              {placementBadge(a, showPlacement) ? <Text dimColor> {placementBadge(a, true)}</Text> : null}
              <AgentCost agent={a} view={view} />
              {runs > 1 ? <Text color="yellow" dimColor> ×{runs} runs</Text> : null}
              {!isMonitorAgent(a) ? <Text dimColor> {a.project_name}</Text> : null}
              {target.kind !== "none" ? null : <Text dimColor> (no output)</Text>}
              {a.worktree_path ? <Text dimColor> {collapseHome(a.worktree_path)}</Text> : null}
            </Text>
          );
        })}
      </Pane>
      <Box marginTop={1} flexDirection="column">
        {status ? <StatusLine status={status} frame={frame} /> : null}
        {confirmText ? <Text color="yellow">{confirmText}</Text> : null}
        <Text dimColor>j/k move · enter/v view output · a attach verification session · x stop verification session · esc/q back</Text>
      </Box>
    </Box>
  );
}

/** The pending-amendments panel for one session: read each proposal, accept/reject. */
export function AmendmentsPanel({ view, cursor, status, frame }: { view: View; cursor: number; status: RowStatus | null; frame: number }) {
  const selected = view.amendments[cursor];
  return (
    <Box flexDirection="column">
      <Pane focused>
        <Text bold>
          Amendments of {view.session.id} <Text dimColor>{view.session.title ?? ""}</Text>
        </Text>
        {view.amendments.length === 0 && <Text dimColor>No pending amendments.</Text>}
        {view.amendments.map((am, i) => (
          <Text key={am.id}>
            <Text color={i === cursor ? "cyan" : undefined}>{i === cursor ? "❯ " : "  "}</Text>
            <Text bold>{am.id}</Text>
            <Text dimColor> by {am.proposed_by}</Text>
          </Text>
        ))}
        {selected ? (
          <Box marginTop={1} flexDirection="column">
            <Text dimColor>Proposal {selected.id}:</Text>
            <Text>{readArtifact(selected.proposal_ref).trim() || "(empty proposal)"}</Text>
          </Box>
        ) : null}
      </Pane>
      <Box marginTop={1} flexDirection="column">
        {status ? <StatusLine status={status} frame={frame} /> : null}
        <Text dimColor>the supervisor adjudicates these · j/k move · esc/q back</Text>
      </Box>
    </Box>
  );
}

