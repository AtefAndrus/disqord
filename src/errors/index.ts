/**
 * Application error classes for user-friendly error handling.
 *
 * Each error class provides:
 * - `message`: Technical message for logging
 * - `userMessage`: User-friendly message for display
 * - `statusCode`: HTTP status code (optional)
 */

export class AppError extends Error {
  constructor(
    message: string,
    public readonly userMessage: string,
    public readonly statusCode?: number,
  ) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class CronRunError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class MessageChannelError extends AppError {
  constructor(
    public readonly reason: "invalid_destination" | "missing_destination_permissions",
    message: string,
    userMessage: string,
  ) {
    super(message, userMessage);
  }
}

export class RateLimitError extends AppError {
  constructor(message: string, retryAfterSeconds?: number) {
    const userMessage =
      retryAfterSeconds !== undefined
        ? `リクエスト制限に達しました。${retryAfterSeconds}秒後に再度お試しください。`
        : "リクエスト制限に達しました。しばらくしてから再度お試しください。";
    super(message, userMessage, 429);
  }
}

export class InsufficientCreditsError extends AppError {
  constructor(
    message: string,
    userMessage = "API残高が不足しています。管理者にお問い合わせください。",
  ) {
    super(message, userMessage, 402);
  }
}

export class ModerationError extends AppError {
  constructor(
    message: string,
    userMessage = "入力内容が制限されました。表現を変えてお試しください。",
  ) {
    super(message, userMessage, 403);
  }
}

export class InvalidModelError extends AppError {
  constructor(message: string) {
    super(
      message,
      "指定されたモデルは存在しません。管理者は `/model` でモデルを変更できます。変更できない場合は管理者に頼んでください。",
      400,
    );
  }
}

/**
 * OpenRouter answered 404: no endpoint can serve the selected model. Besides a
 * model whose free version ended, this covers one that does not take the input
 * (an image) and one whose providers the account's settings exclude, so only
 * the first is reported as a model that is gone.
 */
export class ModelNotServedError extends AppError {
  constructor(message: string) {
    const reason = message.includes("unavailable for free")
      ? "選択中のモデルは無料では使えなくなりました。"
      : "選択中のモデルでは応答できません。モデルが使えなくなったか、画像などの入力または OpenRouter の設定に対応していません。";
    super(
      message,
      `${reason}管理者は \`/model\` でモデルを変更できます。変更できない場合は管理者に頼んでください。`,
      404,
    );
  }
}

export class ModelUnavailableError extends AppError {
  constructor(message: string, statusCode: 500 | 502 | 503 = 502) {
    super(
      message,
      "モデルが一時的に利用できません。しばらくしてから再度お試しください。",
      statusCode,
    );
  }
}

export class AuthenticationError extends AppError {
  constructor(
    message: string,
    userMessage = "Botの設定に問題があります。管理者にお問い合わせください。",
  ) {
    super(message, userMessage, 401);
  }
}

export class ApiKeyRequiredError extends AppError {
  constructor() {
    super(
      "OpenRouter connection required",
      "管理者に `/config` の「管理」ページで、このサーバーの OpenRouter アカウントを接続するよう頼んでください。",
    );
  }
}

export class ApiKeyUnreadableError extends AppError {
  constructor(scope: "user" | "guild") {
    super(
      "Stored OpenRouter key cannot be decrypted",
      scope === "guild"
        ? "保存した OpenRouter キーを読み取れません。管理者に `/config` の「管理」ページで接続し直すよう頼んでください。"
        : "保存した OpenRouter キーを読み取れません。`/account` で接続し直してください。",
    );
  }
}

export class TimeoutError extends AppError {
  constructor(message: string) {
    super(message, "応答に時間がかかりすぎています。短いメッセージでお試しください。", 408);
  }
}

export class BadRequestError extends AppError {
  constructor(
    message: string,
    userMessage = "リクエストに問題があります。入力内容を確認してください。",
  ) {
    super(message, userMessage, 400);
  }
}

/**
 * OpenRouter reported `error_type: "context_length_exceeded"`. A subclass of
 * `BadRequestError` so that every existing handling of a rejected request
 * still applies; the tool loop additionally recovers from it once.
 */
export class ContextLengthExceededError extends BadRequestError {
  constructor(message: string) {
    super(
      message,
      "会話がモデルの扱える長さを超えました。会話履歴を減らすか、コンテキスト長の大きいモデルでお試しください。",
    );
  }
}

export class UnknownApiError extends AppError {
  constructor(message: string, statusCode?: number) {
    super(
      message,
      "予期しないエラーが発生しました。問題が続く場合は管理者にお問い合わせください。",
      statusCode,
    );
  }
}

/**
 * OpenRouter's `openrouter:web_search` server tool failed and ended the
 * stream. The query the model chose decides whether it happens, so it is
 * intermittent rather than a fault in the request as a whole.
 */
export class WebSearchFailedError extends AppError {
  constructor(message: string) {
    super(
      message,
      "Web 検索に失敗したため回答できませんでした。もう一度試すか、質問の書き方を変えてください。",
      502,
    );
  }
}

export class ConfigurationError extends AppError {
  constructor(message: string, configUrl?: string) {
    const userMessage = configUrl
      ? `OpenRouterの設定に問題があります。\n${configUrl}\nで設定を確認してください。`
      : "OpenRouterの設定に問題があります。管理者にお問い合わせください。";
    super(message, userMessage, 400);
  }
}

/**
 * Raised when the OpenRouter SSE stream violates the expected wire protocol:
 * malformed `data:` JSON, an oversized frame/carry buffer, a finish_reason
 * mismatch between choice and delta, or content/tool_call deltas received
 * after the terminal finish_reason has already been observed.
 */
export class StreamProtocolError extends AppError {
  constructor(message: string) {
    super(
      message,
      "応答ストリームの処理中にエラーが発生しました。しばらくしてから再度お試しください。",
    );
  }
}

/**
 * Raised by the client tool-calling loop (`runToolLoop`) when the model or
 * transport violates a client-tool-calling protocol invariant: all
 * accumulated tool calls were dropped for missing `function.name`, zero
 * calls survived normalization, tool_call fragments arrived alongside a
 * `stop`/`length`/`content_filter` finish_reason (preamble treated as
 * final), the last allowed turn produced `tool_calls` despite
 * `tool_choice:"none"`, the stream ended without a terminal finish_reason
 * (disconnect), the model returned an empty response (no content, no tool
 * calls), an unknown finish_reason was received, or a turn's accumulation
 * guardrails (distinct call count / byte budget) were exceeded.
 */
export class ToolProtocolError extends AppError {
  constructor(message: string) {
    super(
      message,
      "ツール呼び出しの処理中に問題が発生しました。しばらくしてから再度お試しください。",
    );
  }
}

/**
 * A settings change was validated against a model that another operation
 * replaced before the change was saved. Retrying against the current
 * settings is the fix, so the message asks for that.
 */
export class SettingsConflictError extends AppError {
  constructor(message: string) {
    super(
      message,
      "確認中に別の操作でモデルの設定が変わりました。現在の設定を確認して、もう一度操作してください。",
      409,
    );
  }
}

/**
 * A settings change breaks a rule against the settings as saved (a paid
 * model while free-only is on). Retrying does not help; `userMessage` says
 * what to change first.
 */
export class SettingsRuleError extends AppError {
  constructor(message: string, userMessage: string) {
    super(message, userMessage, 409);
  }
}

/**
 * A settings change the bot refused because of what the user asked for or a
 * concurrent edit, not because anything failed. Callers log it as a warning.
 */
export function isSettingsRejection(
  error: unknown,
): error is SettingsConflictError | SettingsRuleError {
  return error instanceof SettingsConflictError || error instanceof SettingsRuleError;
}
