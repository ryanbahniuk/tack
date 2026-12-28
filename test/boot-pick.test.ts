import { expect, test } from "bun:test";
import { bootPickGroups } from "../src/boot/pick";
import type { TackConfig } from "../src/config/schema";
import type { AgentRow } from "../src/db";
import { roleFields, type TestRole } from "./agent-roles";

test("boot picker includes ambiguous dependencies, deduplicates paths and skips running projects", () => {
  const config = { projects: [{ name: "web", boot: { dependsOn: ["api", "db"] } }, { name: "api", boot: {} }, { name: "db", boot: {} }] } as TackConfig;
  const agent = (id: string, project_name: string, worktree_path: string, role: TestRole = null) => ({ id, project_name, worktree_path, ...roleFields(role) }) as AgentRow;
  const agents = [agent("a", "api", "/a"), agent("duplicate", "api", "/a"), agent("b", "api", "/b"), agent("shot", "db", "/shot", "screenshot"), agent("fix", "db", "/fix", "pr_fix"), agent("db", "db", "/db")];
  expect(bootPickGroups(config, ["web"], agents, [], () => true)).toMatchObject([{ project: "api", agents: [{ worktree_path: "/a" }, { id: "b" }] }]);
  expect(bootPickGroups(config, ["web"], agents, ["api"], () => true)).toEqual([]);
  expect(bootPickGroups(config, ["web"], [], [], () => true)).toEqual([]);
});
