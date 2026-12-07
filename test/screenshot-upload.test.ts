import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TackConfig } from "../src/config/schema";
import { createAgent, createSession, deleteSession, listSessionPrs, setAgentRefs, setAgentWorktree } from "../src/db";
import { prepareScreenshotArtifact, readArtifact } from "../src/artifacts/store";
import { runGit, screenshotsSection, uploadScreenshots, type GitRunner } from "../src/screenshot/upload";
import { createSupervisorServer } from "../src/mcp/supervisor-server";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "tack-shots-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
function git(args: string[], cwd: string): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}
let n = 0;
function clone(origin: string, name: string): string {
  const repo = join(scratch, `${name}-${++n}`);
  git(["clone", "--quiet", origin, repo], scratch);
  for (const [k, v] of [["user.name", "Tack Test"], ["user.email", "tack@example.invalid"], ["commit.gpgsign", "false"]]) git(["config", k!, v!], repo);
  return repo;
}
function repoFixture() {
  const origin = join(scratch, `origin-${++n}.git`);
  git(["init", "--quiet", "--bare", "--initial-branch=main", origin], scratch);
  const repo = clone(origin, "project");
  writeFileSync(join(repo, "app.txt"), "initial\n");
  git(["add", "."], repo);
  git(["commit", "--quiet", "-m", "initial"], repo);
  git(["push", "--quiet", "origin", "main"], repo);
  return { origin, repo };
}
function png(name: string, bytes: string): string {
  const dir = join(scratch, "pngs");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}-${++n}.png`);
  writeFileSync(file, bytes);
  return file;
}
const repo = async () => ({ owner: "acme", name: "web" });

describe("uploadScreenshots", () => {
  test("first upload makes a parentless commit; the next one builds on it, keeping earlier images", async () => {
    const { origin, repo: path } = repoFixture();
    const first = await uploadScreenshots({ repoPath: path, sessionId: "ses_1", agentId: "agt_a", files: [{ name: "home", file: png("home", "one") }] }, { repo });
    expect(git(["rev-list", "--parents", "-n", "1", first.commit], origin)).toBe(first.commit);
    expect(git(["rev-parse", "refs/heads/tack-screenshots"], origin)).toBe(first.commit);
    expect(first.screenshots).toEqual([{
      name: "home", path: "ses_1/agt_a/home.png",
      url: `https://github.com/acme/web/blob/${first.commit}/ses_1/agt_a/home.png?raw=true`,
    }]);

    const second = await uploadScreenshots({ repoPath: path, sessionId: "ses_2", agentId: "agt_b", files: [{ name: "list", file: png("list", "two") }] }, { repo });
    expect(git(["rev-list", "--parents", "-n", "1", second.commit], origin)).toBe(`${second.commit} ${first.commit}`);
    expect(git(["ls-tree", "-r", "--name-only", second.commit], origin).split("\n")).toEqual(["ses_1/agt_a/home.png", "ses_2/agt_b/list.png"]);
    expect(git(["show", `${second.commit}:ses_2/agt_b/list.png`], origin)).toBe("two");
    expect(git(["log", "-1", "--format=%s", second.commit], origin)).toBe("tack: screenshots for ses_2/agt_b");
  });

  test("never touches the human's checkout, index or HEAD", async () => {
    const { repo: path } = repoFixture();
    writeFileSync(join(path, "app.txt"), "unstaged edit\n");
    writeFileSync(join(path, "staged.txt"), "staged\n");
    git(["add", "staged.txt"], path);
    const before = { head: git(["rev-parse", "HEAD"], path), branch: git(["symbolic-ref", "HEAD"], path), status: git(["status", "--porcelain"], path), index: git(["ls-files", "-s"], path) };
    await uploadScreenshots({ repoPath: path, sessionId: "ses_1", agentId: "agt_a", files: [{ name: "home", file: png("home", "x") }] }, { repo });
    expect({ head: git(["rev-parse", "HEAD"], path), branch: git(["symbolic-ref", "HEAD"], path), status: git(["status", "--porcelain"], path), index: git(["ls-files", "-s"], path) }).toEqual(before);
  });

  test("a push rejected by a concurrent upload is rebuilt on top of it once, never forced", async () => {
    const { origin, repo: path } = repoFixture();
    const other = clone(origin, "other");
    let raced = false;
    const racing: GitRunner = async (args, opts) => {
      if (args[0] === "push" && !raced) {
        raced = true;
        await uploadScreenshots({ repoPath: other, sessionId: "ses_x", agentId: "agt_x", files: [{ name: "other", file: png("other", "o") }] }, { repo });
      }
      expect(args).not.toContain("--force");
      expect(args.some((a) => a.startsWith("+") && args[0] === "push")).toBe(false);
      return runGit(args, opts);
    };
    const theirs = () => git(["rev-parse", "refs/heads/tack-screenshots"], origin);
    const mine = await uploadScreenshots({ repoPath: path, sessionId: "ses_1", agentId: "agt_a", files: [{ name: "home", file: png("home", "m") }] }, { repo, git: racing });
    expect(theirs()).toBe(mine.commit);
    expect(git(["ls-tree", "-r", "--name-only", mine.commit], origin).split("\n")).toEqual(["ses_1/agt_a/home.png", "ses_x/agt_x/other.png"]);
  });

  test("a repo without origin fails", async () => {
    const path = join(scratch, `bare-${++n}`);
    git(["init", "--quiet", path], scratch);
    await expect(uploadScreenshots({ repoPath: path, sessionId: "s", agentId: "a", files: [{ name: "x", file: png("x", "x") }] }, { repo })).rejects.toThrow("git fetch failed");
  });

  test("section lists one image bare, several each under a bold name", () => {
    expect(screenshotsSection([{ name: "home", url: "u1" }])).toBe("\n\n## Screenshots\n\n![home](u1)");
    expect(screenshotsSection([{ name: "a", url: "u1" }, { name: "b", url: "u2" }])).toBe("\n\n## Screenshots\n\n**a**\n\n![a](u1)\n\n**b**\n\n![b](u2)");
    expect(screenshotsSection([])).toBe("");
  });
});

