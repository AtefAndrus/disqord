export const SHELL_CONTAINER_ID = "run_1399999999999999999_f3f1d392";

const CAPTURED_COMMANDS = [
  "python3 -c \"import random, pathlib; n = str(random.randint(10000000, 99999999)); pathlib.Path('~/secret.txt').expanduser().write_text(n + '\\n'); print(n)\"",
];

/** Captured from the live API (google/gemini-helium, 2026-12-22). */
export function capturedShellItem(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "openrouter:shell",
    id: "st_tmp_ll0s8w79q6b",
    status: "completed",
    action: { commands: CAPTURED_COMMANDS, max_output_length: null, timeout_ms: null },
    output: [{ stdout: "40672999", stderr: "", outcome: { type: "exit", exit_code: 0 } }],
    files: [
      {
        type: "container_file_citation",
        container_id: SHELL_CONTAINER_ID,
        file_id: "cfile_c2VjcmV0LnR4dA",
        filename: "secret.txt",
        start_index: 0,
        end_index: 0,
      },
    ],
    container_id: SHELL_CONTAINER_ID,
    call_id: "call_16422868507462637939",
    arguments: JSON.stringify({ commands: CAPTURED_COMMANDS }),
    ...overrides,
  };
}

/** From the same capture, with `encrypted_content` replaced by a short made-up string. */
export const SERVER_TOOL_REASONING_ITEM = {
  type: "reasoning" as const,
  id: "rs_server_tool_round_hqzlxenpz1j",
  summary: [],
  encrypted_content: "openrouter-server-tool.fixture",
};

/** Not captured: the shape is `OutputShellServerToolItem` in openapi.json. */
export function failedShellItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "openrouter:shell",
    id: "st_tmp_failed",
    status: "failed",
    action: { commands: ["true"], max_output_length: null, timeout_ms: null },
    error: "Container limit reached",
    ...overrides,
  };
}

export function shellItemWithOutput(
  stdout: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return capturedShellItem({
    output: [{ stdout, stderr: "", outcome: { type: "exit", exit_code: 0 } }],
    ...overrides,
  });
}
