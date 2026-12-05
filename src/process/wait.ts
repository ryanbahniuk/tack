export async function waitUntilGone(alive: () => boolean): Promise<boolean> {
  const deadline = Date.now() + 1500;
  while (alive() && Date.now() < deadline) await Bun.sleep(75);
  return !alive();
}

