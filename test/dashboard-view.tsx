import React, { useState } from "react";
import { rmSync } from "node:fs";
import { useApp } from "ink";
import { ViewApp } from "../src/cli/views/app";
import type { ViewProps } from "../src/cli/views/common";
import type { ViewHost } from "../src/dashboard/host";
import type { Launch } from "../src/dashboard/launch";
import { dashboardDir } from "../src/dashboard/state";
import type { ViewName } from "../src/dashboard/views";

export function resetDashboardState(): void {
  rmSync(dashboardDir(), { recursive: true, force: true });
}

export function fakeHost(overrides: Partial<ViewHost> = {}): ViewHost {
  return {
    inDashboard: false,
    publishKeys: () => {},
    handoff: () => {},
    quit: () => {},
    relayout: () => {},
    cycleFocus: () => {},
    focusView: () => {},
    setZoom: () => {},
    openWindow: () => false,
    closeWindow: () => false,
    visible: () => true,
    ...overrides,
  };
}

export function Dashboard({ view = "sessions", host: overrides, onLaunch, ...props }: Omit<ViewProps, "host"> & { view?: ViewName; host?: Partial<ViewHost>; onLaunch: (launch: Launch) => void }) {
  const { exit } = useApp();
  const [host] = useState(() => {
    resetDashboardState();
    return fakeHost({ handoff: (launch) => { onLaunch(launch); exit(); }, quit: () => exit(), ...overrides });
  });
  return <ViewApp view={view} host={host} {...props} />;
}
