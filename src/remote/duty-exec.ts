import { FrameDecoder, decodeDutyInput, encodeFrame, type DutyInput, type DutyOutput } from "./frames";
import { incompatibility, REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "./protocol";

type Of<T extends DutyInput["type"]> = Extract<DutyInput, { type: T }>;
export type DutyProject = Of<"ensure_project">["project"];
export type GhResult = { code: number; stdout: string; stderr: string };
export type WatchAck = Omit<Extract<DutyOutput, { type: "watch_ack" }>, "type" | "id">;
export type PushResult = Omit<Extract<DutyOutput, { type: "push_result" }>, "type" | "id">;

export interface DutyExecDeps {
  hello(): Promise<{ hostName: string; gh: boolean }>;
  ensureProject(project: DutyProject): Promise<string>;
  gh(repoPath: string, args: string[], stdin?: string): Promise<GhResult>;
  push(repoPath: string, frame: Of<"push">): Promise<PushResult>;
  watchSession?(frame: Of<"watch_session">): Promise<WatchAck>;
}

/** Serves duty requests concurrently; each reply carries the request's `id`. */
export async function serveDutyExec(input: AsyncIterable<Uint8Array>, write: (data: string) => void, deps: DutyExecDeps, signal?: AbortSignal): Promise<void> {
  const decoder = new FrameDecoder(decodeDutyInput);
  const repos = new Map<string, string>();
  const inflight = new Set<Promise<void>>();
  let hello = false, closed = false;
  const emit = (frame: DutyOutput) => { try { write(encodeFrame(frame)); } catch { /* the channel is gone; the reader ends next */ } };
  const message = (error: unknown) => error instanceof Error ? error.message : String(error);
  const repoFor = (name: string) => {
    const repo = repos.get(name);
    if (!repo) throw new Error(`ensure_project required for ${name}`);
    return repo;
  };
  const handle = async (frame: DutyInput) => {
    if (frame.type === "close") { closed = true; return; }
    if (frame.type === "hello") {
      hello = false;
      const mismatch = incompatibility(frame);
      if (mismatch) throw new Error(mismatch);
      const info = await deps.hello();
      emit({ type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, watch: Boolean(deps.watchSession), ...info });
      hello = true;
      return;
    }
    if (!hello) throw new Error("hello required");
    if (frame.type === "ensure_project") {
      const repoPath = await deps.ensureProject(frame.project);
      repos.set(frame.project.name, repoPath);
      emit({ type: "project", id: frame.id, repoPath });
    } else if (frame.type === "gh") {
      emit({ type: "gh_result", id: frame.id, ...await deps.gh(repoFor(frame.project), frame.args, frame.stdin) });
    } else if (frame.type === "watch_session") {
      if (!deps.watchSession) throw new Error("this devbox does not accept watch_session");
      emit({ type: "watch_ack", id: frame.id, ...await deps.watchSession(frame) });
    } else if (frame.type === "push") {
      emit({ type: "push_result", id: frame.id, ...await deps.push(repoFor(frame.project), frame) });
    }
  };
  const dispatch = (frame: DutyInput) => {
    const id = "id" in frame ? frame.id : undefined;
    const task = handle(frame).catch(error => emit({ type: "error", ...(id ? { id } : {}), message: message(error) })).finally(() => { inflight.delete(task); });
    inflight.add(task);
  };
  try {
    const iterator = input[Symbol.asyncIterator]();
    for (;;) {
      if (signal?.aborted || closed) break;
      const next = await iterator.next();
      if (next.done || signal?.aborted) break;
      for (const frame of decoder.push(next.value)) {
        if (frame.type === "hello") await handle(frame).catch(error => emit({ type: "error", message: message(error) }));
        else dispatch(frame);
        if (closed) break;
      }
    }
    if (!signal?.aborted && !closed) decoder.finish();
  } finally {
    await Promise.allSettled([...inflight]);
  }
}
