/** For a log that must not hold the error's message, which can quote what a user or a model wrote. */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
