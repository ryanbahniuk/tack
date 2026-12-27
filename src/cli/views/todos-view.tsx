import React from "react";
import { tmuxListSessions } from "../../session/tmux";
import { TodosPanel } from "../todos";
import type { ViewProps } from "./common";
import { useTerminalSize, useVisible } from "./hooks";

export function TodosView({ config, host, onBack }: ViewProps & { onBack: () => void }) {
  const size = useTerminalSize();
  const visible = useVisible(host);
  return <TodosPanel config={config} width={size.columns} height={size.rows} paused={!visible} tmuxSessions={tmuxListSessions()} onBack={onBack} onOpen={(id) => host.handoff({ kind: "resume", id })} />;
}
