import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { type Attachment, Collection } from "discord.js";
import {
  type AttachmentRejectReason,
  type AudioAvailability,
  describeRejectedAttachments,
  MAX_AUDIO_BYTES,
  MAX_AUDIO_SECONDS,
  MAX_PDF_BYTES,
  MAX_TOTAL_FILE_BYTES,
  MAX_VIDEO_BYTES,
  parseAttachments,
  transcribableAudio,
} from "../../../src/services/attachmentParser";

type AttachmentFixture = {
  id: string;
  name: string;
  url: string;
  contentType: string | null;
  size?: number;
};

const makeCollection = (fixtures: AttachmentFixture[]): Collection<string, Attachment> => {
  const collection = new Collection<string, Attachment>();
  for (const fixture of fixtures) {
    collection.set(fixture.id, {
      name: fixture.name,
      url: fixture.url,
      contentType: fixture.contentType,
      size: fixture.size ?? 1024,
    } as unknown as Attachment);
  }
  return collection;
};

describe("parseAttachments", () => {
  let originalFetch: typeof globalThis.fetch;
  let mockFetch: ReturnType<typeof mock>;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    mockFetch = mock();
    globalThis.fetch = mockFetch as unknown as typeof fetch;
    spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("bounds the body of a component PDF without declared size", async () => {
    const small = {
      id: "1",
      name: "small.pdf",
      url: "https://cdn.example/small.pdf",
      contentType: "application/pdf",
    };
    const large = { ...small, name: "large.pdf", url: "https://cdn.example/large.pdf" };
    mockFetch.mockResolvedValueOnce(new Response("PDF"));
    const cancel = mock(() => {});
    const chunk = new Uint8Array(1024 * 1024);
    mockFetch.mockResolvedValueOnce(
      new Response(new ReadableStream({ pull: (controller) => controller.enqueue(chunk), cancel })),
    );

    const result = await parseAttachments([small, large]);

    expect(result.parts).toEqual([
      {
        type: "file",
        file: { filename: "small.pdf", file_data: "data:application/pdf;base64,UERG" },
      },
    ]);
    expect(result.rejected).toEqual([{ filename: "large.pdf", reason: "FILE_TOO_LARGE" }]);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test("画像のみの場合は image_url part を返す (fetch されない)", async () => {
    const result = await parseAttachments(
      makeCollection([
        {
          id: "1",
          name: "photo.png",
          url: "https://cdn.discord.test/photo.png",
          contentType: "image/png",
        },
      ]),
    );

    expect(result).toEqual({
      parts: [{ type: "image_url", image_url: { url: "https://cdn.discord.test/photo.png" } }],
      hasImage: true,
      hasPdf: false,
      hasVideo: false,
      audio: [],
      rejected: [],
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test("PDF を fetch して base64 data URL に変換し file part を返す", async () => {
    // "PDF" の 3 バイトを base64 化 → "UERG"
    mockFetch.mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () =>
        Promise.resolve(new Uint8Array([0x50, 0x44, 0x46]).buffer satisfies ArrayBuffer),
    });

    const result = await parseAttachments(
      makeCollection([
        {
          id: "1",
          name: "spec.pdf",
          url: "https://cdn.discord.test/spec.pdf",
          contentType: "application/pdf",
        },
      ]),
    );

    expect(mockFetch.mock.calls[0]?.[0]).toBe("https://cdn.discord.test/spec.pdf");
    // 第二引数で AbortSignal (timeout) が渡されることを確認
    const options = mockFetch.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(result).toEqual({
      parts: [
        {
          type: "file",
          file: { filename: "spec.pdf", file_data: "data:application/pdf;base64,UERG" },
        },
      ],
      hasImage: false,
      hasPdf: true,
      hasVideo: false,
      audio: [],
      rejected: [],
    });
  });

  test("PDF fetch が ok=false を返す場合は FETCH_FAILED として rejected に積む", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    });

    const result = await parseAttachments(
      makeCollection([
        {
          id: "1",
          name: "expired.pdf",
          url: "https://cdn.discord.test/expired.pdf",
          contentType: "application/pdf",
        },
      ]),
    );

    expect(result.parts).toEqual([]);
    expect(result.hasPdf).toBe(false);
    expect(result.rejected).toEqual([{ filename: "expired.pdf", reason: "FETCH_FAILED" }]);
  });

  test("PDF サイズが MAX_PDF_BYTES を超える場合は fetch せず FILE_TOO_LARGE で reject", async () => {
    const result = await parseAttachments(
      makeCollection([
        {
          id: "1",
          name: "huge.pdf",
          url: "https://cdn.discord.test/huge.pdf",
          contentType: "application/pdf",
          size: MAX_PDF_BYTES + 1,
        },
      ]),
    );

    expect(result.parts).toEqual([]);
    expect(result.hasPdf).toBe(false);
    expect(result.rejected).toEqual([{ filename: "huge.pdf", reason: "FILE_TOO_LARGE" }]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test("PDF が複数あり合計が MAX_TOTAL_FILE_BYTES を超える場合は超過分のみ FILE_TOO_LARGE で reject", async () => {
    // 1 個目: MAX_PDF_BYTES ぎりぎり (20MB)、通る
    mockFetch.mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () =>
        Promise.resolve(new Uint8Array([0x50, 0x44, 0x46]).buffer satisfies ArrayBuffer),
    });
    // 2 個目: MAX_PDF_BYTES ぎりぎり (20MB)、通る (合計 40MB ちょうど)
    mockFetch.mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () =>
        Promise.resolve(new Uint8Array([0x50, 0x44, 0x46]).buffer satisfies ArrayBuffer),
    });
    // 3 個目: 1MB だが合計を超える → reject

    const result = await parseAttachments(
      makeCollection([
        {
          id: "1",
          name: "first.pdf",
          url: "https://cdn.discord.test/first.pdf",
          contentType: "application/pdf",
          size: MAX_PDF_BYTES,
        },
        {
          id: "2",
          name: "second.pdf",
          url: "https://cdn.discord.test/second.pdf",
          contentType: "application/pdf",
          size: MAX_TOTAL_FILE_BYTES - MAX_PDF_BYTES,
        },
        {
          id: "3",
          name: "third.pdf",
          url: "https://cdn.discord.test/third.pdf",
          contentType: "application/pdf",
          size: 1024 * 1024,
        },
      ]),
    );

    expect(result.parts).toHaveLength(2);
    expect(result.hasPdf).toBe(true);
    expect(result.rejected).toEqual([{ filename: "third.pdf", reason: "FILE_TOO_LARGE" }]);
    // 3 個目は fetch されない（rejected で skip）
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  test("PDF サイズが MAX_PDF_BYTES ちょうどなら通す (境界値)", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () =>
        Promise.resolve(new Uint8Array([0x50, 0x44, 0x46]).buffer satisfies ArrayBuffer),
    });

    const result = await parseAttachments(
      makeCollection([
        {
          id: "1",
          name: "edge.pdf",
          url: "https://cdn.discord.test/edge.pdf",
          contentType: "application/pdf",
          size: MAX_PDF_BYTES,
        },
      ]),
    );

    expect(result.hasPdf).toBe(true);
    expect(result.rejected).toEqual([]);
  });

  test("PDF fetch が throw した場合も FETCH_FAILED として rejected に積む", async () => {
    mockFetch.mockRejectedValueOnce(new Error("network error"));

    const result = await parseAttachments(
      makeCollection([
        {
          id: "1",
          name: "broken.pdf",
          url: "https://cdn.discord.test/broken.pdf",
          contentType: "application/pdf",
        },
      ]),
    );

    expect(result.parts).toEqual([]);
    expect(result.rejected).toEqual([{ filename: "broken.pdf", reason: "FETCH_FAILED" }]);
  });

  test("画像と PDF が混在する場合は PDF だけ fetch する", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () =>
        Promise.resolve(new Uint8Array([0x50, 0x44, 0x46]).buffer satisfies ArrayBuffer),
    });

    const result = await parseAttachments(
      makeCollection([
        {
          id: "1",
          name: "photo.jpg",
          url: "https://cdn.discord.test/photo.jpg",
          contentType: "image/jpeg",
        },
        {
          id: "2",
          name: "doc.pdf",
          url: "https://cdn.discord.test/doc.pdf",
          contentType: "application/pdf",
        },
      ]),
    );

    expect(result.parts).toHaveLength(2);
    expect(result.hasImage).toBe(true);
    expect(result.hasPdf).toBe(true);
    expect(result.rejected).toEqual([]);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0]?.[0]).toBe("https://cdn.discord.test/doc.pdf");
  });

  test("サポート外 MIME は UNSUPPORTED_MIME として rejected に積む", async () => {
    const result = await parseAttachments(
      makeCollection([
        {
          id: "1",
          name: "data.csv",
          url: "https://cdn.discord.test/data.csv",
          contentType: "text/csv",
        },
      ]),
    );

    expect(result.parts).toEqual([]);
    expect(result.hasImage).toBe(false);
    expect(result.hasPdf).toBe(false);
    expect(result.rejected).toEqual([{ filename: "data.csv", reason: "UNSUPPORTED_MIME" }]);
  });

  test("contentType が null の場合は MISSING_MIME として区別される", async () => {
    const result = await parseAttachments(
      makeCollection([
        {
          id: "1",
          name: "unknown.bin",
          url: "https://cdn.discord.test/unknown.bin",
          contentType: null,
        },
      ]),
    );

    expect(result.parts).toEqual([]);
    expect(result.rejected).toEqual([{ filename: "unknown.bin", reason: "MISSING_MIME" }]);
  });

  test("画像と未サポート MIME が混在する場合は画像のみ parts に積み、残りは rejected", async () => {
    const result = await parseAttachments(
      makeCollection([
        {
          id: "1",
          name: "photo.webp",
          url: "https://cdn.discord.test/photo.webp",
          contentType: "image/webp",
        },
        {
          id: "2",
          name: "audio.mp3",
          url: "https://cdn.discord.test/audio.mp3",
          contentType: "audio/mpeg",
        },
      ]),
    );

    expect(result.parts).toEqual([
      { type: "image_url", image_url: { url: "https://cdn.discord.test/photo.webp" } },
    ]);
    expect(result.rejected).toEqual([{ filename: "audio.mp3", reason: "TRANSCRIPTION_DISABLED" }]);
  });

  const voice = {
    id: "1",
    name: "voice-message.ogg",
    url: "https://cdn.discordapp.com/attachments/1/voice-message.ogg",
    contentType: "audio/ogg",
    size: 1024,
    duration: 12,
  };

  test("audio is set aside for transcription without being downloaded", async () => {
    const result = await parseAttachments([voice], "on");
    expect(result).toEqual({
      parts: [],
      hasImage: false,
      hasPdf: false,
      hasVideo: false,
      audio: [voice],
      rejected: [],
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test.each<[string, Partial<typeof voice>, AudioAvailability, AttachmentRejectReason]>([
    ["the setting is off", {}, "disabled", "TRANSCRIPTION_DISABLED"],
    ["the guild is free-only", {}, "free-only", "TRANSCRIPTION_FREE_ONLY"],
    ["it is too long", { duration: MAX_AUDIO_SECONDS + 0.1 }, "on", "AUDIO_TOO_LONG"],
    ["it is too large", { size: MAX_AUDIO_BYTES + 1 }, "on", "AUDIO_TOO_LARGE"],
    ["the API has no such format", { contentType: "audio/midi" }, "on", "UNSUPPORTED_MIME"],
  ])("audio is rejected when %s, and nothing of its message is transcribed", async (...args) => {
    const [, overrides, availability, reason] = args;
    const attachment = { ...voice, ...overrides };
    expect((await parseAttachments([attachment], availability)).rejected).toEqual([
      { filename: voice.name, reason },
    ]);
    expect(transcribableAudio([voice, attachment], availability)).toEqual([]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test("audio is transcribable only when no other attachment is ruled out", () => {
    const image = { ...voice, id: "2", contentType: "image/png" };
    expect(transcribableAudio([voice, image], "on")).toEqual([voice]);
    expect(transcribableAudio([voice, { ...image, contentType: "text/plain" }], "on")).toEqual([]);
    const pdf = { ...voice, id: "3", contentType: "application/pdf", size: MAX_PDF_BYTES };
    expect(transcribableAudio([voice, pdf, pdf], "on")).toEqual([voice]);
    expect(transcribableAudio([voice, pdf, pdf, { ...pdf, size: 1 }], "on")).toEqual([]);
  });

  test("the rejection tells who can turn transcription on, and lists audio only where it is on", () => {
    const rejected = [{ filename: "a.ogg", reason: "TRANSCRIPTION_DISABLED" as const }];
    const off = describeRejectedAttachments(rejected, "disabled");
    expect(off).toContain("管理者が `/config` の「機能」で「音声の文字起こし」を有効にすると");
    expect(off).not.toContain("OGG");
    expect(describeRejectedAttachments(rejected, "on")).toContain("OGG");
  });

  test("空 collection の場合は空の結果を返す", async () => {
    const result = await parseAttachments(makeCollection([]));
    expect(result).toEqual({
      parts: [],
      hasImage: false,
      hasPdf: false,
      hasVideo: false,
      audio: [],
      rejected: [],
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("video attachments", () => {
  const originalFetch = globalThis.fetch;
  const video = {
    id: "1",
    name: "clip.mp4",
    url: "https://cdn.discordapp.com/attachments/1/clip.mp4",
    contentType: "video/mp4",
    size: 3,
  };
  let download: ReturnType<typeof mock>;

  beforeEach(() => {
    download = mock(
      async () =>
        new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "video/mp4" } }),
    );
    globalThis.fetch = download as unknown as typeof fetch;
    spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("a video becomes a base64 data URL", async () => {
    expect(await parseAttachments([video])).toEqual({
      parts: [{ type: "video_url", video_url: { url: "data:video/mp4;base64,AQID" } }],
      hasImage: false,
      hasPdf: false,
      hasVideo: true,
      audio: [],
      rejected: [],
    });
  });

  test("a .mov file is sent under the name OpenRouter lists", async () => {
    download.mockResolvedValueOnce(
      new Response(new Uint8Array([1]), { headers: { "content-type": "video/quicktime" } }),
    );
    const { parts } = await parseAttachments([{ ...video, contentType: "video/quicktime" }]);
    expect(parts).toEqual([
      { type: "video_url", video_url: { url: "data:video/mov;base64,AQ==" } },
    ]);
  });

  test.each<[string, Partial<typeof video>, AttachmentRejectReason]>([
    ["is over the limit", { size: MAX_VIDEO_BYTES + 1 }, "FILE_TOO_LARGE"],
    [
      "has a format OpenRouter does not list",
      { contentType: "video/x-msvideo" },
      "UNSUPPORTED_MIME",
    ],
  ])("a video that %s is refused without a download", async (_name, overrides, reason) => {
    const attachment = { ...video, ...overrides };
    expect((await parseAttachments([attachment])).rejected).toEqual([
      { filename: video.name, reason },
    ]);
    const voice = { ...video, contentType: "audio/ogg" };
    expect(transcribableAudio([voice, attachment], "on")).toEqual([]);
    expect(download).not.toHaveBeenCalled();
  });

  test("a video that cannot be downloaded is refused", async () => {
    download.mockResolvedValueOnce(new Response(null, { status: 404 }));
    const { rejected, hasVideo } = await parseAttachments([video]);
    expect(rejected).toEqual([{ filename: video.name, reason: "FETCH_FAILED" }]);
    expect(hasVideo).toBe(false);
  });

  test("videos and PDFs share the limit of one message", async () => {
    const pdf = { ...video, name: "a.pdf", contentType: "application/pdf", size: MAX_PDF_BYTES };
    const full = { ...video, size: MAX_VIDEO_BYTES };
    const { rejected, parts } = await parseAttachments([pdf, full, { ...video, name: "last.mp4" }]);
    expect(parts.map(({ type }) => type)).toEqual(["file", "video_url"]);
    expect(rejected).toEqual([{ filename: "last.mp4", reason: "FILE_TOO_LARGE" }]);

    const voice = { ...video, contentType: "audio/ogg" };
    expect(transcribableAudio([voice, pdf, full], "on")).toEqual([voice]);
    expect(transcribableAudio([voice, pdf, full, video], "on")).toEqual([]);
  });

  test("a video of unknown size is read only up to what the message has left", async () => {
    const pdf = { ...video, contentType: "application/pdf", size: MAX_PDF_BYTES };
    const { size: _size, ...unknown } = video;
    const nearlyFull = { ...video, size: MAX_VIDEO_BYTES - 2 };
    const { rejected } = await parseAttachments([
      pdf,
      nearlyFull,
      { ...unknown, name: "last.mp4" },
    ]);
    expect(rejected).toEqual([{ filename: "last.mp4", reason: "FILE_TOO_LARGE" }]);
  });
});
