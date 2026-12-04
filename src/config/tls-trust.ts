import { readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { ClaudeReadDeny } from "./claude-policy";

export interface TlsTrustBlock {
  envVar: string;
  path: string;
  pattern: string;
  source: string;
}

const FILE_VARS = ["SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "NODE_EXTRA_CA_CERTS", "GIT_SSL_CAINFO", "BUNDLE_SSL_CA_CERT", "AWS_CA_BUNDLE", "PIP_CERT", "CARGO_HTTP_CAINFO"];

export function denyMatches(pattern: string, path: string): boolean {
  try {
    const glob = /[*?[\]{}]/.test(pattern);
    if (!glob) {
      const clean = pattern.replace(/\/+$/, "") || "/";
      if (isAbsolute(clean)) return path === clean || path.startsWith(clean === "/" ? "/" : `${clean}/`);
      return path.split("/").some((_, i, parts) => parts.slice(i).join("/") === clean || parts.slice(i).join("/").startsWith(`${clean}/`));
    }
    return new Bun.Glob(isAbsolute(pattern) ? pattern : `**/${pattern}`).match(path);
  } catch {
    return false;
  }
}

export function blockedTlsTrust(denies: ClaudeReadDeny[], env: NodeJS.ProcessEnv = process.env): TlsTrustBlock[] {
  const out: TlsTrustBlock[] = [];
  for (const envVar of [...FILE_VARS, "SSL_CERT_DIR"]) {
    const path = env[envVar];
    if (!path) continue;
    const paths = [path];
    if (envVar === "SSL_CERT_DIR") {
      try {
        paths.push(...readdirSync(path, { withFileTypes: true }).filter((e) => e.isFile()).slice(0, 50).map((e) => join(path, e.name)));
      } catch {}
    }
    for (const deny of denies) {
      const matched = paths.find((p) => denyMatches(deny.pattern, p));
      if (matched) out.push({ envVar, path: matched, ...deny });
    }
  }
  return out;
}
