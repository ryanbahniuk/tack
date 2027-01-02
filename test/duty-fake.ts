import { decodeDutyOutput, encodeFrame, type DutyInput, type DutyOutput } from "../src/remote/frames";
import { serveDutyExec, type DutyExecDeps } from "../src/remote/duty-exec";
import { REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "../src/remote/protocol";
import type { DutyTransport } from "../src/projects/github-exec";

/** A transport wired straight into `serveDutyExec`, so frames cross the real codec. */
export function dutyServerTransport(deps: DutyExecDeps): DutyTransport & { sent: DutyInput[]; closed: boolean } {
  const inbound: Uint8Array[] = [];
  let wake: (() => void) | undefined, ended = false;
  const input: AsyncIterable<Uint8Array> = { [Symbol.asyncIterator]: () => ({
    next: async () => {
      while (!inbound.length && !ended) await new Promise<void>(resolve => { wake = resolve; });
      return inbound.length ? { done: false, value: inbound.shift()! } : { done: true, value: undefined };
    },
  }) };
  const out: DutyOutput[] = [];
  let outWake: (() => void) | undefined;
  const state = { sent: [] as DutyInput[], closed: false };
  const finish = () => { ended = true; wake?.(); };
  void serveDutyExec(input, data => { for (const line of data.split("\n").filter(Boolean)) out.push(decodeDutyOutput(line)); outWake?.(); }, deps).then(() => { state.closed = true; outWake?.(); });
  return {
    get sent() { return state.sent; },
    get closed() { return state.closed; },
    send: frame => { state.sent.push(frame); inbound.push(new TextEncoder().encode(encodeFrame(frame))); wake?.(); },
    next: async () => { while (!out.length && !state.closed) await new Promise<void>(resolve => { outWake = resolve; }); return out.shift() ?? null; },
    close: finish,
  };
}

export function fakeDutyDeps(overrides: Partial<DutyExecDeps> = {}): DutyExecDeps {
  return {
    hello: async () => ({ hostName: "box", gh: true }),
    ensureProject: async project => `/box/${project.name}`,
    gh: async () => ({ code: 0, stdout: "", stderr: "" }),
    push: async () => ({ ok: true, pushedSha: "0".repeat(40) }),
    ...overrides,
  };
}

export const staticHello = (protocolVersion = REMOTE_PROTOCOL_VERSION): DutyTransport => {
  let release: (() => void) | undefined;
  const sent = new Promise<void>(resolve => { release = resolve; });
  let answered = false;
  return {
    send: () => release?.(),
    next: async () => {
      await sent;
      if (answered) return new Promise<null>(() => {});
      answered = true;
      return { type: "hello", protocolVersion, tackVersion: TACK_VERSION, hostName: "box", gh: true, watch: true };
    },
    close: () => {},
  };
};
