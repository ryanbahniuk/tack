import { isLauncherClient, writeRequest } from "./handoff-request";
import type { Launch } from "./launch";
import { readState, updateState } from "./state";
import {
  applyLayout, closeViewWindow, cycleFocus, dashboardSessionPanes, detachClient, focusView, openViewWindow, publishViewKeys, sessionClients, setZoom, teardownDashboard, viewVisible, type Client, type TmuxDeps,
} from "./tmux-session";
import { DASHBOARD_SESSION, viewSessionName, type ViewName, type WindowView } from "./views";

export interface ViewHost {
  inDashboard: boolean;
  publishKeys(hint: string): void;
  handoff(launch: Launch): void;
  quit(): void;
  relayout(): void;
  cycleFocus(step: 1 | -1): void;
  focusView(view: ViewName): void;
  setZoom(zoomed: boolean): void;
  openWindow(view: WindowView): boolean;
  closeWindow(): boolean;
  visible(): boolean;
}

export type ViewExit = { kind: "handoff"; launch: Launch } | { kind: "exit" };

type Origin = { kind: "dashboard" } | { kind: "standalone"; client?: Client; shared: boolean };

export function createViewHost(view: ViewName, managed: boolean, leave: (exit: ViewExit) => void, deps: TmuxDeps = {}): ViewHost {
  const origin = (): Origin => {
    if (!managed) return { kind: "standalone", shared: false };
    const clients = sessionClients(viewSessionName(view), deps);
    const ttys = new Set(dashboardSessionPanes(deps).map((pane) => pane.tty));
    const latest = clients[0];
    if (latest && ttys.has(latest.tty)) return { kind: "dashboard" };
    return { kind: "standalone", ...(latest ? { client: latest } : {}), shared: clients.some((client) => ttys.has(client.tty)) };
  };
  const launcherClient = () => {
    const client = sessionClients(DASHBOARD_SESSION, deps)[0];
    return client && isLauncherClient(client.pid) ? client : undefined;
  };
  const isWindow = view === "tickets" || view === "todos" || view === "remote";
  let published: string | undefined;
  return {
    inDashboard: managed,
    publishKeys(hint) {
      if (!managed || hint === published) return;
      published = hint;
      publishViewKeys(view, hint, deps);
    },
    handoff(launch) {
      const client = origin().kind === "dashboard" ? launcherClient() : undefined;
      if (!client) return leave({ kind: "handoff", launch });
      writeRequest(client.pid, { kind: "handoff", launch, from: view });
      setZoom(view, false, deps);
      if (isWindow) closeViewWindow(view, deps);
      detachClient(client.name, deps);
    },
    quit() {
      const from = origin();
      if (from.kind === "standalone") {
        if (from.shared && from.client) return detachClient(from.client.name, deps);
        return leave({ kind: "exit" });
      }
      const client = launcherClient();
      if (!client) return teardownDashboard(deps, view);
      writeRequest(client.pid, { kind: "quit" });
      detachClient(client.name, deps);
    },
    relayout() {
      if (managed) applyLayout(readState().layout ?? "list", deps);
    },
    cycleFocus(step) {
      if (origin().kind === "dashboard") cycleFocus(view, step, deps);
    },
    focusView(target) {
      if (origin().kind === "dashboard") focusView(target, deps);
    },
    setZoom(zoomed) {
      if (managed && (!zoomed || origin().kind === "dashboard")) setZoom(view, zoomed, deps);
    },
    openWindow(target) {
      if (origin().kind !== "dashboard") return false;
      updateState((state) => ({ opened: { ...state.opened, [target]: (state.opened?.[target] ?? 0) + 1 } }));
      return openViewWindow(target, deps);
    },
    closeWindow() {
      if (!isWindow || origin().kind !== "dashboard") return false;
      closeViewWindow(view, deps);
      return true;
    },
    visible() {
      return !managed || viewVisible(view, deps);
    },
  };
}
