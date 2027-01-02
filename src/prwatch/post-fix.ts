import {
  buildConversationReplyBody, buildReplyBody, fetchPrBody, ghViewerLogin, postIssueComment, postReviewThreadReply, pushBranch, updatePrBody,
} from "../projects/prs";
import type { PrFeedbackKind } from "../db";
import { commitWorktreeAsync, ensureSignedCommits, worktreeBase, worktreeHead } from "../worktree/worktree";
import type { FixReplyRecord, PostFixResult } from "../remote/run-spec";

export interface ReportedFixItem {
  id: string;
  sourceId: string;
  sourceKind: string;
  inReplyTo: string | null;
  author: string | null;
  isBot: boolean;
  url: string | null;
  original: string;
  /** "pending" until the agent reports a verdict for the item. */
  decision: string;
  reply: string | null;
}

export interface PostFixActInput {
  worktreePath: string | null;
  branch: string | null;
  repoPath: string;
  diffBase: string | null;
  prHeadBranch: string | null;
  prNumber: number | null;
  prUrl: string;
  autoPush: boolean;
  replies: boolean;
  commitSubject: string;
  baseDescription: string | null;
  proposedDescription: string | null;
  items: ReportedFixItem[];
}

export interface PostFixActDeps {
  commit: typeof commitWorktreeAsync;
  ensureSigned: typeof ensureSignedCommits;
  push: typeof pushBranch;
  head: typeof worktreeHead;
  base: typeof worktreeBase;
  fetchBody: typeof fetchPrBody;
  updateBody: typeof updatePrBody;
  login: typeof ghViewerLogin;
  threadReply: typeof postReviewThreadReply;
  issueComment: typeof postIssueComment;
}

export const defaultPostFixActDeps: PostFixActDeps = {
  commit: (...a) => commitWorktreeAsync(...a), ensureSigned: (...a) => ensureSignedCommits(...a), push: (...a) => pushBranch(...a),
  head: (...a) => worktreeHead(...a), base: (...a) => worktreeBase(...a), fetchBody: (...a) => fetchPrBody(...a),
  updateBody: (...a) => updatePrBody(...a), login: (...a) => ghViewerLogin(...a), threadReply: (...a) => postReviewThreadReply(...a),
  issueComment: (...a) => postIssueComment(...a),
};

const normalize = (body: string) => body.replace(/\r\n/g, "\n").trim();

/** The machine-local half of a fixer's post-fix step: commit, sign, push without force, update the description and post replies. It reads and writes no Tack state; the laptop records its result. */
export async function postFixAct(input: PostFixActInput, log: (message: string) => void = () => {}, deps: PostFixActDeps = defaultPostFixActDeps): Promise<PostFixResult> {
  let pushedSha: string | undefined;
  let outcome: PostFixResult["outcome"] = "no_changes";
  const { worktreePath, branch, prHeadBranch } = input;
  if (worktreePath && branch && prHeadBranch) {
    try { await deps.commit(worktreePath, input.commitSubject); }
    catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { outcome: "awaiting_signature", error: `safety-net commit failed: ${reason}`, descriptionUpdated: false, replies: [] };
    }
    const head = await deps.head(worktreePath);
    const base = input.diffBase ?? await deps.base(input.repoPath, branch);
    if (head && head !== base) {
      if (input.autoPush) {
        const signing = await deps.ensureSigned(worktreePath, branch);
        if (signing.status === "error")
          return { outcome: "awaiting_signature", error: `re-signing ${signing.unsigned} unsigned commit(s) failed: ${signing.error}`, descriptionUpdated: false, replies: [] };
        const push = await deps.push(worktreePath, "HEAD", prHeadBranch);
        if (!push.ok) return { outcome: "push_rejected", error: push.error, descriptionUpdated: false, replies: [] };
        pushedSha = (await deps.head(worktreePath)) ?? undefined;
        outcome = "pushed";
      } else outcome = "not_pushed";
    }
  }

  let descriptionUpdated = false, description: string | undefined;
  try {
    const proposed = input.proposedDescription ?? "";
    if ((outcome === "pushed" || outcome === "no_changes") && proposed.trim() && input.baseDescription && input.prNumber !== null) {
      const live = await deps.fetchBody(input.repoPath, input.prNumber);
      if (normalize(live) === normalize(proposed)) { descriptionUpdated = true; description = proposed; }
      else if (normalize(live) !== normalize(input.baseDescription)) log("skipped description update (edited on GitHub during the run)");
      else { await deps.updateBody(input.repoPath, input.prNumber, proposed); descriptionUpdated = true; description = proposed; }
    }
  } catch (error) { log(`description update failed: ${(error as Error).message}`); }

  const replies: FixReplyRecord[] = [];
  const conversation: ReportedFixItem[] = [];
  let login: string | null | undefined;
  const sender = async () => {
    if (login === undefined) {
      try { login = await deps.login(input.repoPath); }
      catch (error) { log(`GitHub login lookup failed: ${(error as Error).message}`); login = null; }
    }
    return login;
  };
  const kind = (item: ReportedFixItem) => item.sourceKind as PrFeedbackKind;
  const fixSha = (item: ReportedFixItem) => item.decision === "fixed" ? pushedSha?.slice(0, 7) : null;
  for (const item of input.items) {
    if (item.decision === "pending" || item.reply === null) {
      replies.push({ feedbackId: item.id, handled: item.decision === "pending" ? "unreported" : "skipped" });
      continue;
    }
    if (!input.replies || item.decision === "blocked" || (item.sourceKind === "ci_check" && item.decision !== "fixed") || (item.decision === "not_applicable" && item.isBot) || !item.reply.trim()) {
      replies.push({ feedbackId: item.id, handled: "skipped" });
      continue;
    }
    if (item.sourceKind !== "review_thread") { conversation.push(item); continue; }
    const body = buildReplyBody({ sender: await sender(), kind: kind(item), author: item.author, isBot: item.isBot, original: item.original, reply: item.reply, fixSha: fixSha(item) });
    try {
      const url = item.inReplyTo
        ? await deps.threadReply(input.repoPath, input.prNumber!, item.inReplyTo, body)
        : await deps.issueComment(input.repoPath, input.prNumber!, body);
      replies.push({ feedbackId: item.id, handled: "posted", url });
    } catch (error) {
      log(`reply to ${item.sourceId} failed: ${(error as Error).message}`);
      replies.push({ feedbackId: item.id, handled: "failed" });
    }
  }
  if (conversation.length) {
    const body = buildConversationReplyBody(conversation.map(item => ({
      kind: kind(item), url: item.url ?? input.prUrl, author: item.author, isBot: item.isBot, original: item.original, reply: item.reply!, fixSha: fixSha(item),
    })), { sender: await sender() });
    let url: string | null = null;
    try { url = await deps.issueComment(input.repoPath, input.prNumber!, body); }
    catch (error) { log(`conversation reply failed: ${(error as Error).message}`); }
    for (const item of conversation) replies.push({ feedbackId: item.id, handled: url ? "posted" : "failed", url });
  }
  return { outcome, ...(pushedSha ? { pushedSha } : {}), descriptionUpdated, ...(description !== undefined ? { description } : {}), replies };
}
