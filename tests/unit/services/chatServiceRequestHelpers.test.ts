import { describe, expect, test } from "bun:test";
import { PDF_PARSER_PLUGIN } from "../../../src/services/attachmentParser";
import { buildChatMessages, buildChatRequest } from "../../../src/services/chatService";
import type { ChatMessageContent } from "../../../src/types";

describe("chat service request helpers", () => {
  test("builds a text-only request without optional fields", () => {
    expect(buildChatRequest("model", { text: "hello" })).toEqual({
      model: "model",
      messages: [{ role: "user", content: "hello" }],
    });
  });

  test("builds a default prompt and attaches the parser for a file", () => {
    const parts = [{ type: "file" as const, file: { filename: "notes.pdf", file_data: "data" } }];

    expect(buildChatMessages({ text: "", parts })).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: "添付された文書を要約してください。" }, ...parts],
      },
    ]);
    expect(buildChatRequest("model", { text: "", parts }).plugins).toEqual([PDF_PARSER_PLUGIN]);
  });

  test("the default prompt names a video, or files in general when kinds are mixed", () => {
    const video = { type: "video_url" as const, video_url: { url: "data" } };
    const image = { type: "image_url" as const, image_url: { url: "data" } };
    const prompt = (parts: ChatMessageContent[]) =>
      buildChatMessages({ text: "", parts }).at(-1)?.content?.[0];
    expect(prompt([video])).toEqual({
      type: "text",
      text: "添付された動画について説明してください。",
    });
    expect(prompt([image, video])).toEqual({
      type: "text",
      text: "添付ファイルについて説明してください。",
    });
  });
});
