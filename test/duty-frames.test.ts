import { expect, test } from "bun:test";
import { decodeDutyInput, decodeDutyOutput, encodeFrame, FrameDecoder, type DutyInput, type DutyOutput } from "../src/remote/frames";

const inputs: DutyInput[] = [
  { type: "hello", protocolVersion: 4, tackVersion: "0.1.0" },
  { type: "ensure_project", id: "1", project: { name: "app", repo: "acme/app", description: "App" } },
  { type: "gh", id: "2", project: "app", args: ["api", "graphql", "-f", "query=; rm -rf /"], stdin: "{}" },
  { type: "push", id: "3", project: "app", ref: "refs/tack-push/s/1", expectSha: "a".repeat(40), remoteBranch: "pr", sign: true },
  { type: "close" },
];
const outputs: DutyOutput[] = [
  { type: "hello", protocolVersion: 4, tackVersion: "0.1.0", hostName: "box", gh: true },
  { type: "project", id: "1", repoPath: "/box/app" },
  { type: "gh_result", id: "2", code: 1, stdout: "", stderr: "no" },
  { type: "push_result", id: "3", ok: false, signingError: "locked", refusal: "sha_mismatch" },
  { type: "error", message: "bad" },
];

test("duty input frames round-trip through the codec", () => {
  for (const frame of inputs) expect(decodeDutyInput(encodeFrame(frame))).toEqual(frame);
});

test("duty output frames round-trip through the codec and the stream decoder", () => {
  const decoder = new FrameDecoder(decodeDutyOutput);
  expect(decoder.push(new TextEncoder().encode(outputs.map(encodeFrame).join("")))).toEqual(outputs);
});

test("a gh frame without an id is rejected", () => {
  expect(() => decodeDutyInput(JSON.stringify({ type: "gh", project: "app", args: [] }))).toThrow();
});
