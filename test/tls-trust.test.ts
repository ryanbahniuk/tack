import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blockedTlsTrust, denyMatches } from "../src/config/tls-trust";

test("deny matching handles absolute and relative globs and directory rules", () => {
  expect(denyMatches("/**/*.pem", "/a/ca.pem")).toBe(true);
  expect(denyMatches("*.pem", "/a/ca.pem")).toBe(true);
  expect(denyMatches("certs", "/a/certs/ca.pem")).toBe(true);
  expect(denyMatches("/a/certs", "/a/certs/ca.pem")).toBe(true);
  expect(denyMatches("/a/certs", "/a/certs-other/ca.pem")).toBe(false);
  expect(denyMatches("/**/*.key", "/a/ca.pem")).toBe(false);
});

test("TLS detection checks every file variable and direct regular directory files", () => {
  const dir = mkdtempSync(join(tmpdir(), "tls-trust-"));
  try {
    writeFileSync(join(dir, "ca.pem"), "");
    const vars = ["SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "NODE_EXTRA_CA_CERTS", "GIT_SSL_CAINFO", "BUNDLE_SSL_CA_CERT", "AWS_CA_BUNDLE", "PIP_CERT", "CARGO_HTTP_CAINFO"];
    const env = Object.fromEntries(vars.map((v) => [v, "/a/ca.pem"]));
    env.SSL_CERT_DIR = dir;
    const blocks = blockedTlsTrust([{ pattern: "**/*.pem", source: "policy" }], env);
    expect(blocks.map((b) => b.envVar)).toEqual([...vars, "SSL_CERT_DIR"]);
    expect(blockedTlsTrust([{ pattern: dir, source: "policy" }], { SSL_CERT_DIR: dir })).toHaveLength(1);
    expect(blockedTlsTrust([{ pattern: "**/*.key", source: "policy" }], env)).toEqual([]);
    expect(blockedTlsTrust([{ pattern: "**/*.pem", source: "policy" }], { SSL_CERT_FILE: "" })).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
