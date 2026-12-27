import { describe, expect, mock, spyOn, test } from "bun:test";
import type { IReplyRecordRepository } from "../../../src/db/repositories/replyRecord";
import { ReplyRecordService } from "../../../src/services/replyRecordService";

describe("reply-record send/delete funnel", () => {
  test("pending deletion returns the repository result and swallows write failures", async () => {
    const deletePendingWithoutPages = mock(() => true);
    const repository = { deletePendingWithoutPages } as unknown as IReplyRecordRepository;
    const records = new ReplyRecordService(repository);
    expect(await records.deletePendingWithoutPages("trigger")).toBe(true);
    expect(deletePendingWithoutPages).toHaveBeenCalledWith("trigger");
    deletePendingWithoutPages.mockImplementation(() => false);
    expect(await records.deletePendingWithoutPages("trigger")).toBe(false);
    deletePendingWithoutPages.mockImplementation(() => {
      throw new Error("private text");
    });
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await records.deletePendingWithoutPages("trigger")).toBe(false);
      expect(String(log.mock.calls[0]?.[0])).toEndWith(
        '[ERROR] [replyRecord] deletePendingWithoutPages failed {"error":"Error"}',
      );
    } finally {
      log.mockRestore();
    }
  });
});
