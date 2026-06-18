/** Minimal stderr logger. stdout is reserved for the attached claude pty. */
export interface Logger {
  info(msg: string): void;
  debug(msg: string): void;
  /** Write a pre-formatted block verbatim (no `agent-sandbox:` prefix). */
  banner(msg: string): void;
}

export function createLogger(verbose: boolean): Logger {
  return {
    info: (msg) => process.stderr.write(`agent-sandbox: ${msg}\n`),
    debug: (msg) => {
      if (verbose) process.stderr.write(`agent-sandbox: ${msg}\n`);
    },
    banner: (msg) => process.stderr.write(`${msg}\n`),
  };
}
