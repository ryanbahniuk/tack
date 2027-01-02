import { createGhPr, pushBranch } from "../projects/prs";
import { commitWorktreeAsync, ensureSignedCommits, jiraPrBranchName, rewordParkedCommits, sessionPrBranch, squashCommitMessage, syncBranchWithBase, uniquePrBranch, worktreeHead } from "../worktree/worktree";
import type { PrInputs, PrResult } from "../remote/run-spec";

export interface LifecycleDeps {
  commit: typeof commitWorktreeAsync;
  reword: typeof rewordParkedCommits;
  syncBase: typeof syncBranchWithBase;
  ensureSigned: typeof ensureSignedCommits;
  push: typeof pushBranch;
  createPr: typeof createGhPr;
  uniqueBranch: typeof uniquePrBranch;
  head: typeof worktreeHead;
}

export const defaultLifecycleDeps: LifecycleDeps = {
  commit: (...a) => commitWorktreeAsync(...a), reword: (...a) => rewordParkedCommits(...a), syncBase: (...a) => syncBranchWithBase(...a),
  ensureSigned: (...a) => ensureSignedCommits(...a), push: (...a) => pushBranch(...a), createPr: (...a) => createGhPr(...a),
  uniqueBranch: (...a) => uniquePrBranch(...a), head: (...a) => worktreeHead(...a),
};

export interface PrReport { title: string; body: string; slug?: string }

export interface BuilderLifecycleInput {
  repoPath: string;
  worktreePath: string;
  branch: string;
  /** The commit the agent forked from; a branch still at it has nothing to open. */
  diffBase: string | null;
  sessionId: string;
  pr: PrInputs;
  report: PrReport | null;
  outputText: string;
}

const SIGNING_FAILURE = /sign|gpg|ssh-keygen|secret key|pinentry|1password|agent refused|no such identity/i;

export function firstLine(text: string): string {
  return text.split("\n").map(line => line.trim()).find(Boolean)?.replace(/^#+\s*/, "").slice(0, 120) ?? "";
}

/** The builder's commit → reword → merge base → sign → push → open sequence, on whichever machine ran the agent. Returns null when the branch carries no changes. Never force-pushes and never pushes an unsigned commit. */
export async function runBuilderLifecycle(input: BuilderLifecycleInput, deps: LifecycleDeps = defaultLifecycleDeps): Promise<PrResult | null> {
  const title = input.report?.title.trim() || input.pr.fallbackTitle || "Update";
  const body = input.report?.body ?? (input.outputText.trim() || title);
  const message = squashCommitMessage({ title, body, commitSubjects: [] });
  const common = { title, body, draft: input.pr.draft };
  try { await deps.commit(input.worktreePath, message); }
  catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ...common, status: SIGNING_FAILURE.test(reason) ? "awaiting_signature" : "failed", error: `commit failed: ${reason}` };
  }
  const start = await deps.head(input.worktreePath);
  if (!start || start === input.diffBase) return null;
  await deps.reword(input.worktreePath, input.branch, message);
  const baseSync = await deps.syncBase(input.repoPath, input.branch, input.worktreePath, input.pr.base);
  const signing = await deps.ensureSigned(input.worktreePath, input.branch);
  if (signing.status === "error")
    return { ...common, status: "awaiting_signature", baseSync, error: `${signing.unsigned} commit(s) on ${input.branch} are unsigned and re-signing failed: ${signing.error}` };
  const pushedSha = (await deps.head(input.worktreePath)) ?? undefined;
  let prBranch = input.pr.prBranch;
  const slug = input.report?.slug?.trim();
  if (slug) {
    const candidate = input.pr.jiraKey ? jiraPrBranchName(input.pr.jiraKey, slug) : sessionPrBranch(input.sessionId, slug);
    prBranch = await deps.uniqueBranch(input.repoPath, candidate, input.pr.takenBranches);
  }
  const push = await deps.push(input.repoPath, input.branch, prBranch);
  if (!push.ok) return { ...common, status: "failed", baseSync, headBranch: prBranch, error: `git push failed: ${push.error}` };
  if (!input.pr.autoOpenPrs) return { ...common, status: "pushed", baseSync, headBranch: prBranch, pushedSha };
  try {
    const opened = await deps.createPr({ repoPath: input.repoPath, prBranch, title, body, base: input.pr.base, draft: input.pr.draft });
    return { ...common, status: "opened", baseSync, url: opened.url, number: opened.number, headBranch: opened.headBranch, pushedSha };
  } catch (error) {
    return { ...common, status: "failed", baseSync, headBranch: prBranch, pushedSha, error: error instanceof Error ? error.message : String(error) };
  }
}
