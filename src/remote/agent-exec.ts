import { FrameDecoder, decodeInputFrame, encodeFrame, type AgentExecInput, type AgentExecOutput } from "./frames";
import { incompatibility, REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "./protocol";
import type { PreparedWorktree } from "./agent-worktree";

export type RunFrame = Extract<AgentExecInput, { type: "run" }>;
export interface AgentExecDeps {
  hello(): Promise<Extract<AgentExecOutput, { type: "hello" }>>;
  ensureProject(project: Extract<AgentExecInput, { type: "ensure_project" }>["project"]): Promise<string>;
  prepare(repo: string | null, frame: Extract<AgentExecInput, { type: "prepare" }>): Promise<PreparedWorktree>;
  run(frame: RunFrame, worktree: PreparedWorktree, signal: AbortSignal, emit: (frame: AgentExecOutput) => void): Promise<{ ok: boolean; headSha: string }>;
  cleanup(sessionId: string): Promise<void>;
  rpcResult?(frame: Extract<AgentExecInput, { type: "rpc_result" }>): void;
}

export async function serveAgentExec(input: AsyncIterable<Uint8Array>, write: (data: string) => void, deps: AgentExecDeps, signal?: AbortSignal): Promise<void> {
  const decoder = new FrameDecoder(decodeInputFrame);
  let hello = false, repo: string | null = null, worktree: PreparedWorktree | null = null;
  let abort: AbortController | null = null, running: Promise<void> | null = null;
  const cancel = () => { abort?.abort(); };
  const emit = (frame: AgentExecOutput) => {
    try { write(encodeFrame(frame)); } catch { cancel(); }
  };
  const handle = async (frame: AgentExecInput) => {
    if (frame.type === "cancel") { abort?.abort(); return; }
    if (frame.type === "rpc_result") { deps.rpcResult?.(frame); return; }
    if (running) throw new Error("A run is already active");
    if (frame.type === "hello") {
      hello = false;
      const mismatch = incompatibility(frame);
      if (mismatch) throw new Error(mismatch);
      emit(await deps.hello()); hello = true; return;
    }
    if (!hello) throw new Error("hello required");
    if (frame.type === "cleanup") { await deps.cleanup(frame.sessionId); return; }
    if (frame.type === "ensure_project") { repo = null; worktree = null; repo = await deps.ensureProject(frame.project); emit({ type: "project", repoPath: repo }); return; }
    if (frame.type === "prepare") {
      if (!repo && frame.worktree.kind !== "scratch") throw new Error("ensure_project required");
      worktree = null;
      worktree = await deps.prepare(repo, frame);
      emit({ type: "prepared", ...worktree }); return;
    }
    if (!worktree) throw new Error("prepare required");
    const prepared = worktree;
    worktree = null;
    abort = new AbortController();
    const controller = abort;
    running = deps.run(frame, prepared, controller.signal, emit).then(
      result => emit({ type: "finished", ...result }),
      error => emit({ type: "error", stage: "run", message: error instanceof Error ? error.message : String(error) }),
    ).finally(() => { if (abort === controller) abort = null; running = null; });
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
        catch (error) {
          const stage = frame.type === "ensure_project" ? "ensure_project" : frame.type === "prepare" ? "prepare" : frame.type === "run" ? "run" : "hello";
          emit({ type: "error", stage, message: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    if (!signal?.aborted) decoder.finish();
  } finally {
    if (stopInput) signal?.removeEventListener("abort", stopInput);
    cancel();
    await running;
    if (signal?.aborted) void iterator.return?.().catch(() => {});
  }
}

export function localHello(hostName: string, runtimes: Extract<AgentExecOutput, { type: "hello" }>["runtimes"]): Extract<AgentExecOutput, { type: "hello" }> {
  return { type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName, runtimes };
}
