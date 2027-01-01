import React, { useEffect, useState } from "react";
import { Box, Text, useInput } from "ink";
import { answerSession, type SessionAnswer } from "../../session/answer";
import { tmuxCapturePane } from "../../session/tmux";
import { Inbox, inboxAnsweredAt, inboxAnsweredIds, inboxDetail, inboxItems, inboxKey, pruneInboxAnswered, waitingScreenshot, type InboxAnswered } from "../inbox";
import { approveRunFlag, delegateRunFlag, dismissRunFlag, rejectRunFlag } from "../../session/run-flags";
import { SUPERVISOR_FLAG_TARGET } from "../../db";
import { INBOX_HINT, focusHint } from "../dashboard-focus";
import { useSessionActions } from "./actions";
import { Footer, cycleLayout, footerHeight, handleNavigation, type ViewProps } from "./common";
import { StatusLine } from "./components";
import { useKeyBar, useRows, useShared, useTerminalSize, useVisible } from "./hooks";
import { TodosView } from "./todos-view";

export function InboxView({ config, host, initialNotice }: ViewProps) {
  const size = useTerminalSize();
  const [state, update] = useShared();
  const visible = useVisible(host);
  const { rows, refresh } = useRows(config, false, visible, false);
  const pending = inboxItems(rows);
  const selected = pending.find(v => inboxKey(v) === state.inboxId) ?? pending[0];
  const selectedKey = selected ? inboxKey(selected) : null;
  const [typing, setTyping] = useState<"feedback" | "reply" | "delegate" | null>(null);
  const [text, setText] = useState("");
  const [status, setStatus] = useState<{ id: string; text: string; at: number } | null>(null);
  const [answered, setAnswered] = useState<InboxAnswered>(() => new Map());
  const [, setClock] = useState(0);
  const [scroll, setScroll] = useState(0);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [capture, setCapture] = useState("");
  const [inline, setInline] = useState<"todos" | null>(null);
  const open = (view: "todos") => { if (!host.openWindow(view)) setInline(view); };
  useKeyBar(host, INBOX_HINT);
  const actions = useSessionActions({ view: "inbox", config, host, rows, refresh, selected, state, update, height: size.rows, visible, initialNotice });

  const lastAnswerAt = Math.max(0, ...[...answered.values()].map(entry => entry.at));
  useEffect(() => { if (!lastAnswerAt) return; const timer = setTimeout(() => setClock(n => n + 1), Math.max(0, lastAnswerAt + 3000 - Date.now())); return () => clearTimeout(timer); }, [lastAnswerAt]);
  useEffect(() => { if (!visible) return; const timer = setInterval(() => setClock(v => v + 1), 60000); return () => clearInterval(timer); }, [visible]);
  useEffect(() => { setAnswered(prev => pruneInboxAnswered(prev, pending.map(v => v.session))); }, [rows]);
  useEffect(() => { if (expandedId && !pending.some(v => inboxKey(v) === expandedId)) { setExpandedId(null); setScroll(0); } }, [expandedId, rows]);
  useEffect(() => {
    const target = pending.find(v => v.session.id === state.sessionId);
    if (state.sessionId && selected?.session.id !== state.sessionId && target) {
      update({ inboxId: inboxKey(target) });
      setScroll(0); setExpandedId(null);
    }
  }, [state.sessionId]);
  useEffect(() => {
    const session = selected?.session;
    if (!visible || !session || session.awaiting_reason === "error" || session.awaiting_reason === "flag" || (inboxDetail(session) && inboxDetail(session)?.kind !== "permission")) { setCapture(""); return; }
    const read = () => setCapture(tmuxCapturePane(session.id, 15).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split("\n").slice(-15).join("\n"));
    read(); const timer = setInterval(read, 5000); return () => clearInterval(timer);
  }, [visible, selected?.session.id, selected?.session.awaiting_detail]);

  const record = (id: string, awaitingAt: string, result: ReturnType<typeof answerSession>) => {
    if (!result.ok) { setStatus({ id, text: result.reason, at: Date.now() }); return; }
    setStatus(v => v?.id === id ? null : v);
    setAnswered(prev => new Map(prev).set(id, { awaitingAt, at: Date.now() }));
  };

  useInput((input, key) => {
    if (key.ctrl && input === "c" && !typing) return host.quit();
    if (inline) return;
    if (actions.handleModalKey(input, key)) return;
    if (typing) {
      if (key.escape) { setTyping(null); setText(""); return; }
      if (key.return) {
        if (typing === "delegate" && selected?.flag) {
          try { delegateRunFlag(selected.flag.id, text.trim() || undefined); setStatus({ id: selectedKey!, text: "sent to supervisor", at: Date.now() }); }
          catch (error) { setStatus({ id: selectedKey!, text: (error as Error).message, at: Date.now() }); }
          refresh();
        } else if (selected?.session.awaiting_input_at) {
          const session = selected.session;
          const answer: SessionAnswer = typing === "feedback" ? { kind: "plan", accept: false, feedback: text } : { kind: "text", text };
          record(session.id, session.awaiting_input_at!, answerSession(session.id, { reason: session.awaiting_reason!, awaitingAt: session.awaiting_input_at! }, answer));
        }
        setTyping(null); setText(""); return;
      }
      if (key.backspace || key.delete) { setText(t => t.slice(0, -1)); return; }
      if (!key.ctrl && !key.meta && input) setText(t => t + input.replace(/[\r\n]/g, " "));
      return;
    }
    if (handleNavigation(input, key, { host, config, open })) return;
    if (input === "s") return cycleLayout(state, size.columns, update, host);
    if (input === "q") return host.quit();
    const session = selected?.session;
    if (input === "j" || key.downArrow || input === "k" || key.upArrow) {
      const index = Math.max(0, pending.findIndex(v => inboxKey(v) === selectedKey));
      const next = pending[Math.max(0, Math.min(pending.length - 1, index + (input === "j" || key.downArrow ? 1 : -1)))];
      if (next) { update({ inboxId: inboxKey(next), sessionId: next.session.id }); setScroll(0); setExpandedId(null); }
      return;
    }
    if (selected?.flag && session) {
      const flag = selected.flag;
      const report = (text: string) => setStatus({ id: selectedKey!, text, at: Date.now() });
      const act = (run: () => string) => { try { report(run()); } catch (error) { report((error as Error).message); } refresh(); };
      const supervisorFlag = flag.agent_id === SUPERVISOR_FLAG_TARGET;
      if (input === "o" || key.return) return host.handoff({ kind: "resume", id: session.id });
      if (input === " ") { setExpandedId(v => v === selectedKey ? null : selectedKey); setScroll(0); return; }
      if (key.ctrl && (input === "d" || input === "u")) { if (expandedId === selectedKey) setScroll(v => Math.max(0, v + (input === "d" ? 5 : -5))); return; }
      if (input === "f") return setTyping("delegate");
      if (input === "y" && !supervisorFlag) return act(() => `approved · ${approveRunFlag(flag.id).outcome}`);
      if (input === "x" && !supervisorFlag) return act(() => { rejectRunFlag(flag.id); return `stopped ${flag.agent_id}`; });
      if (input === "d" && supervisorFlag) return act(() => { dismissRunFlag(flag.id); return "dismissed"; });
      return;
    }
    if (!session?.awaiting_input_at) return;
    const detail = inboxDetail(session);
    const screenshot = detail?.kind === "screenshot" ? detail : waitingScreenshot(selected!);
    if (screenshot && (input === "a" || detail?.kind === "screenshot" && (input === "o" || key.return))) return host.handoff({ kind: "screenshot", sessionId: session.id, agentId: screenshot.agentId });
    if (input === "o" || key.return) return host.handoff({ kind: "resume", id: session.id });
    if (input === " ") { setExpandedId(v => v === session.id ? null : session.id); setScroll(0); return; }
    if (key.ctrl && (input === "d" || input === "u")) { if (expandedId === session.id) setScroll(v => Math.max(0, v + (input === "d" ? 5 : -5))); return; }
    if (detail?.kind === "screenshot") return;
    if (input === "n" && session.awaiting_reason === "plan") return setTyping("feedback");
    if (input === "r" && (session.awaiting_reason === "error" || detail?.kind === "error")) return actions.restartFromDashboard(session.id, (message) => setStatus({ id: session.id, text: message, at: Date.now() }));
    if (input === "r" && detail?.kind === "text") return setTyping("reply");
    let answer: SessionAnswer | null = null;
    if (input === "y" && session.awaiting_reason === "plan") answer = { kind: "plan", accept: true };
    if (/^[1-9]$/.test(input) && session.awaiting_reason === "permission") answer = { kind: "permission", option: Number(input) };
    if (/^[1-9]$/.test(input) && detail?.kind === "ask") answer = { kind: "ask", option: Number(input) };
    if (answer) record(session.id, session.awaiting_input_at, answerSession(session.id, { reason: session.awaiting_reason!, awaitingAt: session.awaiting_input_at }, answer));
  });

  if (actions.modal) return actions.modal;
  if (inline === "todos") return <TodosView config={config} host={host} onBack={() => setInline(null)} />;

  const footer = !host.inDashboard && size.rows >= 16 ? [`${INBOX_HINT}${focusHint(state.prefix, state.nested)}`] : [];
  const headingRows = host.inDashboard ? 0 : 1;
  const height = Math.max(0, size.rows - 1 - headingRows - (actions.shownGlobal ? 1 : 0) - (footer.length ? footerHeight(footer, size.columns) + 1 : 0));
  const selectedAnsweredAt = selected ? inboxAnsweredAt(answered, selected.session) : null;
  return (
    <Box flexDirection="column" width={size.columns} maxHeight={Math.max(0, size.rows - 1)} overflowY="hidden">
      {headingRows ? <Text bold>Inbox</Text> : null}
      {actions.shownGlobal ? <StatusLine status={actions.shownGlobal} frame={actions.frame} /> : null}
      <Inbox
        screenshot={selected && inboxDetail(selected.session)?.kind !== "screenshot" ? waitingScreenshot(selected) : undefined}
        expanded={expandedId === selectedKey}
        items={pending.map(v => v.session)}
        keys={pending.map(inboxKey)}
        selectedId={selectedKey}
        width={size.columns}
        height={height}
        capture={capture}
        scroll={scroll}
        status={selectedAnsweredAt !== null && Date.now() - selectedAnsweredAt >= 3000 ? "still waiting · o to open" : status && status.id === selectedKey ? status.text : ""}
        typing={typing ? `${typing === "delegate" ? "note for supervisor (optional): " : ""}${text}` : null}
        answeredIds={inboxAnsweredIds(answered, pending.map(v => v.session))}
      />
      <Footer lines={footer} columns={size.columns} confirming={false} />
    </Box>
  );
}
