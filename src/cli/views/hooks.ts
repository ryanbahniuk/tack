import { useEffect, useRef, useState } from "react";
import { useStdout } from "ink";
import type { TackConfig } from "../../config/schema";
import type { ViewHost } from "../../dashboard/host";
import { readState, updateState, watchState, type DashboardState } from "../../dashboard/state";
import { defaultLayout, effectiveLayout, WIDE_COLUMNS } from "../../dashboard/layout";
import { signature, snapshot, type View } from "./data";

export function useTerminalSize() {
  const { stdout } = useStdout();
  const [size, setSize] = useState(() => ({ columns: stdout.columns || 80, rows: stdout.rows || 24 }));
  useEffect(() => {
    const resize = () => setSize({ columns: stdout.columns || 80, rows: stdout.rows || 24 });
    stdout.on("resize", resize);
    return () => {
      stdout.off("resize", resize);
    };
  }, [stdout]);
  return size;
}

export function useShared() {
  const [state, setState] = useState<DashboardState>(() => readState());
  useEffect(() => {
    setState(readState());
    return watchState(setState);
  }, []);
  const update = (patch: Partial<DashboardState>) => setState(updateState(patch));
  return [state, update] as const;
}

export function layoutOf(state: DashboardState, columns: number) {
  const layout = state.layout ?? defaultLayout(columns);
  const wide = state.wide ?? columns >= WIDE_COLUMNS;
  return { layout, wide, effective: effectiveLayout(layout, wide) };
}

export function useVisible(host: ViewHost): boolean {
  const [visible, setVisible] = useState(() => host.visible());
  useEffect(() => {
    const timer = setInterval(() => setVisible(host.visible()), 2000);
    return () => clearInterval(timer);
  }, [host]);
  return visible;
}

export function useRows(config: TackConfig | null, showArchived: boolean, visible: boolean, probes = true) {
  const load = () => snapshot(showArchived, config, { probes });
  const [rows, setRows] = useState<View[]>(load);
  const sigRef = useRef("");
  const refresh = () => {
    const next = load();
    sigRef.current = signature(next);
    setRows(next);
  };
  useEffect(() => {
    if (!visible) return;
    const tick = () => {
      const next = load();
      const sig = signature(next);
      if (sig !== sigRef.current) {
        sigRef.current = sig;
        setRows(next);
      }
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [showArchived, visible]);
  return { rows, refresh };
}
