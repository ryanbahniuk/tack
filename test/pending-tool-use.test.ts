import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pendingToolUse } from "../src/cli/question";
import { parseAwaitingDetail } from "../src/session/inbox";

test("permission transcript finds the last unresolved tool and formats its input", () => {
  const dir = mkdtempSync(join(tmpdir(), "tack-tool-"));
  const path = join(dir, "transcript.jsonl");
  const entry = (type: string, content: unknown[]) => JSON.stringify({ type, message: { content } });
  const tool = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
  try {
    const bash = entry("assistant", [tool("1", "Bash", { command: "git push", description: "publish" })]);
    const file = entry("assistant", [tool("2", "Edit", { file_path: "/tmp/file" })]);
    const resolved = entry("user", [{ type: "tool_result", tool_use_id: "2" }]);
    writeFileSync(path, [bash, "garbage", file, resolved].join("\n"));
    expect(pendingToolUse(path)).toEqual({ tool: "Bash", input: "git push — publish" });
    expect(parseAwaitingDetail(JSON.stringify({ message: "Allow?", transcript_path: path }), "permission")).toEqual({ kind: "permission", message: "Allow?", tool: "Bash", input: "git push — publish" });
    writeFileSync(path, file);
    expect(pendingToolUse(path)).toEqual({ tool: "Edit", input: "/tmp/file" });
    writeFileSync(path, entry("assistant", [tool("3", "mcp__foo", { key: "value" })]));
    expect(pendingToolUse(path)).toEqual({ tool: "mcp__foo", input: '{"key":"value"}' });
    writeFileSync(path, "garbage");
    expect(pendingToolUse(path)).toBeNull();
    expect(pendingToolUse(join(dir, "missing"))).toBeNull();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
