import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readmePublishedDecision } from "../src/supervisor/readme-link-hook";

const root = mkdtempSync(join(tmpdir(), "readme-hook-"));
const artifacts = join(root, "artifacts");
mkdirSync(artifacts);
const url = "https://claude.ai/artifact/abc";
const payload = { cwd: root, tool_name: "Artifact", tool_input: { action: "publish", file_path: "artifacts/page.html" }, tool_response: { url } };

function decide(input: unknown, existing: string | null = null) {
  const links: string[] = [];
  const result = readmePublishedDecision(typeof input === "string" ? input : JSON.stringify(input), "ses_test", artifacts, {
    getSession: () => ({ readme_url: existing }),
    linkSessionReadme: (id, value) => { links.push(`${id} ${value}`); },
  });
  return { result, links };
}

describe("published README hook", () => {
  test("links a published page when no README exists", () => {
    expect(decide(payload)).toEqual({ result: { additionalContext: `Linked ${url} as this session's README.` }, links: [`ses_test ${url}`] });
  });
  test("ignores an already linked page", () => { expect(decide(payload, url)).toEqual({ result: {}, links: [] }); });
  test("preserves another README and advises how to replace it", () => {
    const { result, links } = decide(payload, "https://example.com/old");
    expect(links).toEqual([]);
    expect(result.additionalContext).toContain("https://example.com/old");
    expect(result.additionalContext).toContain(`link_readme with ${url}`);
    expect(result.additionalContext).toContain("ask the human");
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
    expect(readmePublishedDecision(JSON.stringify(payload), "ses_test", artifacts, { getSession: () => { throw new Error(); }, linkSessionReadme: () => {} })).toEqual({});
  });
});
