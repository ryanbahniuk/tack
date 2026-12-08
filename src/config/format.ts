import { readFile, writeFile } from "node:fs/promises";
import * as prettier from "prettier/standalone";
import * as typescript from "prettier/plugins/typescript";
import * as estree from "prettier/plugins/estree";
import { CONFIG_PATH } from "../paths";

export async function formatConfigSource(src: string): Promise<{ output: string; error?: string }> {
  try {
    const output = await prettier.format(src, {
      parser: "typescript",
      plugins: [typescript, estree],
      printWidth: 120,
      singleQuote: false,
      semi: true,
      trailingComma: "all",
      tabWidth: 2,
      useTabs: false,
    });
    return { output };
  } catch (err) {
    return { output: src, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function formatConfigFile(path = CONFIG_PATH): Promise<{ formatted: boolean; error?: string }> {
  try {
    const input = await readFile(path, "utf8");
    const { output, error } = await formatConfigSource(input);
    if (error) return { formatted: false, error };
    if (output === input) return { formatted: false };
    await writeFile(path, output, "utf8");
    return { formatted: true };
  } catch (err) {
    return { formatted: false, error: err instanceof Error ? err.message : String(err) };
  }
}
