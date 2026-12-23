import { completeTodo, getSession, getTodo, linkTodoSession, listSessionPrs, listTodos, type TodoRow } from "../db";
import { readArtifact } from "../artifacts/store";
import type { TackConfig } from "../config/schema";
import { sessionPrsSettled } from "../session/pr-completion";
import { tmuxAvailable } from "../session/tmux";
import { spawnSessionTitler } from "../session/title";
import { createSupervisorSession, superviseInteractive, writeSupervisorPrompt } from "../supervisor/supervise";

export function resolveTodoRef(ref: string): TodoRow {
  const todo = /^\d+$/.test(ref) ? listTodos()[Number(ref) - 1] : getTodo(ref);
  if (!todo) throw new Error(`Unknown to-do: ${ref}`);
  return todo;
}
export function reconcileTodos(): TodoRow[] {
  const completed: TodoRow[] = [];
  for (const todo of listTodos()) {
    if (!todo.session_id) continue;
    const session = getSession(todo.session_id);
    const reason = !session ? "session_deleted" : session.status === "archived" ? "session_archived" : sessionPrsSettled(listSessionPrs(session.id)) ? "session_prs_merged" : null;
    if (reason) completed.push(completeTodo(todo.id, reason));
  }
  return completed;
}
export async function promoteTodo(ref: string, config: TackConfig, deps: { tmuxAvailable?: typeof tmuxAvailable; superviseInteractive?: typeof superviseInteractive; spawnSessionTitler?: typeof spawnSessionTitler } = {}) {
  const todo = resolveTodoRef(ref);
  if (todo.completed_at) throw new Error("To-do is already done");
  if (todo.session_id) throw new Error("To-do is already promoted");
  if (!(deps.tmuxAvailable ?? tmuxAvailable)()) throw new Error("tmux is required to promote a to-do");
  const body = readArtifact(todo.body_ref);
  const session = createSupervisorSession(body, config);
  writeSupervisorPrompt(session.id, body);
  (deps.spawnSessionTitler ?? spawnSessionTitler)(session.id);
  linkTodoSession(todo.id, session.id);
  const result = await (deps.superviseInteractive ?? superviseInteractive)({ session, prompt: body, resume: false, config, park: true });
  if (!result.detached) throw new Error(`Failed to park supervisor for session ${session.id}`);
  return session;
}
