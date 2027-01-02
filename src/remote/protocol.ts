import pkg from "../../package.json";

export const REMOTE_PROTOCOL_VERSION = 5;
export const TACK_VERSION: string = pkg.version;
export interface ServerInfo { tackVersion: string; protocolVersion: number; hostName: string; tackHome: string; projects: string[] }

export function incompatibility(
  info: Pick<ServerInfo, "tackVersion" | "protocolVersion">,
  local = { tackVersion: TACK_VERSION, protocolVersion: REMOTE_PROTOCOL_VERSION },
): string | null {
  if (info.protocolVersion !== local.protocolVersion)
    return info.protocolVersion === 1 && local.protocolVersion === 2
      ? "upgrade remote tack to protocol 2"
      : `remote protocol ${info.protocolVersion}, local ${local.protocolVersion}`;
  const release = (v: string) => {
    const [major = "", minor = ""] = v.split(".");
    return major === "0" ? `0.${minor}` : major;
  };
  if (release(info.tackVersion) !== release(local.tackVersion))
    return `remote tack ${info.tackVersion}, local ${local.tackVersion}`;
  return null;
}
