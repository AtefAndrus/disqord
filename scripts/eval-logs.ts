/**
 * Drops what the bot's logger prints, which the evals reach through the
 * OpenRouter client. The evals print their own summaries with `console.log`.
 */
export function silenceClientLogs(): void {
  for (const level of ["debug", "info", "warn", "error"] as const) console[level] = () => {};
}
