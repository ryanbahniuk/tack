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

export const REPAINT = "\x1b[2J\x1b[H";
export const REPAINT_DELAY_MS = 100;

/** Ink redraws by erasing as many rows as its last frame had, relative to the cursor. A resize
 * breaks that: tmux trims rows from the top on a shrink, and Ink's first frame after the event is
 * laid out at the old width, so it wraps onto rows Ink never counts. Once the frame at the new size
 * is out, clear the whole screen and let Ink write that frame again from the top. */
export function useRepaintOnResize(delay = REPAINT_DELAY_MS) {
  const { stdout, write } = useStdout();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const resize = () => {
      clearTimeout(timer);
      timer = setTimeout(() => write(REPAINT), delay);
    };
    stdout.on("resize", resize);
    return () => {
      clearTimeout(timer);
      stdout.off("resize", resize);
    };
  }, [stdout, write, delay]);
}

export function useKeyBar(host: ViewHost, hint: string) {
  useEffect(() => { host.publishKeys(hint); }, [host, hint]);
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
