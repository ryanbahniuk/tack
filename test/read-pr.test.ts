import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { TackConfig } from "../src/config/schema";
import { createSession, getDb, upsertSessionPr } from "../src/db";
import { createSupervisorServer } from "../src/mcp/supervisor-server";
import { TACK_HOME } from "../src/paths";
import { deleteSession } from "../src/session/lifecycle";
import { sessionSnapshotsRoot } from "../src/worktree/worktree";

if (!TACK_HOME.startsWith(realpathSync(tmpdir())) && !TACK_HOME.startsWith(tmpdir()))
  throw new Error(`read_pr tests need a scratch TACK_HOME (got ${TACK_HOME}); run via \`bun test\``);

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "tack-read-pr-test-")));
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Tack Test",
  GIT_AUTHOR_EMAIL: "tack@example.invalid",
  GIT_COMMITTER_NAME: "Tack Test",
  GIT_COMMITTER_EMAIL: "tack@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

function git(args: string[], cwd: string): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return (r.stdout ?? "").trim();
}

function commit(repo: string, file: string, content: string): string {
  writeFileSync(join(repo, file), content);
  git(["add", file], repo);
  git(["commit", "--quiet", "-m", `write ${file}`], repo);
  return git(["rev-parse", "HEAD"], repo);
}

const URL = "https://github.com/acme/app/pull/7";
const sessions: string[] = [];
const clients: Client[] = [];
let n = 0;

async function setup(state = "open") {
  const dir = join(scratch, `case-${++n}`);
  mkdirSync(dir, { recursive: true });
  const origin = join(dir, "origin.git");
  git(["init", "--quiet", "--bare", "--initial-branch=main", origin], dir);
  const author = join(dir, "author");
  git(["init", "--quiet", "--initial-branch=main", author], dir);
  const fork = commit(author, "README.md", "initial\n");
  git(["remote", "add", "origin", origin], author);
  git(["push", "--quiet", "origin", "main"], author);
  const project = join(dir, "project");
  git(["clone", "--quiet", origin, project], dir);
  git(["checkout", "--quiet", "-b", "feature"], author);
  commit(author, "big.txt", Array.from({ length: 250 }, (_, i) => `line ${i}\n`).join(""));
  const head = commit(author, "small.txt", "small\n");
  git(["push", "--quiet", "origin", "feature", "feature:refs/pull/7/head"], author);
  git(["checkout", "--quiet", "main"], author);
  commit(author, "unrelated.txt", "main moved\n");
  git(["push", "--quiet", "origin", "main"], author);

  const session = createSession({});
  sessions.push(session.id);
  upsertSessionPr({ sessionId: session.id, projectName: "app", number: 7, url: URL, title: "Add files", state, headBranch: "feature" });
  getDb().prepare("UPDATE session_prs SET base_branch = 'main' WHERE session_id = ?").run(session.id);
  const config = { projects: [{ name: "app", path: project }], personas: [], autoOpenPrs: false, prWatch: { enabled: false } } as unknown as TackConfig;
  const server = createSupervisorServer(session.id, config, join(tmpdir(), "tack-missing-config.ts"));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  clients.push(client);
  const call = async (args: Record<string, unknown>) => {
    const res = await client.callTool({ name: "read_pr", arguments: args });
    const body = (res.content as { text: string }[])[0]!.text;
    if (res.isError) throw new Error(body);
    return JSON.parse(body);
  };
  return { origin, project, author, fork, head, session, config, call };
}

afterAll(async () => {
  for (const client of clients) await client.close();
  for (const id of sessions) {
    deleteSession(id);
    rmSync(sessionSnapshotsRoot(id), { recursive: true, force: true });
  }
  rmSync(scratch, { recursive: true, force: true });
});

