import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { DiscordAPIError, HTTPError } from "discord.js";
import { logger } from "../../../src/utils/logger";

class DiscordApiError extends Error {
  readonly code = 50035;
  readonly status = 400;
  readonly requestBody = { json: { components: ["SECRET-REPLY-TEXT"] } };
  readonly rawError = { message: "raw error" };
  readonly stack = "secret stack";
  readonly url = "https://discord.example.invalid";
  readonly method = "POST";
  readonly cause = new Error("secret cause");

  constructor() {
    super("invalid form body");
    this.name = "DiscordAPIError";
  }
}

class ErrorWithToJson extends Error {
  readonly code = "E_SECRET";
  readonly status = 400;

  constructor() {
    super("safe error message");
    this.name = "ExpectedConstraintError";
  }

  toJSON(): object {
    return {
      name: this.name,
      message: this.message,
      given: "SECRET-REPLY-TEXT",
    };
  }
}

describe("logger", () => {
  let debugSpy: ReturnType<typeof spyOn>;
  let infoSpy: ReturnType<typeof spyOn>;
  let warnSpy: ReturnType<typeof spyOn>;
  let errorSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    debugSpy = spyOn(console, "debug").mockImplementation(() => {});
    infoSpy = spyOn(console, "info").mockImplementation(() => {});
    warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    debugSpy.mockRestore();
    infoSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  test("redacts callback and webhook URLs in error messages and arbitrary metadata", () => {
    const callback = "https://discord.com/api/v10/interactions/123/callback-secret==/callback";
    const webhook = "https://discord.com/api/v10/webhooks/456/webhook-secret/messages/@original";
    const body = { body: undefined, files: undefined };
    logger.error("Could not respond", {
      apiError: new DiscordAPIError(
        { message: "Unknown interaction", code: 10062 },
        10062,
        404,
        "POST",
        callback,
        body,
      ),
      httpError: new HTTPError(503, "Service unavailable", "PATCH", webhook, body),
      transportError: new Error(`write failed at ${webhook}`),
      metadata: { url: `${callback}?with_response=true` },
    });
    const output = errorSpy.mock.calls[0][0] as string;
    expect(output).not.toContain("callback-secret");
    expect(output).not.toContain("webhook-secret");
    expect(output).toContain("Unknown interaction");
    expect(output).toContain("Service unavailable");
    expect(output).toContain("write failed at");
    expect(output).toContain("/interactions/123/:token/callback?with_response=true");
    expect(output).toContain("/webhooks/456/:token/messages/@original");
  });

  test("selects the allowed fields of a Discord REST rate-limit event", () => {
    logger.discordRateLimit({
      route: "/webhooks/:id/:token/messages/:id",
      method: "PATCH",
      limit: 5,
      retryAfter: 1_250,
      global: false,
      hash: "hash",
      majorParameter: "123/webhook-secret",
      scope: "shared",
      sublimitTimeout: 0,
      timeToReset: 1_250,
      url: "https://discord.com/api/v10/webhooks/123/webhook-secret/messages/456",
    });
    const output = debugSpy.mock.calls[0][0] as string;
    expect(output).not.toContain("webhook-secret");
    expect(JSON.parse(output.slice(output.indexOf("{")))).toEqual({
      route: "/webhooks/:id/:token/messages/:id",
      method: "PATCH",
      limit: 5,
      retryAfter: 1_250,
      global: false,
    });
  });

  describe("debug", () => {
    test("メッセージのみでconsole.debugを呼び出す", () => {
      logger.debug("Test debug message");

      expect(debugSpy).toHaveBeenCalledTimes(1);
      const logOutput = debugSpy.mock.calls[0][0] as string;
      expect(logOutput).toContain("[DEBUG]");
      expect(logOutput).toContain("Test debug message");
    });

    test("メタデータ付きでJSON形式で出力する", () => {
      logger.debug("Debug with meta", { key: "value" });

      expect(debugSpy).toHaveBeenCalledTimes(1);
      const logOutput = debugSpy.mock.calls[0][0] as string;
      expect(logOutput).toContain('{"key":"value"}');
    });
  });

  describe("info", () => {
    test("INFOレベルでconsole.infoを呼び出す", () => {
      logger.info("Test info message");

      expect(infoSpy).toHaveBeenCalledTimes(1);
      const logOutput = infoSpy.mock.calls[0][0] as string;
      expect(logOutput).toContain("[INFO]");
      expect(logOutput).toContain("Test info message");
    });
  });

  describe("warn", () => {
    test("WARNレベルでconsole.warnを呼び出す", () => {
      logger.warn("Test warn message");

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const logOutput = warnSpy.mock.calls[0][0] as string;
      expect(logOutput).toContain("[WARN]");
      expect(logOutput).toContain("Test warn message");
    });
  });

  describe("error", () => {
    test("ERRORレベルでconsole.errorを呼び出す", () => {
      logger.error("Test error message");

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const logOutput = errorSpy.mock.calls[0][0] as string;
      expect(logOutput).toContain("[ERROR]");
      expect(logOutput).toContain("Test error message");
    });

    test("Errorオブジェクトをメタデータとして渡せる", () => {
      const error = new Error("Something went wrong");
      logger.error("An error occurred", error);

      expect(errorSpy).toHaveBeenCalledTimes(1);
    });

    test("toJSONを持つErrorをトップレベルで安全にシリアライズする", () => {
      logger.error("Error with custom JSON", new ErrorWithToJson());

      const output = errorSpy.mock.calls[0]?.[0] as string;
      expect(output).toContain("ExpectedConstraintError");
      expect(output).toContain("safe error message");
      expect(output).toContain("E_SECRET");
      expect(output).not.toContain("SECRET-REPLY-TEXT");
    });

    test("toJSONを持つErrorをネストしたメタデータでも安全にシリアライズする", () => {
      logger.error("Nested custom JSON error", { details: { error: new ErrorWithToJson() } });

      const output = errorSpy.mock.calls[0]?.[0] as string;
      expect(output).toContain("ExpectedConstraintError");
      expect(output).toContain("safe error message");
      expect(output).not.toContain("SECRET-REPLY-TEXT");
    });

    test("toJSONを持つErrorをログ値として直接渡しても安全にシリアライズする", () => {
      logger.warn("Direct custom JSON error", new ErrorWithToJson());

      const output = warnSpy.mock.calls[0]?.[0] as string;
      expect(output).toContain("ExpectedConstraintError");
      expect(output).toContain("safe error message");
      expect(output).not.toContain("SECRET-REPLY-TEXT");
    });

    test("Errorのメタデータは安全なフィールドだけをトップレベルとネスト先で出力する", () => {
      const error = new DiscordApiError();
      logger.warn("Warning with error", { error });
      logger.error("Error with nested error", { details: { error } });

      const outputs = [warnSpy.mock.calls[0][0], errorSpy.mock.calls[0][0]] as string[];
      for (const output of outputs) {
        expect(output).toContain("DiscordAPIError");
        expect(output).toContain("invalid form body");
        expect(output).toContain("50035");
        expect(output).toContain("400");
        expect(output).not.toContain("SECRET-REPLY-TEXT");
      }
      expect(outputs.join("\n")).not.toContain("secret stack");
      expect(outputs.join("\n")).not.toContain("secret cause");
      expect(outputs.join("\n")).not.toContain("discord.example.invalid");
      expect(outputs.join("\n")).not.toContain("POST");
    });

    test("Error以外のメタデータはそのままJSON化する", () => {
      logger.error("Structured metadata", { nested: { value: "kept" }, list: [1, 2] });

      const logOutput = errorSpy.mock.calls[0][0] as string;
      expect(logOutput).toContain('{"nested":{"value":"kept"},"list":[1,2]}');
    });
  });

  describe("timestamp format", () => {
    test("ISO 8601形式のタイムスタンプを含む", () => {
      logger.info("Timestamp test");

      const logOutput = infoSpy.mock.calls[0][0] as string;
      const iso8601Regex = /\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z\]/;
      expect(logOutput).toMatch(iso8601Regex);
    });
  });
});
