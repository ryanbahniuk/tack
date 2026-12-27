import React from "react";
import { launcherAlive } from "../../dashboard/handoff-request";
import { RemotePanel, useRemoteMirror } from "../remote-panel";
import type { ViewProps } from "./common";
import { useTerminalSize } from "./hooks";

export function RemoteView({ config, host, remoteOptions, onBack }: ViewProps & { onBack: () => void }) {
  const size = useTerminalSize();
  const state = useRemoteMirror(config?.hosts, remoteOptions, () => !launcherAlive());
  return <RemotePanel state={state} configured={config?.hosts ?? []} options={remoteOptions} width={size.columns} height={size.rows} onBack={onBack} onOpen={(id, remote) => host.handoff({ kind: "resume", id, host: remote })} />;
}
