import React from "react";
import { render } from "ink";
import { loadConfig } from "../config/load";
import { closeJiraClient } from "../projects/jira";
import { quietRuntimeDriftWarnings } from "../runtimes/resolve";
import { ViewApp } from "../cli/views/app";
import { runHandoff } from "./handoff";
import { createViewHost, type ViewExit } from "./host";
import { VIEWS, isViewName } from "./views";

const ALT_SCREEN_ENTER = "\x1b[?1049h";
const ALT_SCREEN_EXIT = "\x1b[?1049l";

export async function runDashboardView(name: string): Promise<void> {
  if (!isViewName(name)) {
    console.error(`Unknown view "${name}". Views: ${VIEWS.join(", ")}`);
    process.exitCode = 1;
    return;
  }
  quietRuntimeDriftWarnings();
  const managed = process.env.TACK_DASHBOARD_VIEW === name;
  delete process.env.TACK_DASHBOARD_VIEW;
  let config = await loadConfig().catch(() => null);
  let notice = "";
  for (;;) {
    let next: ViewExit | undefined;
    let unmount = () => {};
    const host = createViewHost(name, managed, (exit) => { next = exit; unmount(); });
    process.stdout.write(ALT_SCREEN_ENTER);
    try {
      const app = render(<ViewApp view={name} config={config} host={host} initialNotice={notice} />, { exitOnCtrlC: false });
      unmount = () => app.unmount();
      await app.waitUntilExit();
    } finally {
      process.stdout.write(ALT_SCREEN_EXIT);
    }
    if (next?.kind !== "handoff") break;
    ({ config, notice } = await runHandoff(next.launch, config));
  }
  await closeJiraClient();
}
