import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import pc from "picocolors";
import { CONFIG_PATH } from "../paths";
import { STARTER_CONFIG } from "./starter";

/** Exits with the one "run tack init" message shared by every command that needs an
 * existing config, so the wording stays in a single place. */
export function ensureConfigExists(): void {
  if (!existsSync(CONFIG_PATH)) {
    console.error(pc.red(`No config at ${CONFIG_PATH}. Run \`tack init\` first.`));
    process.exit(1);
  }
}


/** Writes the starter config when none exists; returns whether it did. */
export function ensureStarterConfig(path: string = CONFIG_PATH): boolean {
  if (existsSync(path)) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, STARTER_CONFIG, "utf8");
  return true;
}
