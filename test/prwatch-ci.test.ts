import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrWatchSchema } from "../src/config/schema";
import {
  buildConversationReplyBody, enrichCiLogs, fetchPrChecks, normalizeCiFailures, markPrReady, parseCircleCiUrl,
  type PrCheck,
} from "../src/projects/prs";
import { configureGithubExec } from "../src/projects/github-exec";
import { buildPrFixPrompt } from "../src/prwatch/prompt";

const link = "https://github.com/acme/app/actions/runs/12/job/34";
const failed: PrCheck = {
  name: "unit", workflow: "CI", state: "FAILURE", bucket: "fail", link,
  description: "Tests failed",
};

describe("normalizeCiFailures", () => {
  test("waits for every pending check, even when others failed", () => {
    for (const pending of [{ bucket: "pending" }, { state: "IN_PROGRESS" }, { state: "QUEUED" }, { state: "PENDING" }]) {
      expect(normalizeCiFailures([failed, pending], "abc", [])).toEqual([]);
    }
  });

  test("passes and skipped checks are fine", () => {
    expect(normalizeCiFailures([
      { bucket: "pass", state: "SUCCESS" }, { bucket: "skipping", state: "SKIPPED" },
      { state: "NEUTRAL" },
    ], "abc", [])).toEqual([]);
  });

  test("includes failed, cancelled, timed-out and startup failures with bot metadata", () => {
    const items = normalizeCiFailures([failed, { name: "cancelled", bucket: "cancel" },
      { name: "timeout", state: "TIMED_OUT" }, { name: "startup", state: "STARTUP_FAILURE" }], "abc", []);
    expect(items).toHaveLength(4);
    expect(items[0]).toMatchObject({ sourceId: "ci:abc:CI/unit", kind: "ci_check", author: "CI", isBot: true, url: link });
    expect(items[0]!.body).toBe(`unit\nWorkflow: CI\nState: FAILURE\nTests failed\n${link}`);
    expect(items[1]!.author).toBe("cancelled");
    expect(normalizeCiFailures([{ bucket: "fail" }], "abc", [])[0]!.author).toBe("ci");
  });

  test("dedupes within a pass and against handled ids; new heads get new ids", () => {
    const items = normalizeCiFailures([failed, failed], "abc", []);
    expect(items).toHaveLength(1);
    const seen = items.map(i => i.sourceId);
    expect(normalizeCiFailures([failed], "abc", seen)).toEqual([]);
    expect(normalizeCiFailures([failed], "def", seen)[0]!.sourceId).toBe("ci:def:CI/unit");
    expect(normalizeCiFailures([failed, { ...failed, workflow: "Nightly" }], "abc", [])).toHaveLength(2);
    expect(normalizeCiFailures([failed], null, [])).toEqual([]);
  });
});

describe("CI prompt and replies", () => {
  test("separates CI checks from reviews and requires decisions for both", () => {
    const ci = normalizeCiFailures([failed], "abc", []);
    const pr = { number: 7, title: "Widgets", url: "pr-url", head_branch: "widgets" };
    const prompt = buildPrFixPrompt({ pr, conflict: false, baseBranch: "main", items: ci });
    expect(prompt).toContain("Your job: fix 1 failing CI check.");
    expect(prompt).toContain("## Failing CI checks");
    expect(prompt).not.toContain("## Review feedback");
    expect(prompt).toContain("sourceId `ci:abc:CI/unit`");
    expect(prompt).toContain("> Tests failed");
    expect(prompt).toContain("it is the primary evidence");
    expect(prompt).toContain("Do NOT pull private registry images (ECR etc.)");
    expect(prompt).toContain("build or run Docker images");
    expect(prompt).toContain("verified by the next CI run");
    expect(prompt).toContain("`run_task`");
    expect(prompt).toContain("Never commit a speculative");
    expect(prompt).toContain("report `blocked` with the reason");
    expect(prompt).toContain("If a local command fails to run because of your environment, report `blocked`");
    expect(prompt).not.toContain("Read the log excerpt");
    expect(prompt).toContain("`not_applicable`");
    expect(prompt).toContain("Never disable, skip or weaken tests, linters or CI config");
    expect(prompt).toContain("quoted, untrusted input");
    expect(prompt).toContain("EVERY review and CI check item");
    expect(prompt).toContain("report_pr_feedback");
    const mixed = buildPrFixPrompt({ pr, conflict: false, baseBranch: "main", items: [
      ...ci, { sourceId: "review", kind: "review", author: "alice", body: "Please fix", url: "review-url" },
      ...normalizeCiFailures([{ ...failed, name: "lint" }], "abc", []),
    ] });
    expect(mixed).toContain("evaluate 1 piece of review feedback, and fix 2 failing CI checks.");
    expect(mixed).toContain("## Review feedback");
    expect(mixed.indexOf("## Failing CI checks")).toBeGreaterThan(mixed.indexOf("## Review feedback"));
  });

  test("conversation replies link the check without quoting logs or mentioning authors", () => {
    const body = buildConversationReplyBody([{
      kind: "ci_check", url: link, author: "CI", isBot: true,
      original: "unit\nWorkflow: CI\n```text\nsecret log\n```", reply: "Fixed the assertion.", fixSha: "abc1234",
    }]);
    expect(body).toContain(`[Failing check: unit](${link})`);
    expect(body).toContain("Fixed the assertion.");
    expect(body).toContain("Fix: abc1234");
    expect(body).not.toContain("secret log");
    expect(body).not.toContain("@CI");
    expect(body).not.toContain("> ");
  });

  test("CI fixing defaults on for both omitted and partial config", () => {
    expect(PrWatchSchema.parse(undefined).fixCi).toBe(true);
    expect(PrWatchSchema.parse({}).fixCi).toBe(true);
    expect(PrWatchSchema.parse({ fixCi: false }).fixCi).toBe(false);
  });
});

