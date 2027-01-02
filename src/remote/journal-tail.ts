import { closeSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import type { JournalFrame } from "./journal";

/** Reads a run journal incrementally by byte offset, so tailing a long run does not reparse it. Only complete lines are returned. */
export class JournalTail {
  private offset = 0;
  private pending = "";
  private seq = 0;
  constructor(private readonly dir: string, private readonly afterSeq = 0) {}

  read(): JournalFrame[] {
    const path = join(this.dir, "frames.ndjson");
    let size: number;
    try { size = statSync(path).size; } catch { return []; }
    if (size <= this.offset) return [];
    const fd = openSync(path, "r");
    let text: string;
    try {
      const buffer = Buffer.alloc(size - this.offset);
      readSync(fd, buffer, 0, buffer.length, this.offset);
      text = this.pending + buffer.toString("utf8");
      this.offset = size;
    } finally { closeSync(fd); }
    const lines = text.split("\n");
    this.pending = lines.pop() ?? "";
    const frames: JournalFrame[] = [];
    for (const line of lines) {
      const frame = JSON.parse(line) as JournalFrame;
      if (frame.seq !== this.seq + 1) throw new Error("Invalid journal frame sequence");
      this.seq = frame.seq;
      if (frame.seq > this.afterSeq) frames.push(frame);
    }
    return frames;
  }
}
