import React from "react";
import { Box, Text } from "ink";
import type { TackConfig } from "../../config/schema";
import { documentLabel, documentLocation } from "../../session/documents";
import { resolveTicketUrl } from "../../projects/jira";
import { isAlive } from "../../process/self";
import { SPINNER_FRAMES, renderStatus, statusLabel, type RowStatus } from "../dashboard-status";
import { agentDisplayStatus } from "../liveness";
import type { View } from "./data";
import { AgentCost, PrBadges, placementBadge, placementCounts, agentLabel, fixRunCount, oneLine, prHasConflicts, prRollup, prStateDisplay, relativeTime, serverColor, serverGlyph, sessionDot, ticketRollup, ticketStatusDisplay, usd, workingLabel, wrapTitle } from "./format";

/** Flatten only structural Boxes; each Text is a line unit, including expanded
 * agent activity/errors, PRs and tickets. Truncation keeps these units one row. */
export function flattenSessionLines(node: React.ReactNode): React.ReactElement<React.ComponentProps<typeof Text>>[] {
  return React.Children.toArray(node).flatMap(child => {
    if (!React.isValidElement<{ children?: React.ReactNode }>(child)) return [];
    return child.type === Text ? [child as React.ReactElement<React.ComponentProps<typeof Text>>] : flattenSessionLines(child.props.children);
  });
}

/** Prefer the selected session's row and details, then fill spare space with
 * preceding sessions. Indicators count hidden sessions (not expanded lines). */
export function windowSessionLines(counts: readonly number[], cursor: number, height: number) {
  const total = counts.reduce((a, b) => a + b, 0);
  const selected = Math.max(0, Math.min(cursor, counts.length - 1));
  const anchor = counts.slice(0, selected).reduce((a, b) => a + b, 0);
  if (total <= height) return { start: 0, end: total, above: 0, below: 0 };
  if (height <= 0) return { start: anchor, end: anchor, above: 0, below: 0 };
  // Reserve indicators only when there is room alongside the cursor row.
  const aboveRoom = selected > 0 && height >= 2 ? 1 : 0;
  const belowRoom = selected < counts.length - 1 && height >= 2 + aboveRoom ? 1 : 0;
  const room = height - aboveRoom - belowRoom;
  const start = Math.max(0, anchor - Math.max(0, room - (counts[selected] ?? 1)));
  const end = Math.min(total, start + room);
  let offset = 0, above = 0, below = 0;
  counts.forEach((count, i) => {
    if (offset < start && i !== selected) above++;
    if (offset >= end && i !== selected) below++;
    offset += count;
  });
  return { start, end, above: aboveRoom ? above : 0, below: belowRoom ? below : 0 };
}

export const TITLE_INDENT = "    ";

/** One session's line units: its summary row, plus title/agent/PR/ticket detail
 * when selected. Rendering is windowed, so only visible sessions (and the
 * cursor's expanded block) ever pay for building these. */
