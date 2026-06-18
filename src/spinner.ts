/**
 * A minimal stderr spinner for the silent wait phases (stdout is reserved for
 * the claude pty). It animates only on a TTY; when stderr is piped/redirected
 * it prints the label once and stays quiet, so captured logs stay clean. Always
 * stop it before claude attaches the pty.
 */
const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const INTERVAL_MS = 80;

export interface Spinner {
  /** Stop animating, clear the line (TTY), restore the cursor; print `final` if given. */
  stop(final?: string): void;
}

export function startSpinner(
  label: string,
  stream: Pick<NodeJS.WriteStream, "write" | "isTTY"> = process.stderr,
): Spinner {
  // Non-TTY: emit one prefixed line (like a normal info log) and animate nothing.
  if (!stream.isTTY) {
    stream.write(`agent-sandbox: ${label}\n`);
    return { stop: (final) => final && void stream.write(`agent-sandbox: ${final}\n`) };
  }

  let frame = 0;
  const render = () => stream.write(`\r\x1b[K${FRAMES[frame++ % FRAMES.length]} ${label}`);
  stream.write("\x1b[?25l"); // hide cursor
  render();
  const timer = setInterval(render, INTERVAL_MS);
  timer.unref?.(); // never keep the process alive on the spinner alone

  let stopped = false;
  return {
    stop: (final) => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      stream.write("\r\x1b[K\x1b[?25h"); // clear line + show cursor
      if (final) stream.write(`agent-sandbox: ${final}\n`);
    },
  };
}
