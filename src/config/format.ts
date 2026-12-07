import { readFile, writeFile } from "node:fs/promises";
import * as prettier from "prettier/standalone";
import * as typescript from "prettier/plugins/typescript";
import * as estree from "prettier/plugins/estree";
import { CONFIG_PATH } from "../paths";

export async function formatConfigFile(path = CONFIG_PATH): Promise<{ formatted: boolean; error?: string }> {
  try {
    const input = await readFile(path, "utf8");
    const output = await prettier.format(input, {
      parser: "typescript",
      plugins: [typescript, estree],
      printWidth: 120,
      singleQuote: false,
      semi: true,
      trailingComma: "all",
      tabWidth: 2,
      useTabs: false,
    });
    if (output === input) return { formatted: false };
    await writeFile(path, output, "utf8");
    return { formatted: true };
  } catch (err) {
    return { formatted: false, error: err instanceof Error ? err.message : String(err) };
  }
}
