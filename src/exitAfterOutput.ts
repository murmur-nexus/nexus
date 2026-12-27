/**
 * Ends the process once what it wrote to stdout and stderr has left it.
 *
 * A write to a pipe is asynchronous, so `process.exit()` right after one drops
 * everything past the pipe's buffer, 64 KiB on Linux.
 */
export async function exitAfterOutput(code: number): Promise<never> {
  await Promise.all(
    [process.stdout, process.stderr].map(
      (stream) =>
        new Promise<void>((resolve) => {
          // A reader that has gone away (`| head`) must not turn into a crash.
          stream.on("error", () => resolve());
          stream.write("", () => resolve());
        }),
    ),
  );
  process.exit(code);
}