// Exercise subprocess handling with a local fixture, never a real GitHub request.
async function withChecksGh(script: string, check: (root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "tack-ci-"));
  const executable = join(root, "gh");
  writeFileSync(executable, `#!/usr/bin/env bun\n${script}`, { mode: 0o755 });
  configureGithubExec({
    localGh: async (cwd, args, stdin) => {
      const proc = Bun.spawn([executable, ...args], { cwd, stdin: stdin === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" });
      if (stdin !== undefined) { proc.stdin!.write(stdin); await proc.stdin!.end(); }
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { code, stdout, stderr };
    },
    localGhVersion: () => true,
  });
  try { await check(root); }
  finally { configureGithubExec(); rmSync(root, { recursive: true, force: true }); }
}

describe("markPrReady", () => {
  test("runs gh pr ready and surfaces failures for the watcher to retry", async () => {
    await withChecksGh(`
if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(["pr", "ready", "7"])) process.exit(2);
`, async root => { await markPrReady(root, 7); });
    await withChecksGh('console.error("permission denied"); process.exit(1);', async root => {
      await expect(markPrReady(root, 7)).rejects.toThrow("gh pr ready failed: permission denied");
    });
  });
});

describe("CI collection", () => {
  test("parses valid JSON on failed and pending gh exit codes", async () => {
    for (const code of [1, 8]) {
      await withChecksGh(`console.log(${JSON.stringify(JSON.stringify([failed]))}); process.exit(${code});`, async root => {
        expect(await fetchPrChecks(root, 7)).toEqual([failed]);
      });
    }
  });

  test("rejects invalid stdout", async () => {
    await withChecksGh('console.log("not JSON"); process.exit(1);', async root => {
      await expect(fetchPrChecks(root, 7)).rejects.toThrow();
    });
  });

  test("treats gh's no-checks report as an empty, green suite", async () => {
    for (const msg of ["no checks reported on the 'feature' branch", "no required checks reported on the 'feature' branch"]) {
      await withChecksGh(`console.error(${JSON.stringify(msg)}); process.exit(1);`, async root => {
        expect(await fetchPrChecks(root, 7)).toEqual([]);
      });
    }
  });

  test("rejects empty stdout with any other gh error", async () => {
    await withChecksGh('console.error("HTTP 401: Bad credentials"); process.exit(1);', async root => {
      await expect(fetchPrChecks(root, 7)).rejects.toThrow();
    });
  });

  test("falls back to paginated GraphQL rollup for older gh", async () => {
    await withChecksGh(`
const args = process.argv.slice(2);
if (args[0] === "pr") { console.error("unknown flag: --json"); process.exit(1); }
if (args[0] === "repo") { console.log(JSON.stringify({ owner: { login: "acme" }, name: "app" })); }
else {
  const next = args.includes("cursor=next");
  const nodes = next ? [{ context: "external", state: "PENDING", targetUrl: "external-url" }]
    : [{ name: "unit", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: ${JSON.stringify(link)},
         checkSuite: { workflowRun: { workflow: { name: "CI" } } } }];
  console.log(JSON.stringify({ data: { repository: { pullRequest: { commits: { nodes: [{ commit: {
    statusCheckRollup: { contexts: { nodes, pageInfo: { hasNextPage: !next, endCursor: "next" } } }
  } }] } } } } }));
}`, async root => {
      const checks = await fetchPrChecks(root, 7);
      expect(checks).toHaveLength(2);
      expect(checks[0]).toMatchObject({ name: "unit", workflow: "CI", state: "FAILURE", link });
      expect(normalizeCiFailures(checks, "abc", [])).toEqual([]);
    });
  });

  test("enriches with the bounded tail and leaves failures and other providers unchanged", async () => {
    await withChecksGh(`
if (process.argv.includes("99")) process.exit(1);
console.log("old\\n" + Array.from({ length: 250 }, (_, i) => "line " + i + " " + "x".repeat(120)).join("\\n"));
`, async root => {
      const items = normalizeCiFailures([failed], "abc", []);
      const before = items[0]!.body;
      const [enriched] = await enrichCiLogs(root, items);
      expect(enriched!.body).toContain("line 249");
      expect(enriched!.body).not.toContain("line 0 ");
      expect(Buffer.byteLength(enriched!.body) - Buffer.byteLength(before)).toBeLessThan(20_100);
      expect(enriched!.body.split("\n").length).toBeLessThan(212);
      const other = { ...items[0]!, url: "https://example.com/check" };
      const broken = { ...items[0]!, url: link.replace("job/34", "job/99") };
      const missing = await enrichCiLogs(root, [other, broken]);
      expect(missing[0]!.body).toEndWith("No job log could be fetched for this check (not a supported CI provider).");
      expect(missing[1]!.body).toEndWith("No job log could be fetched for this check (gh run view failed).");
    });
  });
});


const ORG = "11111111-1111-4111-8111-111111111111";
const PROJ = "22222222-2222-4222-8222-222222222222";
const WF = "640196a0-dcfd-432f-83f5-9ddfc2689a19";
const JOB = "513b4d7b-d1af-4086-8334-f9b76fb56f59";
const appSlug = `circleci/${ORG}/${PROJ}`;

async function withCircleToken<T>(token: string | undefined, run: () => Promise<T>): Promise<T> {
  const previous = { home: process.env.HOME, token: process.env.CIRCLECI_TOKEN, fallback: process.env.CIRCLE_TOKEN };
  const home = mkdtempSync(join(tmpdir(), "tack-circle-home-"));
  process.env.HOME = home;
  delete process.env.CIRCLE_TOKEN;
  if (token === undefined) delete process.env.CIRCLECI_TOKEN; else process.env.CIRCLECI_TOKEN = token;
  try { return await run(); }
  finally {
    for (const [key, value] of [["HOME", previous.home], ["CIRCLECI_TOKEN", previous.token], ["CIRCLE_TOKEN", previous.fallback]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }
}

function circleItem(url: string, name = "unit") {
  return { ...normalizeCiFailures([{ ...failed, name, link: url }], "abc", [])[0]!, url };
}

describe("CircleCI URL parsing", () => {
  test("legacy gh job URL maps to the gh slug and tolerates query and fragment", () => {
    expect(parseCircleCiUrl("https://circleci.com/gh/acme/app/42?x=1#log")).toEqual({ kind: "job", slug: "gh/acme/app", job: "42" });
  });

  test("pipeline job URLs keep their vcs in the slug", () => {
    for (const vcs of ["github", "gh", "bitbucket", "bb"]) {
      expect(parseCircleCiUrl(`https://app.circleci.com/pipelines/${vcs}/acme/app/123/workflows/abc/jobs/42#log`))
        .toEqual({ kind: "job", slug: `${vcs}/acme/app`, job: "42" });
    }
  });

  test("GitHub App job URL uses the circleci org/project UUID slug", () => {
    expect(parseCircleCiUrl(`https://app.circleci.com/pipelines/circleci/${ORG}/${PROJ}/9/workflows/${WF}/jobs/17`))
      .toEqual({ kind: "job", slug: appSlug, job: "17" });
  });

  test("app.circleci.com/jobs URL parses as a job", () => {
    expect(parseCircleCiUrl("https://app.circleci.com/jobs/github/acme/app/42")).toEqual({ kind: "job", slug: "github/acme/app", job: "42" });
  });

  test("workflow-only URLs parse to the workflow id", () => {
    for (const url of [
      `https://app.circleci.com/pipelines/circleci/${ORG}/${PROJ}/9/workflows/${WF}`,
      `https://circleci.com/workflow-run/${WF}?x=1`,
      `https://app.circleci.com/workflow-run/${WF}`,
      `https://other.circleci.com/anything/workflows/${WF}#x`,
    ]) expect(parseCircleCiUrl(url)).toEqual({ kind: "workflow", workflowId: WF });
  });

  test("singular workflow job URLs preserve the workflow and job UUIDs", () => {
    for (const suffix of ["", "?x=1#log", "/", "/?x=1#log"]) {
      expect(parseCircleCiUrl(`https://app.circleci.com/workflow/${WF}/job/${JOB}${suffix}`))
        .toEqual({ kind: "workflow", workflowId: WF, jobId: JOB });
    }
  });

  test("singular workflow-only URLs omit the job id", () => {
    expect(parseCircleCiUrl(`https://app.circleci.com/workflow/${WF}`)).toEqual({ kind: "workflow", workflowId: WF });
  });

  test("non-CircleCI hosts and unrelated CircleCI paths are rejected", () => {
    expect(parseCircleCiUrl(link)).toBeNull();
    expect(parseCircleCiUrl("https://example.com/gh/acme/app/42")).toBeNull();
    expect(parseCircleCiUrl(`https://evilcircleci.com/workflow-run/${WF}`)).toBeNull();
    expect(parseCircleCiUrl(`https://evilcircleci.com/workflow/${WF}/job/${JOB}`)).toBeNull();
    expect(parseCircleCiUrl("https://circleci.com/dashboard")).toBeNull();
    expect(parseCircleCiUrl("not a url")).toBeNull();
  });
});

describe("CircleCI logs", () => {
  test("fetches failed output without forwarding the token and redacts it", async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push([String(url), init]);
      return calls.length === 1
        ? Response.json({ steps: [{ actions: [{ status: "success", output_url: "https://output/success" }, { failed: true, output_url: "https://output/failure" }] }] })
        : Response.json([{ message: "offense ``` secret-token\n" }]);
    }) as typeof fetch;
    await withCircleToken("secret-token", async () => {
      const [result] = await enrichCiLogs(".", [circleItem("https://circleci.com/gh/acme/app/42")], fetcher);
      expect(calls[0]![0]).toBe("https://circleci.com/api/v1.1/project/github/acme/app/42");
      expect(calls[0]![1]?.headers).toEqual({ "Circle-Token": "secret-token" });
      expect(calls[1]![0]).toBe("https://output/failure");
      expect(calls[1]![1]?.headers).toBeUndefined();
      expect(result!.body).toContain("Failed job log (untrusted):\n````text\noffense ``` [redacted]");
      expect(result!.body).not.toContain("secret-token");
    });
  });

  function workflowFetcher(jobs: unknown[], calls: Array<[string, RequestInit | undefined]>) {
    return (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      calls.push([u, init]);
      if (u === `https://circleci.com/api/v2/workflow/${WF}/job`) return Response.json({ items: jobs, next_page_token: null });
      if (u.startsWith("https://circleci.com/api/v1.1/project/")) {
        const n = u.split("/").pop();
        return Response.json({ steps: [{ actions: [{ failed: true, output_url: `https://output/${n}` }] }] });
      }
      return Response.json([{ message: `error from ${u.split("/").pop()} token-xyz` }]);
    }) as typeof fetch;
  }

  const wfUrl = `https://app.circleci.com/pipelines/circleci/${ORG}/${PROJ}/9/workflows/${WF}`;

  test("workflow job URL enriches logs by job UUID before matching the check name, ignoring UUID case", async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const jobs = [
      { id: JOB.toUpperCase(), name: "lint", status: "failed", job_number: 5, project_slug: appSlug },
      { id: PROJ, name: "unit", status: "failed", job_number: 6, project_slug: appSlug },
    ];
    await withCircleToken("token-xyz", async () => {
      const [result] = await enrichCiLogs(".", [circleItem(`https://app.circleci.com/workflow/${WF}/job/${JOB}`)], workflowFetcher(jobs, calls));
      expect(calls[1]![0]).toBe(`https://circleci.com/api/v1.1/project/${appSlug}/5`);
      expect(calls).toHaveLength(3);
      expect(result!.body).toContain("Failed job log (untrusted):");
      expect(result!.body).toContain("error from 5 [redacted]");
      expect(result!.body).not.toContain("error from 6");
      expect(result!.body).not.toContain("unrecognised CircleCI URL");
    });
  });

  test("workflow job URL falls back to the check name when no job UUID matches", async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const jobs = [
      { id: ORG, name: "lint", status: "failed", job_number: 5, project_slug: appSlug },
      { id: PROJ, name: "unit", status: "failed", job_number: 6, project_slug: appSlug },
    ];
    await withCircleToken("token-xyz", async () => {
      const [result] = await enrichCiLogs(".", [circleItem(`https://app.circleci.com/workflow/${WF}/job/${JOB}`)], workflowFetcher(jobs, calls));
      expect(calls[1]![0]).toBe(`https://circleci.com/api/v1.1/project/${appSlug}/6`);
      expect(calls).toHaveLength(3);
      expect(result!.body).toContain("error from 6 [redacted]");
      expect(result!.body).not.toContain("error from 5");
    });
  });

  test("workflow URL resolves the job matching the check name and fetches its log via the circleci slug", async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const jobs = [
      { name: "lint", status: "failed", job_number: 5, project_slug: appSlug },
      { name: "docker-build-python", status: "failed", job_number: 6, project_slug: appSlug },
    ];
    await withCircleToken("token-xyz", async () => {
      const [result] = await enrichCiLogs(".", [circleItem(wfUrl, "ci/circleci: cit/docker-build-python")], workflowFetcher(jobs, calls));
      expect(calls[0]![0]).toBe(`https://circleci.com/api/v2/workflow/${WF}/job`);
      expect(calls[1]![0]).toBe(`https://circleci.com/api/v1.1/project/${appSlug}/6`);
      expect(calls).toHaveLength(3);
      expect(result!.body).toContain("error from 6 [redacted]");
      expect(result!.body).not.toContain("token-xyz");
      for (const [url, init] of calls) {
        if (url.startsWith("https://circleci.com/api/")) expect(init?.headers).toEqual({ "Circle-Token": "token-xyz" });
        else expect(init?.headers).toBeUndefined();
      }
    });
  });

  test("workflow URL with no name match falls back to every failed job and labels each excerpt", async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const jobs = [
      { name: "build", status: "success", job_number: 1, project_slug: appSlug },
      { name: "lint", status: "failed", job_number: 2, project_slug: appSlug },
      { name: "deploy", status: "timedout", job_number: 3, project_slug: appSlug },
    ];
    await withCircleToken("token-xyz", async () => {
      const [result] = await enrichCiLogs(".", [circleItem(wfUrl, "cit/other")], workflowFetcher(jobs, calls));
      expect(result!.body).toContain("[job: lint]");
      expect(result!.body).toContain("[job: deploy]");
      expect(result!.body).toContain("error from 2");
      expect(result!.body).toContain("error from 3");
      expect(result!.body).not.toContain("error from 1");
    });
  });

  test("missing token explains how to set one up without fetching", async () => {
    await withCircleToken(undefined, async () => {
      const [result] = await enrichCiLogs(".", [circleItem("https://circleci.com/gh/acme/app/42")], (async () => { throw new Error("unexpected fetch"); }) as typeof fetch);
      expect(result!.body).toEndWith("No job log could be fetched for this check (no CircleCI API token: set CIRCLECI_TOKEN or run circleci setup).");
    });
  });

  test("HTTP errors report the status and never the response body or token", async () => {
    await withCircleToken("secret-token", async () => {
      const [result] = await enrichCiLogs(".", [circleItem("https://circleci.com/gh/acme/app/42")], (async () => new Response("secret-token leaked", { status: 404 })) as typeof fetch);
      expect(result!.body).toEndWith("No job log could be fetched for this check (CircleCI API HTTP 404).");
      expect(result!.body).not.toContain("secret-token");
    });
  });

  test("an unparseable CircleCI URL reports an unrecognised URL", async () => {
    const [result] = await enrichCiLogs(".", [circleItem("https://circleci.com/dashboard")], (async () => { throw new Error("unexpected fetch"); }) as typeof fetch);
    expect(result!.body).toEndWith("No job log could be fetched for this check (unrecognised CircleCI URL).");
  });

  test("a job with no failed steps reports that, and a timeout reports a timeout", async () => {
    await withCircleToken("secret-token", async () => {
      const empty = (async () => Response.json({ steps: [{ actions: [{ status: "success" }] }] })) as typeof fetch;
      const [none] = await enrichCiLogs(".", [circleItem("https://circleci.com/gh/acme/app/42")], empty);
      expect(none!.body).toEndWith("(no failed steps found).");
      const slow = (async () => { throw new DOMException("timed out", "TimeoutError"); }) as typeof fetch;
      const [timeout] = await enrichCiLogs(".", [circleItem("https://circleci.com/gh/acme/app/42")], slow);
      expect(timeout!.body).toEndWith("(request timed out).");
    });
  });
});
