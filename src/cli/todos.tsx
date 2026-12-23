import React, { useEffect, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { TackConfig } from "../config/schema";
import { completeTodo, createTodo, getSession, listAgents, listSessionPrs, listTodos, moveTodo, type TodoRow } from "../db";
import { promoteTodo, reconcileTodos } from "../todo/todos";
import { todoSessionStatus } from "../todo/status";

export function TodosPanel({ config, onBack, onOpen, width, height = 24, tmuxSessions }: { config: TackConfig | null; onBack: () => void; onOpen: (id: string) => void; width: number; height?: number; tmuxSessions?: ReadonlySet<string> }) {
  const [todos, setTodos] = useState<TodoRow[]>([]);
  const [cursor, setCursor] = useState(0);
  const [typing, setTyping] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const refresh = () => { reconcileTodos(); setTodos(listTodos()); };
  useEffect(() => { refresh(); const timer = setInterval(refresh, 1000); return () => clearInterval(timer); }, []);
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
    if (key.downArrow || input === "j") return setCursor(Math.min(index + 1, todos.length - 1));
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
  const visible = Math.max(1, height - 4), start = Math.max(0, Math.min(index - visible + 1, todos.length - visible));
  return <Box flexDirection="column"><Text bold>To-dos</Text>{todos.length === 0 && <Text dimColor>No to-dos yet. Press a to add one.</Text>}{todos.slice(start, start + visible).map((todo, offset) => {
    const i = start + offset;
    const badge = todo.session_id ? todoSessionStatus({ session: getSession(todo.session_id), agents: listAgents(todo.session_id), prs: listSessionPrs(todo.session_id), tmuxSessions: tmux }) : null;
    const suffix = todo.session_id && badge ? ` · ${todo.session_id} ${badge.label}` : "";
    const title = todo.title.slice(0, Math.max(0, width - suffix.length - 8));
    return <Text key={todo.id} color={i === index ? "cyan" : undefined}>{i === index ? "❯" : " "} {todo.position}. {title}{todo.session_id && badge ? <Text color={badge.color}> · {todo.session_id} {badge.label}</Text> : null}</Text>;
  })}<Text color={status.startsWith("Error:") ? "red" : busy ? "yellow" : status ? "green" : undefined}>{typing !== null ? `Add: ${typing}█` : confirm ? "Mark this to-do done? y/N" : status}</Text><Text dimColor>j/k move · J/K reorder · a add · x done · p promote · enter/o open · esc/q back</Text></Box>;
}