describe("read_pr", () => {
  test("resolves a session PR by number, by #n and by URL", async () => {
    const { call } = await setup();
    for (const pr of [7, "#7", URL]) expect(await call({ pr })).toMatchObject({ number: 7, url: URL });
  });

  test("rejects a PR that isn't in the session", async () => {
    const { call } = await setup();
    await expect(call({ pr: 8 })).rejects.toThrow("isn't a PR in this session");
  });

  test("returns the diff from the merge base and a detached snapshot at the head, leaving the user's checkout alone", async () => {
    const { call, project, fork, head, session } = await setup();
    const out = await call({ pr: 7 });
    expect(out).toMatchObject({
      title: "Add files", state: "open", baseBranch: "main", headBranch: "feature",
      path: join(sessionSnapshotsRoot(session.id), "app@pr-7"),
      headSha: head, baseSha: fork, fetched: true, truncated: true, nextOffset: 200,
    });
    expect(out.note).toBeUndefined();
    expect(out.diffFiles).toEqual([
      { path: "big.txt", added: 250, removed: 0 },
      { path: "small.txt", added: 1, removed: 0 },
    ]);
    expect(out.diffPreview).toStartWith("diff --git a/big.txt b/big.txt");
    expect(out.diffPreview).toEndWith("call read_pr again with offset=200");
    expect(git(["rev-parse", "HEAD"], out.path)).toBe(head);
    expect(readFileSync(join(out.path, "small.txt"), "utf8")).toBe("small\n");
    expect(git(["rev-parse", "HEAD"], project)).toBe(fork);
    expect(git(["status", "--porcelain"], project)).toBe("");
  });

  test("offset pages through the diff and path filters it", async () => {
    const { call } = await setup();
    const rest = await call({ pr: 7, offset: 200 });
    expect(rest.truncated).toBe(false);
    expect(rest.diffPreview).toEndWith("+small");
    const filtered = await call({ pr: 7, path: "small.txt" });
    expect(filtered.diffPreview).toStartWith("diff --git a/small.txt b/small.txt");
    expect(filtered.diffPreview).not.toContain("big.txt");
    expect(filtered.diffFiles).toHaveLength(2);
  });

  test("re-reading after the head branch moves updates the snapshot in place", async () => {
    const { call, author } = await setup();
    const first = await call({ pr: 7 });
    git(["checkout", "--quiet", "feature"], author);
    const next = commit(author, "later.txt", "later\n");
    git(["push", "--quiet", "origin", "feature"], author);
    const second = await call({ pr: 7 });
    expect(second).toMatchObject({ path: first.path, headSha: next });
    expect(readFileSync(join(second.path, "later.txt"), "utf8")).toBe("later\n");
  });

  test("falls back to refs/pull/<n>/head when the head branch is deleted on origin", async () => {
    const { call, author, head } = await setup("closed");
    await call({ pr: 7 });
    git(["push", "--quiet", "origin", ":feature"], author);
    expect(await call({ pr: 7 })).toMatchObject({ state: "closed", headSha: head, fetched: true });
  });

  test("a PR merged with a merge commit still shows its diff", async () => {
    const { call, author, fork, head } = await setup("merged");
    git(["merge", "--quiet", "--no-ff", "-m", "merge feature", "feature"], author);
    git(["push", "--quiet", "origin", "main", ":feature"], author);
    const out = await call({ pr: 7 });
    expect(out).toMatchObject({ headSha: head, baseSha: fork });
    expect(out.diffFiles.map((f: { path: string }) => f.path)).toEqual(["big.txt", "small.txt"]);
  });

  test("an unreachable origin serves the last fetch with a note, and errors when there is none", async () => {
    const { call, project, head } = await setup();
    await call({ pr: 7 });
    git(["remote", "set-url", "origin", join(scratch, "missing.git")], project);
    const out = await call({ pr: 7 });
    expect(out).toMatchObject({ headSha: head, fetched: false });
    expect(out.note).toContain("last-fetched");

    const fresh = await setup();
    git(["remote", "set-url", "origin", join(scratch, "missing.git")], fresh.project);
    await expect(fresh.call({ pr: 7 })).rejects.toThrow("cannot fetch the head");
  });

  test("deleting the session removes and prunes its PR snapshot worktrees", async () => {
    const { call, project, session, config } = await setup();
    const { path } = await call({ pr: 7 });
    deleteSession(session.id, config);
    expect(existsSync(path)).toBe(false);
    expect(git(["worktree", "list"], project)).not.toContain("@pr-7");
  });
});
