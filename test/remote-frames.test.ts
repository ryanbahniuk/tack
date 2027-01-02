import { expect, test } from "bun:test";
import { decodeInputFrame, decodeOutputFrame, encodeFrame } from "../src/remote/frames";

test("agent exec frames round trip as newline-delimited JSON", () => {
  const hello = { type: "hello", protocolVersion: 4, tackVersion: "1.0" } as const;
  expect(decodeInputFrame(encodeFrame(hello))).toEqual(hello);
  const finished = { type: "finished", seq: 1, ok: true, headSha: "123" } as const;
  expect(decodeOutputFrame(encodeFrame(finished))).toEqual(finished);
});

test("agent exec frames reject malformed input and path traversal identifiers", () => {
  expect(() => decodeInputFrame("not json")).toThrow();
  expect(() => decodeInputFrame(JSON.stringify({ type: "prepare", sessionId: "../escape", agentId: "a", worktree: { kind: "fresh" } }))).toThrow();
  expect(() => decodeOutputFrame('{"type":"error","stage":"wrong","message":"x"}')).toThrow();
});

test("the removed streamed-run frames are rejected", () => {
  for (const type of ["run", "rpc", "rpc_result"]) {
    expect(() => decodeInputFrame(JSON.stringify({ type }))).toThrow();
    expect(() => decodeOutputFrame(JSON.stringify({ type }))).toThrow();
  }
});

test("frame decoder handles fragmented UTF-8 and rejects truncated frames", async () => {
  const { FrameDecoder } = await import("../src/remote/frames");
  const frame = { type: "phase", seq: 1, label: "working ↩" } as const;
  const bytes = new TextEncoder().encode(encodeFrame(frame));
  const decoder = new FrameDecoder(decodeOutputFrame);
  expect(decoder.push(bytes.slice(0, bytes.length - 3))).toEqual([]);
  expect(decoder.push(bytes.slice(bytes.length - 3))).toEqual([frame]);
  decoder.finish();
  const truncated = new FrameDecoder(decodeOutputFrame);
  truncated.push(bytes.slice(0, -1));
  expect(() => truncated.finish()).toThrow("incomplete");
});