describe("open_pr screenshots", () => {
  const sessions: string[] = [];
  const spies: Array<{ mockRestore(): void }> = [];
  afterEach(() => {
    for (const s of spies.splice(0).reverse()) s.mockRestore();
    for (const id of sessions.splice(0)) deleteSession(id);
  });

  async function openPr(projectPath: string, input: Record<string, unknown>, capture: (sessionId: string, agentId: string) => void = () => {}) {
    const prs = await import("../src/projects/prs");
    const worktree = await import("../src/worktree/worktree");
    const watch = await import("../src/prwatch/watch");
    const session = createSession({});
    sessions.push(session.id);
    const agent = createAgent({ sessionId: session.id, projectName: "web" });
    setAgentWorktree(agent.id, "/unused/worktree", "work");
    setAgentRefs(agent.id, { diffRef: "/diff" });
    capture(session.id, agent.id);
    const config = { draftPrs: true, personas: [], projects: [{ name: "web", path: projectPath, frontend: true }], prWatch: { enabled: false } } as unknown as TackConfig;
    const open = spyOn(prs, "openSessionPr").mockResolvedValue({ url: `https://github.com/acme/web/pull/${session.id}`, number: 3, headBranch: "pr" });
    spies.push(open,
      spyOn(worktree, "ensureSignedCommits").mockResolvedValue({ status: "skipped" }),
      spyOn(worktree, "commitWorktreeAsync").mockResolvedValue(false),
      spyOn(worktree, "syncBranchWithBase").mockResolvedValue({ status: "up_to_date", base: "main", fetched: true }),
      spyOn(watch, "spawnPrWatcher").mockReturnValue(null));
    const register = spyOn(McpServer.prototype, "registerTool");
    spies.push(register);
    createSupervisorServer(session.id, config, "/nonexistent/config.ts", { upload: { repo } });
    const handler = register.mock.calls.find(([name]) => name === "open_pr")![2] as unknown as (input: unknown) => Promise<{ content: Array<{ text: string }> }>;
    const call = async () => JSON.parse((await handler({ agentId: agent.id, title: "Feature", body: "Details", ...input })).content[0]!.text);
    return { call, open, sessionId: session.id, agentId: agent.id };
  }
  const shot = (sessionId: string, agentId: string, name: string) => writeFileSync(prepareScreenshotArtifact(sessionId, agentId, name), "png");

  test("appends a Screenshots section with blob urls and stores the final body", async () => {
    const { repo: path } = repoFixture();
    const { call, open, sessionId } = await openPr(path, { screenshots: ["home"] }, (s, a) => shot(s, a, "home"));
    const result = await call();
    expect(result.screenshotError).toBeUndefined();
    const body = open.mock.calls[0]![0].body;
    expect(body).toMatch(/^Details\n\n## Screenshots\n\n!\[home\]\(https:\/\/github\.com\/acme\/web\/blob\/[0-9a-f]{40}\/ses_\w+\/agt_\w+\/home\.png\?raw=true\)$/);
    expect(readArtifact(listSessionPrs(sessionId)[0]!.body_ref)).toBe(body);
  });

  test("an unknown screenshot name fails before anything is pushed", async () => {
    const { repo: path } = repoFixture();
    const { call, open } = await openPr(path, { screenshots: ["missing"] });
    await expect(call()).rejects.toThrow('Unknown screenshot "missing"');
    expect(open).not.toHaveBeenCalled();
  });

  test("a failed upload still opens the PR, without the section, and reports screenshotError", async () => {
    const path = join(scratch, `no-origin-${++n}`);
    git(["init", "--quiet", path], scratch);
    const { call, open } = await openPr(path, { screenshots: ["home"] }, (s, a) => shot(s, a, "home"));
    const result = await call();
    expect(result).toMatchObject({ ok: true, number: 3, screenshotError: expect.stringContaining("git fetch failed") });
    expect(open.mock.calls[0]![0].body).toBe("Details");
  });
});
