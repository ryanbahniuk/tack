export const QUIET_WARNINGS_ENV = "TACK_QUIET_WARNINGS";

export function quietWarnings(): void {
  process.env[QUIET_WARNINGS_ENV] = "1";
}

export function withoutQuietWarnings(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const copy = { ...env };
  delete copy[QUIET_WARNINGS_ENV];
  return copy;
}

export function warnUnlessQuiet(message: string): void {
  if (process.env[QUIET_WARNINGS_ENV] !== "1") console.warn(message);
}
