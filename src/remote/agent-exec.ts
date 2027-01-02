import { FrameDecoder, decodeInputFrame, encodeFrame, type AgentExecInput, type AgentExecOutput, type RunState } from "./frames";
import { incompatibility, REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "./protocol";
import type { PreparedWorktree } from "./agent-worktree";

type Input<T extends AgentExecInput["type"]> = Extract<AgentExecInput, { type: T }>;
export type InboxFrame = Input<"cancel"> | Input<"context"> | Input<"amendment_verdict"> | Input<"flag_decision">;

export interface AgentExecDeps {
  hello(): Promise<Extract<AgentExecOutput, { type: "hello" }>>;
  ensureProject(project: Input<"ensure_project">["project"]): Promise<string>;
  prepare(repo: string, frame: Input<"prepare">): Promise<PreparedWorktree>;
  dispatch(frame: Input<"dispatch">, repo: string): Promise<RunState>;
  attach(frame: Input<"attach">, emit: (frame: AgentExecOutput) => void, signal: AbortSignal): Promise<void>;
  inbox(frame: InboxFrame): void;
  monitorStart(frame: Input<"monitor_start">): Promise<RunState>;
  feed(frame: Input<"feed">): void;
  cleanup(sessionId: string): Promise<void>;
}

type Stage = Extract<AgentExecOutput, { type: "error" }>["stage"];
const STAGES: Partial<Record<AgentExecInput["type"], Stage>> = {
  ensure_project: "ensure_project", prepare: "prepare", dispatch: "dispatch", attach: "attach", cancel: "inbox", context: "inbox",
  amendment_verdict: "inbox", flag_decision: "inbox", feed: "inbox", monitor_start: "monitor",
};

/** The short ssh control session: setup, dispatch, inbox messages and attach. It owns no run, so closing it never stops one. */
export async function serveAgentExec(input: AsyncIterable<Uint8Array>, write: (data: string) => void, deps: AgentExecDeps, signal?: AbortSignal): Promise<void> {
  const decoder = new FrameDecoder(decodeInputFrame);
  let hello = false, repo: string | null = null;
  const viewer = new AbortController();
  let attaching: Promise<void> | null = null;
  const emit = (frame: AgentExecOutput) => {
    try { write(encodeFrame(frame)); } catch { viewer.abort(); }
  };
  const handle = async (frame: AgentExecInput) => {
    if (frame.type === "hello") {
      hello = false;
      const mismatch = incompatibility(frame);
      if (mismatch) throw new Error(mismatch);
      emit(await deps.hello()); hello = true; return;
    }
    if (!hello) throw new Error("hello required");
    switch (frame.type) {
      case "cleanup": await deps.cleanup(frame.sessionId); emit({ type: "ack" }); return;
      case "ensure_project": repo = null; repo = await deps.ensureProject(frame.project); emit({ type: "project", repoPath: repo }); return;
      case "prepare":
        if (!repo) throw new Error("ensure_project required");
        emit({ type: "prepared", ...await deps.prepare(repo, frame) }); return;
      case "dispatch":
        if (!repo) throw new Error("ensure_project required");
        emit({ type: "dispatched", state: await deps.dispatch(frame, repo) }); return;
      case "monitor_start": emit({ type: "dispatched", state: await deps.monitorStart(frame) }); return;
      case "feed": deps.feed(frame); emit({ type: "ack" }); return;
      case "attach":
        if (attaching) throw new Error("A run is already attached");
        attaching = deps.attach(frame, emit, viewer.signal).catch(error => emit({ type: "error", stage: "attach", message: error instanceof Error ? error.message : String(error) }))
          .finally(() => { attaching = null; });
        return;
      default: deps.inbox(frame); emit({ type: "ack" });
    }
  };
  const iterator = input[Symbol.asyncIterator]();
  let stopInput: (() => void) | undefined;
  const stopped = new Promise<IteratorResult<Uint8Array>>(resolve => {
    stopInput = () => resolve({ done: true, value: undefined });
    if (signal?.aborted) stopInput(); else signal?.addEventListener("abort", stopInput, { once: true });
  });
  try {
    for (;;) {
      if (signal?.aborted) break;
      const next = signal ? await Promise.race([iterator.next(), stopped]) : await iterator.next();
      if (next.done || signal?.aborted) break;
      for (const frame of decoder.push(next.value)) {
        if (signal?.aborted) break;
        try { await handle(frame); }
        catch (error) { emit({ type: "error", stage: STAGES[frame.type] ?? "hello", message: error instanceof Error ? error.message : String(error) }); }
      }
    }
    if (!signal?.aborted) decoder.finish();
  } finally {
    if (stopInput) signal?.removeEventListener("abort", stopInput);
    viewer.abort();
    await attaching;
    if (signal?.aborted) void iterator.return?.().catch(() => {});
  }
}

export function localHello(hostName: string, runtimes: Extract<AgentExecOutput, { type: "hello" }>["runtimes"]): Extract<AgentExecOutput, { type: "hello" }> {
  return { type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName, runtimes };
}
