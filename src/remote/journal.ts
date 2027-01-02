import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { TACK_HOME } from "../paths";

const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function runJournalDir(sessionId: string, agentId: string, home = TACK_HOME): string {
  if (!identifier.test(sessionId) || !identifier.test(agentId)) throw new Error("Invalid run identifier");
  return join(home, "runs", sessionId, agentId);
}

export interface JournalFrame {
  seq: number;
  type: string;
  [key: string]: unknown;
}

export function readJournal(dir: string, afterSeq = 0): JournalFrame[] {
  if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new Error("Invalid journal cursor");
  let contents: string;
  try { contents = readFileSync(join(dir, "frames.ndjson"), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const lines = contents.split("\n");
  // A reader can observe an append before its terminating newline arrives.
  lines.pop();
  let previous = 0;
  const frames: JournalFrame[] = [];
  for (const line of lines) {
    const frame: unknown = JSON.parse(line);
    if (!frame || typeof frame !== "object" || !("seq" in frame) || !("type" in frame) ||
        typeof frame.seq !== "number" || !Number.isSafeInteger(frame.seq) || frame.seq !== previous + 1 || typeof frame.type !== "string")
      throw new Error("Invalid journal frame sequence");
    previous = frame.seq;
    if (frame.seq > afterSeq) frames.push(frame as JournalFrame);
  }
  return frames;
}

// The run process is the sole writer of its journal.
export class RunJournal {
  private seq: number;
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      const contents = readFileSync(join(dir, "frames.ndjson"), "utf8");
      if (contents && !contents.endsWith("\n")) throw new Error("Incomplete journal frame");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const frames = readJournal(dir);
    this.seq = frames.at(-1)?.seq ?? 0;
  }
  append(frame: { type: string; [key: string]: unknown }): JournalFrame {
    const next = { ...frame, seq: this.seq + 1 };
    appendFileSync(join(this.dir, "frames.ndjson"), `${JSON.stringify(next)}\n`, { mode: 0o600 });
    this.seq = next.seq;
    return next;
  }
  writeSpec(spec: unknown): string {
    const path = join(this.dir, "spec.json");
    writeFileSync(path, JSON.stringify(spec), { mode: 0o600, flag: "wx" });
    return path;
  }
  writeStatus(status: unknown): void {
    const target = join(this.dir, "run.json");
    const temporary = `${target}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(status), { mode: 0o600 });
    renameSync(temporary, target);
  }
}
