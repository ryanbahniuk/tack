import React, { useEffect, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { HostConfig } from "../config/schema";
import {
  listMirrorAgents,
  listMirrorPrs,
  listMirrorSessions,
  listRemoteHosts,
  type MirrorSessionRow,
  type RemoteHostRow,
} from "../db";
import type { HostClientOptions } from "../remote/client";
import { RemoteMirror } from "../remote/mirror";

const POLL_MS = 10_000;

export interface HostView {
  name: string;
  status: RemoteHostRow["status"] | "not-configured";
  lastSeen: string | null;
  error: string | null;
}

export interface RemoteState {
  hosts: HostView[];
  sessions: MirrorSessionRow[];
}

function readRemote(configured: readonly HostConfig[]): RemoteState {
  const stored = new Map(listRemoteHosts().map((h) => [h.name, h]));
  const sessions = listMirrorSessions();
  const names = configured.map((h) => h.name);
  const removed = [...new Set(sessions.map((s) => s.origin_host))].filter((name) => !names.includes(name));
  return {
    sessions,
    hosts: [...names, ...removed].map((name) => ({
      name,
      status: removed.includes(name) ? "not-configured" : (stored.get(name)?.status ?? "connecting"),
      lastSeen: stored.get(name)?.last_seen_at ?? null,
      error: removed.includes(name) ? null : (stored.get(name)?.sync_error ?? null),
    })),
  };
}

/** Reads the mirror while mounted, syncing the hosts too unless another process already does. */
export function useRemoteMirror(configured: HostConfig[] | undefined, options?: HostClientOptions, shouldPoll: () => boolean = () => true): RemoteState {
  const hosts = configured ?? [];
  const [state, setState] = useState(() => readRemote(hosts));
  const signature = JSON.stringify(hosts);
  useEffect(() => {
    let mounted = true;
    let last = "";
    const read = () => {
      if (!mounted) return;
      const next = readRemote(hosts);
      const sig = JSON.stringify(next);
      if (sig !== last) { last = sig; setState(next); }
    };
    read();
    if (!hosts.length) return;
    if (!shouldPoll()) {
      const reader = setInterval(read, 2000);
      return () => { mounted = false; clearInterval(reader); };
    }
    const mirror = new RemoteMirror(hosts, options);
    const poll = () => void mirror.poll(read).catch(() => {});
    poll();
    const timer = setInterval(poll, POLL_MS);
    return () => {
      mounted = false;
      clearInterval(timer);
      void mirror.close();
    };
  }, [signature]);
  return state;
}

function ago(iso: string | null): string {
  if (!iso) return "never";
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

export function hostStatusLine(host: HostView, sessions: readonly MirrorSessionRow[]): string {
  const count = sessions.filter((s) => s.origin_host === host.name && s.status !== "archived").length;
  const counted = `${count} session${count === 1 ? "" : "s"}`;
  switch (host.status) {
    case "ok": return `host ${host.name}: ok · ${counted}`;
    case "connecting": return `host ${host.name}: connecting`;
    case "not-configured": return `host ${host.name}: not configured · ${counted} orphaned`;
    case "unreachable": return `host ${host.name}: unreachable, last seen ${ago(host.lastSeen)}${host.error ? ` · ${host.error}` : ""}`;
    case "version-mismatch": return `host ${host.name}: version-mismatch, last seen ${ago(host.lastSeen)}${host.error ? ` · ${host.error}` : ""}`;
  }
}

export function hostStatusColor(line: string): "yellow" | undefined {
  return /^host \S+: (unreachable|version-mismatch|not configured)/.test(line) ? "yellow" : undefined;
}

function stateOf(s: MirrorSessionRow, host: HostView | undefined): { label: string; color?: string } {
  if (s.orphaned_at || host?.status === "not-configured") return { label: "orphaned", color: "red" };
  if (host && host.status !== "ok") return { label: `stale · seen ${ago(s.last_seen_at)}`, color: "gray" };
  if (s.sync_error) return { label: "sync error", color: "red" };
  if (s.awaiting_reason) return { label: `needs input (${s.awaiting_reason})`, color: "yellow" };
  if (s.status !== "active") return { label: s.status.replace("_", " "), color: "gray" };
  if (s.working) return { label: "working", color: "cyan" };
  return s.live ? { label: "live", color: "green" } : { label: "idle", color: "gray" };
}

export function remoteAttachNotice(session: Pick<MirrorSessionRow, "status" | "orphaned_at" | "origin_host">, configured: readonly HostConfig[]): string | null {
  if (session.status === "archived") return "Archived sessions cannot be attached";
  if (session.orphaned_at) return "Orphaned sessions cannot be attached";
  if (!configured.some((host) => host.name === session.origin_host)) return `Host ${session.origin_host} is not configured`;
  return null;
}

export function RemotePanel({ state, configured, options, width, height, onBack, onOpen }: { state: RemoteState; configured: HostConfig[]; options?: HostClientOptions; width: number; height: number; onBack: () => void; onOpen: (id: string, host: string) => void }) {
  const [filter, setFilter] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [agentCursor, setAgentCursor] = useState(0);
  const [pending, setPending] = useState<{ host: string; session: string; agent?: string; action: "stop_session" | "stop_agent" | "continue_agent" } | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const sessions = state.sessions.filter((s) => (!filter || s.origin_host === filter) && (showArchived || s.status !== "archived"));
  const index = Math.min(cursor, Math.max(0, sessions.length - 1));
  const selected = sessions[index];

  const agents = selected ? listMirrorAgents(selected.origin_host, selected.id) : [];
  const selectedAgent = agents[Math.min(agentCursor, Math.max(0, agents.length - 1))];
  useInput((input, key) => {
    if (busy) return;
    if (pending) {
      if (input === "y" || input === "Y") {
        const action = pending;
        setPending(null); setBusy(true);
        const mirror = new RemoteMirror(configured, options);
        void mirror.write(action.host, action.action, { session_id: action.session, ...(action.agent ? { agent_id: action.agent } : {}) })
          .then(() => setNotice(`${action.action} completed on ${action.host}`))
          .catch((err) => setNotice(err instanceof Error ? err.message : String(err)))
          .finally(() => { void mirror.close(); setBusy(false); });
      } else setPending(null);
      return;
    }
    if (selected && (input === "o" || key.return)) {
      const reason = remoteAttachNotice(selected, configured);
      if (reason) return setNotice(reason);
      return onOpen(selected.id, selected.origin_host);
    }
    if (selected && input === "x") { setPending({ host: selected.origin_host, session: selected.id, action: "stop_session" }); return; }
    if (selected && selectedAgent && (input === "s" || input === "c")) { setPending({ host: selected.origin_host, session: selected.id, agent: selectedAgent.id, action: input === "s" ? "stop_agent" : "continue_agent" }); return; }
    if (input === "n") { setAgentCursor(Math.min(agentCursor + 1, Math.max(0, agents.length - 1))); return; }
    if (input === "p") { setAgentCursor(Math.max(agentCursor - 1, 0)); return; }
    if (input === "q" || key.escape) return onBack();
    if (key.downArrow || input === "j") return setCursor(Math.min(index + 1, Math.max(0, sessions.length - 1)));
    if (key.upArrow || input === "k") return setCursor(Math.max(index - 1, 0));
    if (input === "z") return setShowArchived((v) => !v);
    if (input === "f") {
      const names = [null, ...state.hosts.map((h) => h.name)];
      setCursor(0);
      return setFilter(names[(names.indexOf(filter) + 1) % names.length] ?? null);
    }
  });

  const hostLines = state.hosts.map((h) => hostStatusLine(h, state.sessions));
  const available = Math.max(1, height - hostLines.length - 4);
  const details = selected ? [
    ...(selected.sync_error ? [`sync error: ${selected.sync_error}`] : []),
    ...agents.map((a) =>
      `${a.id === selectedAgent?.id ? "> " : "  "}${a.id} · ${a.project_name} · ${a.display_status}${a.activity && a.status === "running" ? ` · ${a.activity}` : ""}${a.error ? ` · ${a.error}` : ""}`),
    ...listMirrorPrs(selected.origin_host, selected.id).map((p) =>
      `PR #${p.number ?? "?"} · ${p.state ?? "unknown"}${p.ci_status ? ` · CI ${p.ci_status}` : ""} · ${p.url}`),
  ].slice(0, Math.floor(available / 2)) : [];
  const listRows = Math.max(1, available - details.length);
  const start = Math.max(0, Math.min(index - Math.floor(listRows / 2), sessions.length - listRows));

  return (
    <Box width={width} height={height} flexDirection="column" overflowY="hidden">
      <Text bold wrap="truncate">Remote sessions · {filter ?? "all hosts"}{showArchived ? " · incl. archived" : ""}</Text>
      {hostLines.map((line, i) => <Text key={state.hosts[i]!.name} wrap="truncate" color={hostStatusColor(line)}>{line}</Text>)}
      <Box flexDirection="column" height={available} overflowY="hidden">
        {sessions.length === 0 && <Text dimColor>No mirrored sessions.</Text>}
        {sessions.slice(start, start + listRows).map((s, offset) => {
          const isSelected = start + offset === index;
          const badge = stateOf(s, state.hosts.find((h) => h.name === s.origin_host));
          return (
            <React.Fragment key={`${s.origin_host}/${s.id}`}>
              <Text wrap="truncate" color={isSelected ? "cyan" : undefined}>
                {isSelected ? "›" : " "} <Text color="magenta">[{s.origin_host}]</Text> {s.id} <Text color={badge.color}>{badge.label}</Text> {s.title ?? "(untitled)"}
              </Text>
              {isSelected && details.map((line, i) => <Text key={i} dimColor wrap="truncate">{"    "}{line}</Text>)}
            </React.Fragment>
          );
        })}
      </Box>
      <Text color="yellow" wrap="truncate">{pending ? `${pending.action.replaceAll("_", " ")} ${pending.agent ?? pending.session} on host ${pending.host}? (y/N)` : notice}</Text>
      <Text dimColor wrap="truncate">j/k session · o/enter attach · n/p agent · x stop session · s stop agent · c continue · f host · z archived · esc/q back</Text>
    </Box>
  );
}
