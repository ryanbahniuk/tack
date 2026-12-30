import { expect, test } from "bun:test";
import { bootWorkerUrl } from "../src/boot/worker-url";

test("compiled builds use the embedded worker entrypoint", () => {
  expect(bootWorkerUrl("file:///$bunfs/root/tack")).toBe("/$bunfs/root/src/boot/worker.js");
});

test("source builds resolve the worker relative to the helper", () => {
  expect(bootWorkerUrl("file:///checkout/src/boot/worker-url.ts").toString()).toBe("file:///checkout/src/boot/worker.ts");
  expect(bootWorkerUrl().toString()).toBe(new URL("../src/boot/worker.ts", import.meta.url).toString());
});
