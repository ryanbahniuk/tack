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
    expect(decidePlacement(config, { ...agent, persona: "monitor" }, {}, project).want).toBe("local");
    expect(decidePlacement(config, agent, { placement: "local" }, project)).toEqual({ want: "local", reason: "persona pinned local" });
    expect(decidePlacement(config, agent, {}, { ...project, placement: "local" })).toEqual({ want: "local", reason: "project pinned local" });
    expect(decidePlacement(config, agent, {}, {})).toEqual({ want: "local", reason: "project has no repo" });
    expect(decidePlacement({}, agent, {}, project)).toEqual({ want: "local", reason: "no hosts configured" });
  });
});

describe("monitor placement", () => {
  const monitor = { persona: "monitor", workspace_type: null } as const;
  const dutyHost = { ...host, duties: { monitor: true } };
  test("stays local unless hosts[0].duties.monitor is set", () => {
    expect(decidePlacement(config, monitor, {}, {})).toEqual({ want: "local", reason: "agent runs locally" });
    expect(decidePlacement({ hosts: [{ ...host, duties: { github: true } }] }, monitor, {}, {}).want).toBe("local");
    expect(decidePlacement({ hosts: [{ ...host, duties: { monitor: false } }] }, monitor, {}, {}).want).toBe("local");
    expect(decidePlacement({ hosts: [host, dutyHost] }, monitor, {}, {}).want).toBe("local");
  });
  test("runs on hosts[0] when duties.monitor is set, needing no project repo", () => {
    expect(decidePlacement({ hosts: [dutyHost] }, monitor, {}, {})).toEqual({ want: "remote", host: dutyHost });
  });
  test("a persona pinned local and workspace rows stay local even with duties.monitor", () => {
    expect(decidePlacement({ hosts: [dutyHost] }, monitor, { placement: "local" }, {}).want).toBe("local");
    expect(decidePlacement({ hosts: [dutyHost] }, { ...monitor, workspace_type: "manual" }, {}, {}).want).toBe("local");
  });
});
