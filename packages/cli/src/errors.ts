/** CLI error carrying the process exit code (Design §13: 0/1/2). */
export class CliError extends Error {
  readonly code: number;
  constructor(message: string, code = 2) {
    super(message);
    this.name = 'CliError';
    this.code = code;
  }
}

/** Parameter/usage error: always exit code 2. */
export class CliUsageError extends CliError {
  constructor(message: string) {
    super(message, 2);
    this.name = 'CliUsageError';
  }
}

/** Formats unknown thrown values into a readable single-line message. */
export function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
