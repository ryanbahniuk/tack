import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { isParkedCommitMessage, parkPrimary, rewordParkedCommits } from "../src/worktree/worktree";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const MESSAGE = "Add the widget\n\nExplains why the widget exists.";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "tack-reword-"));
  dirs.push(dir);
  const repo = join(dir, "repo");
  const run = (args: string[], cwd = dir) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const git = (...args: string[]) => run(args, repo);
  run(["init", "-q", "--bare", join(dir, "origin.git")]);
  run(["init", "-q", "-b", "main", repo]);
  git("config", "user.name", "Test Author"); git("config", "user.email", "author@example.com");
  git("config", "commit.gpgsign", "false"); git("remote", "add", "origin", join(dir, "origin.git"));
  writeFileSync(join(repo, "base"), "base"); git("add", "."); git("commit", "-qm", "base");
  git("push", "-q", "origin", "main");
  git("checkout", "-q", "-b", "feature");
  const edit = (file: string, content = file) => { writeFileSync(join(repo, file), content); git("add", "."); };
  const park = (file: string, agentId = "agt_abc123") => { writeFileSync(join(repo, file), file); parkPrimary(repo, "feature", agentId); };
  const commit = (file: string, ...messageArgs: string[]) => { edit(file); git("commit", "-q", ...messageArgs.flatMap(m => ["-m", m])); };
  const messages = () => git("log", "--format=%B%x00", "origin/main..feature").split("\0").map(m => m.trim()).filter(Boolean);
  return { repo, git, edit, park, commit, messages };
}

test("parked commit messages are recognized by trailer or legacy WIP subject, and nothing else is", () => {
  expect(isParkedCommitMessage("Park uncommitted changes\n\nTack-Parked: agt_abc123\n")).toBe(true);
  expect(isParkedCommitMessage("WIP: uncommitted changes from agt_x\n")).toBe(true);
  expect(isParkedCommitMessage("WIP: uncommitted changes from someone\n")).toBe(false);
  expect(isParkedCommitMessage("Add the widget\n\nMentions Tack-Parked in prose.\n")).toBe(false);
});

test("a single parked commit takes the PR title and body as its message and keeps its tree", async () => {
  const { repo, git, park, messages } = fixture();
  park("one");
  const tree = git("rev-parse", "HEAD^{tree}");
  expect(await rewordParkedCommits(repo, "feature", MESSAGE)).toEqual({ status: "ok", reworded: 1, collapsed: 0 });
  expect(messages()).toEqual([MESSAGE]);
  expect(git("rev-parse", "feature^{tree}")).toBe(tree);
});

test("back-to-back parked commits from successive runs collapse into one commit with the final tree", async () => {
  const { repo, git, park, messages } = fixture();
  park("one"); park("two"); park("three");
  const tree = git("rev-parse", "HEAD^{tree}");
  expect(await rewordParkedCommits(repo, "feature", MESSAGE)).toEqual({ status: "ok", reworded: 1, collapsed: 2 });
  expect(messages()).toEqual([MESSAGE]);
  expect(git("rev-parse", "feature^{tree}")).toBe(tree);
  expect(git("rev-parse", "feature^")).toBe(git("rev-parse", "origin/main"));
});

test("an agent's own commit between parked commits keeps its message while each parked commit is reworded", async () => {
  const { repo, git, park, commit, messages } = fixture();
  park("one"); commit("mine", "Agent's own subject", "Agent's own body"); park("two");
  const trees = git("log", "--format=%T", "origin/main..feature");
  expect(await rewordParkedCommits(repo, "feature", MESSAGE)).toEqual({ status: "ok", reworded: 2, collapsed: 0 });
  expect(messages()).toEqual([MESSAGE, "Agent's own subject\n\nAgent's own body", MESSAGE]);
  expect(git("log", "--format=%T", "origin/main..feature")).toBe(trees);
});

test("parked commits already pushed to origin are never rewritten, only the unpushed ones after them", async () => {
  const { repo, git, park, messages } = fixture();
  park("one");
  git("push", "-q", "origin", "feature");
  const pushed = git("rev-parse", "feature");
  park("two");
  expect(await rewordParkedCommits(repo, "feature", MESSAGE)).toEqual({ status: "ok", reworded: 1, collapsed: 0 });
  expect(git("rev-parse", "feature^")).toBe(pushed);
  expect(git("log", "-1", "--format=%s", pushed)).toBe("Park uncommitted changes");
  expect(git("log", "-1", "--format=%B", "feature")).toBe(MESSAGE);
  expect(messages()).toHaveLength(2);
});

test("a legacy 'WIP: uncommitted changes from agt_x' commit is reworded like a trailer-marked one", async () => {
  const { repo, commit, messages } = fixture();
  commit("legacy", "WIP: uncommitted changes from agt_x");
  expect(await rewordParkedCommits(repo, "feature", MESSAGE)).toEqual({ status: "ok", reworded: 1, collapsed: 0 });
  expect(messages()).toEqual([MESSAGE]);
});

test("rewording preserves the parked commit's author name, email and date", async () => {
  const { repo, git, edit } = fixture();
  edit("authored");
  execFileSync("git", ["commit", "-q", "-m", "Park uncommitted changes", "-m", "Tack-Parked: agt_abc123"], {
    cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "Original Person", GIT_AUTHOR_EMAIL: "original@example.com", GIT_AUTHOR_DATE: "2020-02-03T04:05:06+07:00" },
  });
  const author = git("show", "-s", "--format=%an <%ae> %aI", "feature");
  expect(await rewordParkedCommits(repo, "feature", MESSAGE)).toMatchObject({ status: "ok", reworded: 1 });
  expect(git("show", "-s", "--format=%an <%ae> %aI", "feature")).toBe(author);
  expect(author).toBe("Original Person <original@example.com> 2020-02-03T04:05:06+07:00");
});

test("a branch with no parked commits is left exactly as it was", async () => {
  const { repo, git, commit } = fixture();
  commit("mine", "Agent's own subject");
  const tip = git("rev-parse", "feature");
  expect(await rewordParkedCommits(repo, "feature", MESSAGE)).toEqual({ status: "ok", reworded: 0, collapsed: 0 });
  expect(git("rev-parse", "feature")).toBe(tip);
});

test("the checked-out worktree stays on the branch with a clean status after rewording", async () => {
  const { repo, git, park } = fixture();
  park("one"); park("two");
  expect((await rewordParkedCommits(repo, "feature", MESSAGE)).status).toBe("ok");
  expect(git("symbolic-ref", "--short", "HEAD")).toBe("feature");
  expect(git("rev-parse", "HEAD")).toBe(git("rev-parse", "feature"));
  expect(git("status", "--porcelain")).toBe("");
});

test("a missing branch reports an error instead of throwing", async () => {
  const { repo } = fixture();
  const result = await rewordParkedCommits(repo, "nope", MESSAGE);
  expect(result.status).toBe("error");
});
