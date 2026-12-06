/** Every value of a repeatable `--name <v>` / `--name=<v>` flag, in order; citty keeps only the last. */
export function repeatedStringArg(rawArgs: readonly string[], name: string): string[] {
  const values: string[] = [];
  const flag = `--${name}`;
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]!;
    if (arg === "--") break;
    if (arg === flag) {
      const next = rawArgs[i + 1];
      if (next !== undefined) { values.push(next); i++; }
    } else if (arg.startsWith(`${flag}=`)) {
      values.push(arg.slice(flag.length + 1));
    }
  }
  return values;
}
