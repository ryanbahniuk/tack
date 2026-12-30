export const targets = ["bun-darwin-arm64", "bun-darwin-x64", "bun-linux-x64", "bun-linux-arm64"] as const;
export type CompileTarget = typeof targets[number];

export function compileTargets(args: string[]): { target?: CompileTarget; outfile: string }[] {
  if (args.length === 0) return [{ outfile: "dist/tack" }];
  const selected: CompileTarget[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--all") {
      selected.push(...targets);
    } else if (args[i] === "--target") {
      const target = args[++i];
      if (!targets.includes(target as CompileTarget)) throw new Error(`Unknown target: ${target ?? "(missing)"}`);
      selected.push(target as CompileTarget);
    } else {
      throw new Error(`Unknown argument: ${args[i]}`);
    }
  }
  return [...new Set(selected)].map(target => ({ target, outfile: `dist/tack-${target.slice(4)}` }));
}
