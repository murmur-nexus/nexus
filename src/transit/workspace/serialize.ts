// One operation at a time per workspace path within this process, whichever
// provider instance asks. Each call waits for the one before it on the same path,
// whether that one succeeded or failed.

const chains = new Map<string, Promise<unknown>>();

export function withWorkspaceLock<T>(workspacePath: string, fn: () => Promise<T>): Promise<T> {
  const before = chains.get(workspacePath) ?? Promise.resolve();
  const run = before.then(fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  chains.set(workspacePath, tail);
  void tail.then(() => {
    if (chains.get(workspacePath) === tail) chains.delete(workspacePath);
  });
  return run;
}
