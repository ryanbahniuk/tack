import { stripVTControlCharacters } from "node:util";

export function sessionRow(frame: string, id: string): string {
  return stripVTControlCharacters(frame).split("\n").findLast((l) => /[●○] /.test(l) && l.includes(id)) ?? "";
}

export function footerLines(frame: string): string[] {
  const lines = stripVTControlCharacters(frame).trimEnd().split("\n");
  const start = lines.findLastIndex((l) => l.startsWith("s layout"));
  return start < 0 ? [] : lines.slice(start);
}
