/** Minimal stderr logger. stdout is reserved for the attached claude pty. */
export interface Logger {
  info(msg: string): void;
  debug(msg: string): void;
}

export function createLogger(verbose: boolean): Logger {
  return {
    info: (msg) => process.stderr.write(`agent-sandbox: ${msg}\n`),
    debug: (msg) => {
      if (verbose) process.stderr.write(`agent-sandbox: ${msg}\n`);
    },
  };
}
