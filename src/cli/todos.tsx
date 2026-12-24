import React, { useEffect, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { TackConfig } from "../config/schema";
import { completeTodo, createTodo, getSession, listAgents, listSessionPrs, listTodos, moveTodo, type TodoRow } from "../db";
import { promoteTodo, reconcileTodos } from "../todo/todos";
import { todoSessionStatus } from "../todo/status";
import { readArtifact } from "../artifacts/store";
import { inboxBorderColor, inboxWindowStart, truncateText, wrapText, wrapTextCapped } from "./inbox";

export function TodosPanel({ config, onBack, onOpen, width, height = 24, tmuxSessions, paused = false }: { config: TackConfig | null; onBack: () => void; onOpen: (id: string) => void; width: number; height?: number; tmuxSessions?: ReadonlySet<string>; paused?: boolean }) {
  const [todos, setTodos] = useState<TodoRow[]>([]);
  const [cursor, setCursor] = useState(0);
  const [typing, setTyping] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const bodies = useRef(new Map<string, string>());
  const refresh = () => {
    reconcileTodos();
    const rows = listTodos();
    for (const todo of rows) {
      if (bodies.current.has(todo.id)) continue;
      try {
        const body = readArtifact(todo.body_ref).replace(/\r\n?/g, "\n").replace(/\t/g, "  ").trim();
        if (body) bodies.current.set(todo.id, body);
      } catch {}
    }
    setTodos(rows);
  };
  useEffect(() => { if (paused) return; refresh(); const timer = setInterval(refresh, 1000); return () => clearInterval(timer); }, [paused]);
  const index = Math.min(cursor, Math.max(0, todos.length - 1)), selected = todos[index];
  useInput((input, key) => {
    if (typing !== null) {
      if (key.escape) return setTyping(null);
      if (key.return) { if (typing.trim()) { createTodo(typing); refresh(); } return setTyping(null); }
      if (key.backspace || key.delete) return setTyping(typing.slice(0, -1));
      if (!key.ctrl && !key.meta) setTyping(typing + input.replace(/[\u0000-\u001f\u007f]/g, ""));
      return;
    }
    if (confirm) { if (input.toLowerCase() === "y" && selected) { completeTodo(selected.id, "manual"); refresh(); } setConfirm(false); return; }
    if (key.escape || input === "q") return onBack();
    if (key.downArrow || input === "j") return setCursor(Math.min(index + 1, Math.max(0, todos.length - 1)));
    if (key.upArrow || input === "k") return setCursor(Math.max(0, index - 1));
    if (input === "a") return setTyping("");
    if (!selected) return;
    if (input === "J" || input === "K") { const next = Math.max(0, Math.min(todos.length - 1, index + (input === "J" ? 1 : -1))); moveTodo(selected.id, next + 1); setCursor(next); refresh(); return; }
    if (input === "x") return setConfirm(true);
    if ((key.return || input === "o") && selected.session_id) return onOpen(selected.session_id);
    if (input === "p" && !busy) {
      if (!config) return setStatus("Config is unavailable");
      setBusy(true); setStatus("Promoting…");
      void Promise.resolve().then(() => promoteTodo(selected.id, config)).then(s => setStatus(`Started ${s.id}`)).catch(e => setStatus(`Error: ${(e as Error).message}`)).finally(() => { setBusy(false); refresh(); });
    }
  });
  const tmux = tmuxSessions ?? new Set<string>();
  const entries = todos.map(todo => ({
    todo,
    badge: todo.session_id ? todoSessionStatus({ session: getSession(todo.session_id), agents: listAgents(todo.session_id), prs: listSessionPrs(todo.session_id), tmuxSessions: tmux }) : null,
  }));
  const fullText = (todo: TodoRow) => bodies.current.get(todo.id) ?? todo.title;
  const prefixOf = (todo: TodoRow, isSelected: boolean) => `${isSelected ? "›" : " "} ${todo.position}. `;
  const textColumns = (todo: TodoRow) => Math.max(1, width - 2 - Bun.stringWidth(prefixOf(todo, true)));
  const sessionRows = selected && entries[index]?.badge ? 1 : 0;
  const counts = entries.map(({ todo }, i) => i === index ? 3 + wrapText(fullText(todo), textColumns(todo)).length + sessionRows : 3);
  const available = Math.max(1, height - 3);
  const start = inboxWindowStart(counts, index, available);
  let end = start, used = start > 0 ? 1 : 0;
  while (end < entries.length) {
    const reserve = end < entries.length - 1 ? 1 : 0;
    if (used + counts[end]! + reserve > available && end !== index) break;
    used += counts[end]!;
    end++;
  }
  const markers = (start > 0 ? 1 : 0) + (end < entries.length ? 1 : 0);
  const others = Math.max(0, end - start - 1) * 3;
  const bodyRows = available - markers - others - 3 - sessionRows;
  return <Box width={width} height={height} flexDirection="column" overflowY="hidden"><Text bold>To-dos</Text>
    <Box flexDirection="column" height={available} overflowY="hidden">
      {todos.length === 0 && <Text dimColor>No to-dos yet. Press a to add one.</Text>}
      {start > 0 && <Text dimColor>↑ {start} more</Text>}
      {entries.slice(start, end).map(({ todo, badge }, offset) => {
        const i = start + offset, isSelected = i === index;
        const borderColor = inboxBorderColor(isSelected, false);
        const session = todo.session_id && badge ? `${todo.session_id} ${badge.label}` : "";
        const suffix = session && !isSelected ? ` · ${session}` : "";
        const prefix = prefixOf(todo, isSelected);
        const lines = isSelected
          ? wrapTextCapped(fullText(todo), textColumns(todo), bodyRows)
          : [truncateText(fullText(todo).replace(/\s+/g, " "), Math.max(1, width - 2 - Bun.stringWidth(prefix + suffix)))];
        return <Box key={todo.id} flexDirection="column" flexShrink={0} borderStyle="round" borderColor={borderColor} borderDimColor={borderColor === "gray"}>
          {lines.map((line, j) => <Text key={j} color={isSelected ? "cyan" : undefined} wrap="truncate">{j === 0 ? prefix : " ".repeat(Bun.stringWidth(prefix))}{line || " "}{suffix && <Text color={badge!.color}>{suffix}</Text>}</Text>)}
          {isSelected && <>{session && <Text wrap="truncate">  Session: <Text color={badge!.color}>{session}</Text></Text>}<Text dimColor wrap="truncate">  enter/o open · p promote · x done</Text></>}
        </Box>;
      })}
      {end < entries.length && <Text dimColor>↓ {entries.length - end} more</Text>}
    </Box>
    <Text color={status.startsWith("Error:") ? "red" : busy ? "yellow" : status ? "green" : undefined}>{typing !== null ? `Add: ${typing}█` : confirm ? "Mark this to-do done? y/N" : status}</Text><Text dimColor>j/k move · J/K reorder · a add · x done · p promote · enter/o open · esc/q back</Text></Box>;
}
