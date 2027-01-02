import { describe, expect, test } from "bun:test";
import { decidePlacement } from "../src/agent/placement";

const host = { name: "devbox", ssh: "devbox" };
const config = { hosts: [host] };
const agent = { persona: "builder", workspace_type: null } as const;
const project = { repo: "owner/repo" };

describe("agent placement", () => {
  test("uses the configured host for eligible agents", () => {
    expect(decidePlacement(config, agent, {}, project)).toEqual({ want: "remote", host });
  });
  test("remote-only personas select the host when eligible", () => {
    expect(decidePlacement(config, agent, { placement: "remote" }, project)).toEqual({ want: "remote", host });
  });
  test("keeps local-only work on the laptop", () => {
    expect(decidePlacement(config, { ...agent, workspace_type: "manual" }, {}, project).want).toBe("local");
    expect(decidePlacement(config, { ...agent, persona: "monitor" }, {}, project)).toEqual({ want: "remote", host: host });
    expect(decidePlacement(config, { ...agent, persona: "monitor" }, { placement: "local" }, project)).toEqual({ want: "local", reason: "persona pinned local" });
    expect(decidePlacement(config, agent, { placement: "local" }, project)).toEqual({ want: "local", reason: "persona pinned local" });
    expect(decidePlacement(config, agent, {}, { ...project, placement: "local" })).toEqual({ want: "local", reason: "project pinned local" });
    expect(decidePlacement(config, agent, {}, {})).toEqual({ want: "local", reason: "project has no repo" });
    expect(decidePlacement({}, agent, {}, project)).toEqual({ want: "local", reason: "no hosts configured" });
  });
});
