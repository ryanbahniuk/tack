import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession } from "../src/db";
import { listProjections } from "../src/projection";
import { projectionPublishedDecision } from "../src/supervisor/projection-hook";

const root = mkdtempSync(join(tmpdir(), "projection-hook-"));
const artifacts = join(root, "artifacts");
mkdirSync(artifacts);
const url = "https://claude.ai/artifact/abc";
const payload = { cwd: root, tool_name: "Artifact", tool_input: { action: "publish", file_path: "artifacts/page.html" }, tool_response: { url } };

function decide(input: unknown, existing: string[] = []) {
  const links: string[] = [];
  const result = projectionPublishedDecision(typeof input === "string" ? input : JSON.stringify(input), "ses_test", artifacts, (id, value) => {
    if (existing.includes(value)) return false;
    links.push(`${id} ${value}`);
    return true;
  });
  return { result, links };
}

describe("published projection hook", () => {
  test("records a published page", () => {
    expect(decide(payload)).toEqual({ result: { additionalContext: `Recorded ${url} as a projection of this session.` }, links: [`ses_test ${url}`] });
  });
  test("adds one claude-artifact projection per distinct URL", () => {
    const session = createSession({});
    const publish = (value: string) => projectionPublishedDecision(JSON.stringify({ ...payload, tool_response: { url: value } }), session.id, artifacts);
    publish(url); publish(url); publish(`${url}2`);
    expect(listProjections(session.id).map(p => [p.url, p.connection, p.kind, p.source_ref])).toEqual([[url, "claude-artifact", "claude-artifact", null], [`${url}2`, "claude-artifact", "claude-artifact", null]]);
    expect(publish(url)).toEqual({});
  });
  test("ignores asset uploads and non-publish actions", () => {
    for (const extra of [{ asset: true }, { action: "read" }, { action: "list" }])
      expect(decide({ ...payload, tool_input: { ...payload.tool_input, ...extra } }).result).toEqual({});
  });
  test("ignores paths outside the artifacts directory", () => {
    expect(decide({ ...payload, tool_input: { ...payload.tool_input, file_path: "outside.html" } }).result).toEqual({});
  });
  test("resolves symlinked roots and rejects symlink escapes", () => {
    symlinkSync(artifacts, join(root, "alias"));
    symlinkSync(root, join(artifacts, "escape"));
    expect(decide({ ...payload, tool_input: { file_path: "alias/page.html" } }).links).toHaveLength(1);
    expect(decide({ ...payload, tool_input: { file_path: "artifacts/escape/page.html" } }).links).toHaveLength(0);
  });
  test("requires a URL and accepts the input URL fallback", () => {
    expect(decide({ ...payload, tool_response: {} }).result).toEqual({});
    expect(decide({ ...payload, tool_response: {}, tool_input: { ...payload.tool_input, url } }).links).toHaveLength(1);
  });
  test("ignores malformed JSON and other tools", () => {
    expect(decide("{").result).toEqual({});
    expect(decide({ ...payload, tool_name: "Write" }).result).toEqual({});
  });
  test("swallows dependency errors", () => {
    expect(projectionPublishedDecision(JSON.stringify(payload), "ses_test", artifacts, () => { throw new Error(); })).toEqual({});
  });
});