export function sessionRowLines(v: View, selected: boolean, frame: number, config: TackConfig | null, width: number, status?: RowStatus) {
  const titleLines = selected ? wrapTitle(v.session.title ?? "", width - TITLE_INDENT.length) : [];
  const dot = sessionDot(v);
  const supervisorModel = [v.session.runtime, v.session.supervisor_model].filter(Boolean).join(":");
  return flattenSessionLines(
    <Box key={v.session.id} flexDirection="column">
      <Text>
        <Text color={selected ? "cyan" : undefined}>{selected ? "❯ " : "  "}</Text>
        <Text dimColor={v.session.status === "on_hold"}>
        <Text color={dot.color}>{dot.glyph} </Text>
        <Text bold>{v.session.id}</Text>
        <Text dimColor> {v.session.status === "on_hold" ? "on hold" : v.session.status}</Text>
        {v.costReported ? <Text color="green"> {usd(v.cost)}</Text> : null}
        {v.session.supervisor_routed_model ? <Text dimColor> {v.session.supervisor_model} → {v.session.supervisor_routed_model}</Text> : null}
        {v.needsInput ? <Text color="yellow"> ◆ needs input</Text> : v.unread ? <Text color="blue"> ✦ unread</Text> : null}
        {placementCounts(v.agents, (config?.hosts?.length ?? 0) > 0) ? <Text dimColor> · {placementCounts(v.agents, true)}</Text> : null}
        {v.working ? <Text color="cyan"> {SPINNER_FRAMES[frame]} {workingLabel(v)}</Text> : null}
        {status ? <Text color={renderStatus(status, frame).color}> {statusLabel(status, frame)}</Text> : null}
        {v.prs.some(prHasConflicts) ? <Text color="red"> ⚠ conflicts</Text> : null}
        {!selected ? <Text dimColor> {oneLine(v.session.title ?? "", Number.MAX_SAFE_INTEGER)}</Text> : null}
        {v.boots.length > 0 ? <Text color="green"> booted: {v.boots.join(", ")}</Text> : null}
        {v.servers.some(s => s.state === "down" || s.state === "failed") ? <Text color="red"> ⚠ server down: {v.servers.filter(s => s.state === "down" || s.state === "failed").map(s => s.project).join(", ")}</Text> : null}
        {v.prs.length > 0 ? <Text> {prRollup(v.prs)}</Text> : null}
        {v.tickets.length > 0 ? <Text> {ticketRollup(v.tickets)}</Text> : null}
        {v.documents.length > 0 ? <Text> 📄 {v.documents.length} doc{v.documents.length === 1 ? "" : "s"}</Text> : null}
        {v.amendments.length > 0 ? (
          <Text color="yellow"> ✎ {v.amendments.length} amendment{v.amendments.length === 1 ? "" : "s"}</Text>
        ) : null}
        {!v.session.pr_fix_enabled ? <Text color="yellow"> auto-fix off</Text> : null}
        {v.boxWatch ? <Text color={v.boxWatch.reachable ? "green" : "yellow"}> @{v.boxWatch.host}{v.boxWatch.reachable ? "" : " unreachable"}</Text> : null}
        {!v.boxWatch && isAlive(v.session.pr_watch_pid) ? <Text color="green"> PR watcher live</Text> : null}
        {!v.boxWatch && isAlive(v.session.jira_watch_pid) ? <Text color="green"> Jira watcher live</Text> : null}
        {v.stale ? <Text color="yellow"> stale</Text> : null}
        </Text>
      </Text>
      {titleLines.map((line, i) => <Text key={`title-${i}`} dimColor>{TITLE_INDENT}{line}</Text>)}
      {selected && v.projections.map(p => <Text key={p.id}>    {p.connection}: {p.url ?? "(not published)"}{p.hand_edited ? " ✎" : ""}</Text>)}
      {selected && v.costReported ? (
        <Text>
          {"    ├─ Supervisor"}
          {supervisorModel ? <Text dimColor> {supervisorModel}{v.session.supervisor_routed_model ? ` → ${v.session.supervisor_routed_model}` : ""}</Text> : null}
          <Text color="green"> {usd(v.supervisorCost)}</Text>
        </Text>
      ) : null}
      {selected && v.costReported && v.connectorCost > 0 ? (
        <Text>
          {"    ├─ Connections"}
          <Text color="green"> {usd(v.connectorCost)}</Text>
        </Text>
      ) : null}
      {selected &&
        v.shownAgents.map((a) => {
          const display = agentDisplayStatus(a);
          const runs = fixRunCount(a, v);
          const terminal = a.status === "done" || a.status === "failed" || a.status === "stopped";
          return (
            <Box key={a.id} flexDirection="column">
              <Text>
                {`    ├─ ${agentLabel(a, v.prs)} `}
                <Text color={display.color}>{display.label.padEnd(8)}</Text>
                {a.runtime ? (
                  <Text dimColor>
                    {" "}
                    {a.runtime}:{a.model}{a.routed_model ? ` → ${a.routed_model}` : ""}
                  </Text>
                ) : null}
                {placementBadge(a, (config?.hosts?.length ?? 0) > 0) ? <Text dimColor> {placementBadge(a, true)}</Text> : null}
                <AgentCost agent={a} view={v} />
                {runs > 1 ? <Text color="yellow" dimColor> ×{runs} runs</Text> : null}
                {a.attempt > 0 ? <Text color="yellow"> ↻{a.attempt}</Text> : null}
              </Text>
              {(config?.hosts?.length ?? 0) > 0 && a.placement_reason ? <Text dimColor>{"    │    ↳ "}{oneLine(a.placement_reason, 100)}</Text> : null}
              {/* Live "what it's doing now" for a non-terminal agent (#4). */}
              {!terminal && a.activity ? (
                <Text dimColor>
                  {"    │    ↳ "}
                  {oneLine(a.activity, Number.MAX_SAFE_INTEGER)}
                  {a.activity_at ? ` · ${relativeTime(a.activity_at)}` : ""}
                </Text>
              ) : null}
              {/* Why it failed, inline, without opening the output file (#8). */}
              {a.status === "failed" && a.error ? (
                <Text color="red">
                  {"    │    ✖ "}
                  {oneLine(a.error, 100)}
                </Text>
              ) : null}
            </Box>
          );
        })}
      {selected &&
        v.prs.map((pr) => (
          <Text key={pr.id}>
            {"    └─ PR "}{pr.number ?? "?"}{" "}
            <PrBadges pr={pr} watch={v.prWatch[pr.id]} />{" "}
            <Text underline>{pr.url}</Text>
          </Text>
        ))}
      {selected &&
        v.tickets.map((t) => {
          const { glyph, color } = ticketStatusDisplay(t.status_category);
          const url = resolveTicketUrl(config, t);
          return (
            <Text key={t.id}>
              {"    └─ JIRA "}
              {t.key}{" "}
              <Text color={color}>
                {glyph} {t.status ?? "?"}
              </Text>
              {t.check_result === "updated" ? <Text color="green"> ✔ updated</Text> : t.check_result === "would_update" ? <Text> ≈ looks done</Text> : t.check_result === "not_done" ? <Text dimColor> ✗ not done: {oneLine(t.check_reason ?? "", 50)}</Text> : t.check_result === "error" ? <Text color="yellow"> ⚠ check failed</Text> : null}
              {t.title ? <Text dimColor>{"  "}{oneLine(t.title, 60)}</Text> : null}
              {url ? (
                <>
                  {"  "}
                  <Text underline>{url}</Text>
                </>
              ) : null}
            </Text>
          );
        })}
      {selected &&
        v.documents.map((d) => (
          <Text key={d.id}>
            {"    └─ DOC "}{d.kind}{" "}{documentLabel(d)}{"  "}
            <Text dimColor underline={d.kind !== "file"}>{documentLocation(d)}</Text>
          </Text>
        ))}
      {selected && v.servers.filter(s => s.state !== "stopped").map(s => <Text key={`srv-${s.project}`}>{"    └─ SRV "}{s.project} <Text color={serverColor(s.state)}>{serverGlyph(s.state)} {s.state}</Text>{s.workers.map(w => ` ${w.name} ${w.alive ? "●" : "⚠"}`)}{s.url ? ` ${s.url}` : ""}{s.state === "failed" && s.error ? <Text dimColor> · {oneLine(s.error, 60)}</Text> : null}</Text>)}
    </Box>
  );
}
