import pc from "picocolors";
import type { CostReport } from "../ops/cost";

const usd = (n: number) => `$${n.toFixed(4)}`;

/** `tack cost` lines: session work, then operational cost with a per-kind table. */
export function renderCostReport(report: CostReport, days?: number): string[] {
  const { sessionWork: work, operational: ops } = report;
  const scope = days === undefined ? "all time" : `last ${days} day${days === 1 ? "" : "s"}`;
  const lines = [
    pc.bold(`Cost · ${scope}`),
    `Session work  ${pc.green(usd(work.total))}  ${pc.dim(`supervisor ${usd(work.supervisor)} + agents ${usd(work.agents)} + connections ${usd(work.connectors)}`)}`,
    `Operational   ${pc.green(usd(ops.total))}  ${pc.dim("Tack's own LLM calls, never added to session cost")}`,
  ];
  if (ops.byKind.length === 0) return [...lines, pc.dim("No operational runs recorded.")];
  const rows = ops.byKind.map(k => [k.kind, String(k.runs), String(k.tokens), usd(k.cost)]);
  const headers = ["Kind", "Runs", "Tokens", "Cost"];
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map(r => r[i]!.length)));
  const format = (row: string[]) => row.map((cell, i) => i === 0 ? cell.padEnd(widths[0]!) : cell.padStart(widths[i]!)).join("  ");
  return [...lines, "", pc.dim(format(headers)), ...rows.map(format)];
}
