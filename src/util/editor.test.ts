import { describe, expect, test } from "bun:test";
import { configEditorInvocation } from "./editor";

const vimArgs = ["-c", "setlocal filetype=typescript", "-c", "syntax enable", "-c", "setlocal shiftwidth=2 tabstop=2 softtabstop=2 expandtab autoindent"];

describe("config editor invocation", () => {
  for (const editor of ["vim", "nvim", "vi", "/usr/local/bin/nvim"]) {
    test(`${editor} receives TypeScript setup before the path`, () => {
      expect(configEditorInvocation("config.ts", { VISUAL: editor })).toEqual({ command: editor, args: [...vimArgs, "config.ts"] });
    });
  }
  test("other editors receive only their flags and the path", () => {
    expect(configEditorInvocation("config.ts", { VISUAL: "code --wait" })).toEqual({ command: "code", args: ["--wait", "config.ts"] });
  });
  test("VISUAL flags precede the TypeScript setup", () => {
    expect(configEditorInvocation("config.ts", { VISUAL: "vim -u NONE", EDITOR: "vi" })).toEqual({ command: "vim", args: ["-u", "NONE", ...vimArgs, "config.ts"] });
  });
});
