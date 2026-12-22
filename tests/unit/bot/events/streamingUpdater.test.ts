import { afterEach, describe, expect, type Mock, mock, setSystemTime, spyOn, test } from "bun:test";
import {
  type APIContainerComponent,
  ComponentType,
  ContainerBuilder,
  DiscordAPIError,
  type Message,
  type MessageCreateOptions,
  type MessageEditOptions,
} from "discord.js";
import {
  ChannelReplyDestination,
  cleanupBotMessagesOnFatalError,
  type DeleteOwnMessage,
  DiscordStreamingUpdater,
  type OnBotMessageSent,
  updateFinalMessages,
  updateStoppedMessages,
} from "../../../../src/bot/events/streamingUpdater";
import type { ServerToolOutcome } from "../../../../src/llm/toolLoop";
import {
  badgeText,
  MAX_TOTAL_CHARS_PER_MESSAGE,
  measureTextBudget,
  STREAMING_LABEL,
  splitTextIntoMessages,
} from "../../../../src/utils/chatContainerBuilder";
import { logger } from "../../../../src/utils/logger";
import {
  type LinkedMessageText,
  linkMessageRefsWithPositions,
} from "../../../../src/utils/messageRefLinks";

function channelUpdater(
  original: Message,
  initial: Message,
  model: string,
  color: number,
  onDelete?: DeleteOwnMessage,
  onSend?: OnBotMessageSent,
  transform?: (text: string) => LinkedMessageText,
): { updater: DiscordStreamingUpdater<Message>; destination: ChannelReplyDestination } {
  const destination = new ChannelReplyDestination(original, [initial], onDelete, onSend);
  return {
    updater: new DiscordStreamingUpdater(destination, model, color, transform),
    destination,
  };
}

/** 手動で resolve タイミングを制御できる Promise。 */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function componentsOf(
  payload: MessageCreateOptions | MessageEditOptions,
): APIContainerComponent["components"] {
  const container = payload.components?.[0];
  if (!(container instanceof ContainerBuilder)) throw new Error("expected a ContainerBuilder");
  return container.toJSON().components;
}

describe("DiscordStreamingUpdater — server tool progress", () => {
  function fixture(editImplementation: () => Promise<void> = async () => {}): {
    updater: DiscordStreamingUpdater<Message>;
    edit: ReturnType<typeof mock>;
    /** The text beside the stop button after the latest edit. */
    label: () => string;
    body: () => unknown;
  } {
    const edit = mock(editImplementation);
    const initial = { id: "bot-1", edit } as unknown as Message;
    const original = { id: "trigger", channel: {} } as unknown as Message;
    const { updater } = channelUpdater(original, initial, "Model", 0);
    const components = (): APIContainerComponent["components"] =>
      componentsOf(edit.mock.calls.at(-1)?.at(0) as unknown as MessageEditOptions);
    return {
      updater,
      edit,
      label: () => {
        const section = components().at(-1);
        if (section?.type !== ComponentType.Section) throw new Error("no stop button section");
        return section.components[0].content;
      },
      body: () => components()[1],
    };
  }

  test("shows a run while it is running and how it ended, beside the stop button", async () => {
    const { updater, label } = fixture();
    updater.beginTurn();
    await updater.beginServerToolBlock("0:1", "openrouter:shell");
    expect(label()).toBe(`${STREAMING_LABEL}\n-# コード実行 1: 実行中`);
    await updater.endServerToolBlock("0:1", "openrouter:shell", {
      kind: "shell",
      commands: 3,
      failed: 1,
    });
    expect(label()).toBe(`${STREAMING_LABEL}\n-# コード実行 1: 完了（3 コマンド、うち失敗 1）`);
  });

  test.each<[ServerToolOutcome, string]>([
    [{ kind: "shell", commands: 2, failed: 0 }, "完了（2 コマンド）"],
    [{ kind: "aborted" }, "中断されました"],
    [{ kind: "sandbox-failed" }, "サンドボックスで失敗しました"],
    [{ kind: "unreadable" }, "実行結果を表示できませんでした"],
  ])("words %j as %s", async (outcome, expected) => {
    const { updater, label } = fixture();
    await updater.beginServerToolBlock("0:0", "openrouter:shell");
    await updater.endServerToolBlock("0:0", "openrouter:shell", outcome);
    expect(label()).toBe(`${STREAMING_LABEL}\n-# コード実行 1: ${expected}`);
  });

  test("a run that ends after the final rendering started writes nothing", async () => {
    const { updater, edit } = fixture();
    await updater.beginServerToolBlock("0:0", "openrouter:shell");
    const before = edit.mock.calls.length;
    updater.markFinalized();
    await updater.endServerToolBlock("0:0", "openrouter:shell", { kind: "aborted" });
    expect(edit.mock.calls).toHaveLength(before);
  });

  test("keeps runs of one response apart by key and shows the latest three", async () => {
    const { updater, label } = fixture();
    for (const key of ["0:0", "0:2", "1:0", "1:2"]) {
      await updater.beginServerToolBlock(key, "openrouter:shell");
    }
    await updater.endServerToolBlock("0:2", "openrouter:shell", {
      kind: "shell",
      commands: 1,
      failed: 0,
    });
    expect(label().split("\n")).toEqual([
      STREAMING_LABEL,
      "-# コード実行 2: 完了（1 コマンド）",
      "-# コード実行 3: 実行中",
      "-# コード実行 4: 実行中",
    ]);
  });

  test("leaves the answer text alone and shows nothing for other server tools", async () => {
    const { updater, edit, body } = fixture();
    await updater.beginServerToolBlock("0:0", "openrouter:web_search");
    await updater.endServerToolBlock("0:0", "openrouter:web_search", { kind: "finished" });
    expect(edit).not.toHaveBeenCalled();
    await updater.stageContent("answer");
    await updater.beginServerToolBlock("0:1", "openrouter:shell");
    expect(updater.text).toBe("answer");
    expect(body()).toMatchObject({ content: "answer" });
  });

  test("draws a change that arrives while another update is running", async () => {
    const gate = deferred<void>();
    const { updater, edit, label } = fixture(() => gate.promise);
    const begun = updater.beginServerToolBlock("0:0", "openrouter:shell");
    await Promise.resolve();
    const ended = updater.endServerToolBlock("0:0", "openrouter:shell", { kind: "aborted" });
    gate.resolve();
    await Promise.all([begun, ended]);
    expect(edit).toHaveBeenCalledTimes(2);
    expect(label()).toContain("中断されました");
  });

  test.each([
    ["fills its page", 0],
    ["has fewer than 200 characters for the next page", 150],
    ["has a page of text that is not drawn yet", 1_000],
  ])("a run never adds a page when the answer %s", async (_label, overflow) => {
    const page = MAX_TOTAL_CHARS_PER_MESSAGE - badgeText("Model").length - STREAMING_LABEL.length;
    const edit = mock(async (_payload: MessageEditOptions) => {});
    const send = mock(async (_payload: MessageCreateOptions) => ({ id: "bot-2" }) as Message);
    const { updater } = channelUpdater(
      { id: "trigger", channel: { send } } as unknown as Message,
      { id: "bot-1", edit } as unknown as Message,
      "Model",
      0,
    );
    await updater.stageContent("a".repeat(page + overflow));
    await updater.beginServerToolBlock("1:0", "openrouter:shell");
    await updater.endServerToolBlock("1:0", "openrouter:shell", { kind: "aborted" });
    expect(send).not.toHaveBeenCalled();
    const drawn = componentsOf(edit.mock.calls.at(-1)?.[0] as MessageEditOptions);
    expect(drawn[1]).toMatchObject({ content: "a".repeat(page) });
    const section = drawn.at(-1);
    if (section?.type !== ComponentType.Section) throw new Error("no stop button section");
    expect(section.components[0].content).toBe(STREAMING_LABEL);
  });

  test("writes nothing once the final message is being drawn", async () => {
    const { updater, edit } = fixture();
    updater.markFinalized();
    await updater.beginServerToolBlock("0:0", "openrouter:shell");
    expect(edit).not.toHaveBeenCalled();
  });
});

describe("DiscordStreamingUpdater — page boundaries", () => {
  afterEach(() => setSystemTime());

  const pageSize = MAX_TOTAL_CHARS_PER_MESSAGE - badgeText("Model").length - STREAMING_LABEL.length;

  test("waits for 200 overflow characters and preserves the previous page when moving the stop button", async () => {
    setSystemTime(new Date(2020, 0, 1));
    const edit = mock(async (_payload: MessageEditOptions) => {});
    const initialMessage = { id: "bot-1", edit } as unknown as Message;
    const nextEdit = mock(async (_payload: MessageEditOptions) => {});
    const nextMessage = { id: "bot-2", edit: nextEdit } as unknown as Message;
    const send = mock(async (_payload: MessageCreateOptions) => nextMessage);
    const originalMessage = { id: "trigger", channel: { send } } as unknown as Message;
    const { updater } = channelUpdater(originalMessage, initialMessage, "Model", 0);
    const firstBody = `${"a".repeat(3700)}\n`;
    const overflow = "b".repeat(199);

    setSystemTime(Date.now() + 2100);
    await updater.stageContent(firstBody + overflow);
    const before = componentsOf(edit.mock.calls[0][0]);
    expect(before[1]).toMatchObject({ type: ComponentType.TextDisplay, content: firstBody });
    expect(before.at(-1)?.type).toBe(ComponentType.Section);
    expect(send).not.toHaveBeenCalled();

    setSystemTime(Date.now() + 2100);
    await updater.stageContent(`${firstBody}${overflow}c`);
    expect(send).toHaveBeenCalledTimes(1);
    const previousPage = componentsOf(edit.mock.calls[1][0]);
    expect(previousPage).toEqual(before.slice(0, 2));
    const newPage = componentsOf(send.mock.calls[0][0]);
    expect(newPage[0]).toMatchObject({ type: ComponentType.TextDisplay, content: `${overflow}c` });
    expect(newPage.at(-1)?.type).toBe(ComponentType.Section);

    setSystemTime(Date.now() + 2100);
    await updater.stageContent(`${firstBody}${overflow}cd`);
    expect(edit).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
    expect(componentsOf(nextEdit.mock.calls[0][0])[0]).toMatchObject({
      type: ComponentType.TextDisplay,
      content: `${overflow}cd`,
    });
  });

  test("keeps a displayed paragraph on its page as the answer starts to overflow", async () => {
    setSystemTime(new Date(2020, 0, 1));
    const edit = mock(async (_payload: MessageEditOptions) => {});
    const initialMessage = { id: "bot-1", edit } as unknown as Message;
    const nextMessage = { id: "bot-2", edit: mock(async () => {}) } as unknown as Message;
    const send = mock(async (_payload: MessageCreateOptions) => nextMessage);
    const originalMessage = { id: "trigger", channel: { send } } as unknown as Message;
    const { updater } = channelUpdater(originalMessage, initialMessage, "Model", 0);
    const firstBody = `${"a".repeat(3700)}\n`;
    const visible = firstBody + "b".repeat(70);
    const filledPage = visible + "b".repeat(pageSize - visible.length);
    const overflow = "c".repeat(199);

    setSystemTime(Date.now() + 2100);
    await updater.stageContent(visible);
    expect(componentsOf(edit.mock.calls[0][0])[1]).toMatchObject({ content: visible });

    setSystemTime(Date.now() + 2100);
    await updater.stageContent(filledPage + overflow[0]);
    expect(componentsOf(edit.mock.calls[1][0])[1]).toMatchObject({ content: filledPage });
    expect(send).not.toHaveBeenCalled();

    setSystemTime(Date.now() + 2100);
    await updater.stageContent(filledPage + overflow);
    expect(componentsOf(edit.mock.calls[2][0])[1]).toMatchObject({ content: filledPage });
    expect(send).not.toHaveBeenCalled();

    setSystemTime(Date.now() + 2100);
    await updater.stageContent(`${filledPage}${overflow}d`);
    const fixed = componentsOf(edit.mock.calls[3][0]);
    expect(fixed[1]).toMatchObject({ content: filledPage });
    expect(fixed.at(-1)?.type).toBe(ComponentType.TextDisplay);
    expect(send).toHaveBeenCalledTimes(1);
    expect(componentsOf(send.mock.calls[0][0])[0]).toMatchObject({ content: `${overflow}d` });

    setSystemTime(Date.now() + 2100);
    await updater.stageContent(`${filledPage}${overflow}de`);
    expect(edit).toHaveBeenCalledTimes(4);
    expect(send).toHaveBeenCalledTimes(1);
    expect(
      splitTextIntoMessages(
        `${filledPage}${overflow}de`,
        measureTextBudget(badgeText("Model")),
        measureTextBudget(STREAMING_LABEL),
      )[0],
    ).toBe(firstBody);
  });

  test("flushes a short overflow on tool commit and resumes with the streaming threshold", async () => {
    setSystemTime(new Date(2020, 0, 1));
    const edit = mock(async (_payload: MessageEditOptions) => {});
    const initialMessage = { id: "bot-1", edit } as unknown as Message;
    const nextEdit = mock(async (_payload: MessageEditOptions) => {});
    const nextMessage = { id: "bot-2", edit: nextEdit } as unknown as Message;
    const send = mock(async (_payload: MessageCreateOptions) => nextMessage);
    const originalMessage = { id: "trigger", channel: { send } } as unknown as Message;
    const { updater } = channelUpdater(originalMessage, initialMessage, "Model", 0);
    const overflow = "b".repeat(30);

    setSystemTime(Date.now() + 2100);
    await updater.stageContent("a".repeat(pageSize) + overflow);
    expect(send).not.toHaveBeenCalled();

    await updater.commitTurn("tool_calls");
    expect(send).toHaveBeenCalledTimes(1);
    expect(componentsOf(send.mock.calls[0][0])[0]).toMatchObject({ content: overflow });
    expect(componentsOf(send.mock.calls[0][0]).at(-1)?.type).toBe(ComponentType.Section);

    updater.beginTurn();
    setSystemTime(Date.now() + 2100);
    // The next turn is joined after a blank line, which takes two characters of the page.
    const nextTurnRoom = pageSize - overflow.length - 2;
    await updater.stageContent("c".repeat(nextTurnRoom + 1));
    expect(send).toHaveBeenCalledTimes(1);
    expect(componentsOf(nextEdit.mock.calls[0][0])[0]).toMatchObject({
      content: `${overflow}\n\n${"c".repeat(nextTurnRoom)}`,
    });
  });

  test("flushes the overflow before tool commit completes when a trailing update is pending", async () => {
    setSystemTime(new Date(2020, 0, 1));
    const firstEdit = deferred<void>();
    const trailingEdit = deferred<void>();
    const trailingStarted = deferred<void>();
    const edit = mock(async (_payload: MessageEditOptions) => {})
      .mockImplementationOnce(() => firstEdit.promise)
      .mockImplementationOnce(() => {
        trailingStarted.resolve();
        return trailingEdit.promise;
      });
    const initialMessage = { id: "bot-1", edit } as unknown as Message;
    const nextMessage = { id: "bot-2" } as unknown as Message;
    const send = mock(async (_payload: MessageCreateOptions) => nextMessage);
    const originalMessage = { id: "trigger", channel: { send } } as unknown as Message;
    const { updater } = channelUpdater(originalMessage, initialMessage, "Model", 0);
    const firstBody = "a".repeat(pageSize);
    const overflow = "b".repeat(30);

    setSystemTime(Date.now() + 2100);
    const staged = updater.stageContent(firstBody);
    await Promise.resolve();
    await updater.stageContent(firstBody + overflow);
    firstEdit.resolve();
    await trailingStarted.promise;

    let committed = false;
    const commit = Promise.resolve(updater.commitTurn("tool_calls")).then(() => {
      committed = true;
    });
    await Promise.resolve();
    expect(committed).toBe(false);
    expect(edit).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();

    trailingEdit.resolve();
    await commit;
    await staged;
    expect(send).toHaveBeenCalledTimes(1);
    expect(componentsOf(send.mock.calls[0][0])[0]).toMatchObject({ content: overflow });
  });

  test("excludes a closing fence consumed at the boundary from the next page's character count", async () => {
    setSystemTime(new Date(2020, 0, 1));
    const initialMessage = { id: "bot-1", edit: mock(async () => {}) } as unknown as Message;
    const nextMessage = { id: "bot-2" } as unknown as Message;
    const send = mock(async (_payload: MessageCreateOptions) => nextMessage);
    const originalMessage = { id: "trigger", channel: { send } } as unknown as Message;
    const { updater } = channelUpdater(originalMessage, initialMessage, "Model", 0);
    const open = "```ts\n";
    const code = "x".repeat(pageSize - open.length - 4);
    const text = `${open}${code}\n\`\`\`\n${"y".repeat(198)}`;

    setSystemTime(Date.now() + 2100);
    await updater.stageContent(text);
    expect(send).not.toHaveBeenCalled();

    setSystemTime(Date.now() + 2100);
    await updater.stageContent(`${text}z`);
    expect(send).toHaveBeenCalledTimes(1);
    expect(componentsOf(send.mock.calls[0][0])[0]).toMatchObject({
      type: ComponentType.TextDisplay,
      content: `\n${"y".repeat(198)}z`,
    });
  });

  test("restores the stop button on the newest page when a later send fails in the same update", async () => {
    setSystemTime(new Date(2020, 0, 1));
    const edit = mock(async () => {});
    const initialMessage = { id: "bot-1", edit } as unknown as Message;
    const nextEdit = mock(async (_payload: MessageEditOptions) => {});
    const nextMessage = { id: "bot-2", edit: nextEdit } as unknown as Message;
    const lastMessage = { id: "bot-3" } as unknown as Message;
    const send = mock(async (_payload: MessageCreateOptions) => lastMessage)
      .mockResolvedValueOnce(nextMessage)
      .mockRejectedValueOnce(new Error("third page failed"));
    const originalMessage = { id: "trigger", channel: { send } } as unknown as Message;
    const { updater, destination } = channelUpdater(originalMessage, initialMessage, "Model", 0);
    const secondBody = "b".repeat(pageSize);
    const text = "a".repeat(pageSize) + secondBody + "c".repeat(200);

    setSystemTime(Date.now() + 2100);
    await updater.stageContent(text);
    expect(send).toHaveBeenCalledTimes(2);
    expect(destination.messages).toEqual([initialMessage, nextMessage]);
    const restored = componentsOf(nextEdit.mock.calls[0][0]);
    expect(restored[0]).toMatchObject({ type: ComponentType.TextDisplay, content: secondBody });
    expect(restored.at(-1)?.type).toBe(ComponentType.Section);

    setSystemTime(Date.now() + 2100);
    await updater.stageContent(`${text}d`);
    expect(edit).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(3);
    expect(destination.messages).toEqual([initialMessage, nextMessage, lastMessage]);
    const thirdPage = componentsOf(send.mock.calls[2][0]);
    expect(thirdPage[0]).toMatchObject({
      type: ComponentType.TextDisplay,
      content: `${"c".repeat(200)}d`,
    });
    expect(thirdPage.at(-1)?.type).toBe(ComponentType.Section);
  });
});

describe("DiscordStreamingUpdater — markFinalized", () => {
  test("transforms full streaming text before splitting, including a ref completed in a later update", async () => {
    setSystemTime(new Date(2020, 0, 1));
    const edits = mock(async (_payload: unknown) => {});
    const initialMessage = { id: "bot-1", edit: edits } as unknown as Message;
    const send = mock(
      async (_payload: unknown) => ({ id: "bot-2", edit: edits }) as unknown as Message,
    );
    const originalMessage = { id: "trigger", channel: { send } } as unknown as Message;
    const link = "[Alice の発言](https://discord.com/channels/guild/channel/message)";
    const transform = (text: string): LinkedMessageText =>
      linkMessageRefsWithPositions(text, (ref) =>
        ref === "m12"
          ? {
              name: "Alice",
              label: "Alice の発言",
              url: "https://discord.com/channels/guild/channel/message",
            }
          : undefined,
      );
    const { updater } = channelUpdater(
      originalMessage,
      initialMessage,
      "Model",
      0,
      undefined,
      undefined,
      transform,
    );
    setSystemTime(Date.now() + 2100);
    await updater.stageContent("[m1");
    expect(JSON.stringify(edits.mock.calls)).toContain("[m1");
    setSystemTime(Date.now() + 2100);
    const raw = `${"あ".repeat(2900)}[m12]`;
    await updater.stageContent(raw);
    expect(updater.text).toBe(raw);
    const payloads = [...edits.mock.calls, ...send.mock.calls];
    expect(payloads.some((call) => JSON.stringify(call[0]).includes(link))).toBe(true);
  });

  afterEach(() => {
    // setSystemTime を書き換えたテストが実時間に戻す
    setSystemTime();
  });

  test(
    "放棄された stageContent の edit が markFinalized 後に resolve しても、" +
      "後続の新規送信は発生せず、以降の stageContent 呼び出しも no-op になる",
    async () => {
      setSystemTime(new Date(2020, 0, 1, 0, 0, 0));

      // 1メッセージの本文予算を超える長さにして、edit(既存message) → send(新規message) の
      // 2段階が発生する状況を作る（messageCreate.test.ts の bigChunk と同じ考え方）。
      const bigChunk = "x".repeat(4000);

      const editDeferred = deferred<void>();
      const initialEdit = mock(() => editDeferred.promise);
      const initialMessage = { id: "bot-1", edit: initialEdit } as unknown as Message;

      const sendMock = mock(() =>
        Promise.resolve({ id: "bot-2", edit: mock(() => Promise.resolve()) } as unknown as Message),
      );
      const originalMessage = {
        id: "trigger-1",
        channel: { id: "chan-1", send: sendMock },
      } as unknown as Message;

      const { updater } = channelUpdater(originalMessage, initialMessage, "Model", 0);

      // STREAM_UPDATE_INTERVAL (2秒) を経過させ、次の stageContent が実際に更新処理へ入るようにする
      setSystemTime(new Date(2020, 0, 1, 0, 0, 2, 100));

      // stageContent は内部で updateStreamingMessages → 既存message の edit を待つ。
      // ここではその edit をまだ resolve させず pending のままにする。
      const stagePromise = updater.stageContent(bigChunk);

      // edit 呼び出しまでイベントループを進める（放棄された callback が生き続けている状態を模す）。
      await Promise.resolve();
      await Promise.resolve();
      expect(initialEdit).toHaveBeenCalledTimes(1);

      // 最終描画に遷移し、以降の書き込みを禁止する。
      updater.markFinalized();

      // 遅延していた edit を今 resolve する（= 放棄された callback が最終描画確定後に完了するケース）。
      editDeferred.resolve();
      await stagePromise;

      // finalized 後は、2通目に相当する新規 send（停止ボタン付きメッセージ増加）が発生しない。
      expect(sendMock).not.toHaveBeenCalled();

      // finalized 後の stageContent 呼び出しは入口で no-op になり、既存 message への追加 edit も行わない。
      initialEdit.mockClear();
      await updater.stageContent(`${bigChunk}more`);
      expect(initialEdit).not.toHaveBeenCalled();
      expect(sendMock).not.toHaveBeenCalled();
    },
  );

  test(
    "send() が開始済みで resolve 前に markFinalized されると、解決後そのメッセージは " +
      "botMessages に加えず best-effort で削除する",
    async () => {
      setSystemTime(new Date(2020, 0, 1, 0, 0, 0));

      // 1メッセージの本文予算を超える長さにして、edit(既存message) → send(新規message) の
      // 2段階が発生する状況を作る。
      const bigChunk = "x".repeat(4000);

      const initialEdit = mock(() => Promise.resolve());
      const initialMessage = { id: "bot-1", edit: initialEdit } as unknown as Message;

      const sendDeferred = deferred<Message>();
      const sendMock = mock(() => sendDeferred.promise);
      const originalMessage = {
        id: "trigger-1",
        channel: { id: "chan-1", send: sendMock },
      } as unknown as Message;

      const deleteOwnMessage = mock(() => Promise.resolve());
      const onBotMessageSent = mock(() => Promise.resolve());
      const { updater, destination } = channelUpdater(
        originalMessage,
        initialMessage,
        "Model",
        0,
        deleteOwnMessage,
        onBotMessageSent,
      );

      setSystemTime(new Date(2020, 0, 1, 0, 0, 2, 100));
      const stagePromise = updater.stageContent(bigChunk);

      // 既存messageのeditが解決し、新規messageのsend()が呼ばれる（かつpendingのまま）ところまで
      // イベントループを進める。
      for (let i = 0; i < 5; i++) {
        await Promise.resolve();
      }
      expect(sendMock).toHaveBeenCalledTimes(1);

      // send() が Discord 側で処理中（＝呼び出し自体は開始済みで取り消せない）のうちに
      // 最終描画へ遷移する。
      updater.markFinalized();

      // send() を今 resolve する（＝開始済みの送信が finalize 後に完了するケース）。
      const deleteMock = mock(() => Promise.resolve());
      const newMessage = { id: "bot-2", delete: deleteMock } as unknown as Message;
      sendDeferred.resolve(newMessage);
      await stagePromise;

      // 解決後に届いたメッセージは botMessages に加わらず、Discord 上からも削除される。
      expect(destination.messages).toEqual([initialMessage]);
      expect(deleteOwnMessage).toHaveBeenCalledWith(newMessage);
      expect(onBotMessageSent).not.toHaveBeenCalled();
    },
  );

  test("追加送信後のmapping失敗でもstreamingのchat pathをrejectしない", async () => {
    setSystemTime(new Date(2020, 0, 1, 0, 0, 0));
    const bigChunk = "x".repeat(4000);
    const initialMessage = {
      id: "bot-1",
      edit: mock(() => Promise.resolve()),
    } as unknown as Message;
    const extraMessage = {
      id: "bot-2",
      edit: mock(() => Promise.resolve()),
    } as unknown as Message;
    const sendMock = mock(() => Promise.resolve(extraMessage));
    const onBotMessageSent = mock(() => Promise.reject(new Error("mapping failure")));
    const originalMessage = {
      id: "trigger-1",
      channel: { id: "chan-1", send: sendMock },
    } as unknown as Message;
    const { updater, destination } = channelUpdater(
      originalMessage,
      initialMessage,
      "Model",
      0,
      mock(() => Promise.resolve()),
      onBotMessageSent,
    );

    setSystemTime(new Date(2020, 0, 1, 0, 0, 2, 100));

    await expect(updater.stageContent(bigChunk)).resolves.toBeUndefined();

    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(onBotMessageSent).toHaveBeenCalledWith(extraMessage);
    expect(destination.messages).toEqual([initialMessage, extraMessage]);
  });

  test(
    "1回目の edit が pending のまま、スロットル間隔経過後に呼んだ2回目の stageContent は " +
      "reconciliation を開始しない（edit/send が並行して走らない）",
    async () => {
      setSystemTime(new Date(2020, 0, 1, 0, 0, 0));

      const editDeferred = deferred<void>();
      const editMock = mock(() => editDeferred.promise);
      const initialMessage = { id: "bot-1", edit: editMock } as unknown as Message;
      const sendMock = mock(() =>
        Promise.resolve({ id: "bot-2", edit: mock() } as unknown as Message),
      );
      const originalMessage = {
        id: "trigger-1",
        channel: { id: "chan-1", send: sendMock },
      } as unknown as Message;

      const { updater } = channelUpdater(originalMessage, initialMessage, "Model", 0);

      setSystemTime(new Date(2020, 0, 1, 0, 0, 2, 100));
      const firstStage = updater.stageContent("first");

      await Promise.resolve();
      await Promise.resolve();
      expect(editMock).toHaveBeenCalledTimes(1);

      // スロットル間隔をさらに経過させても、1本目の reconciliation がまだ pending の間は
      // 2本目を開始しない。
      setSystemTime(new Date(2020, 0, 1, 0, 0, 4, 200));
      await updater.stageContent("second");

      expect(editMock).toHaveBeenCalledTimes(1);
      expect(sendMock).not.toHaveBeenCalled();

      editDeferred.resolve();
      await firstStage;
    },
  );

  test(
    "1本目の edit が pending のまま新しいテキストで stageContent すると、1本目 resolve 後に " +
      "最新テキストで trailing reconciliation が自動的に走る（dirty 分の取りこぼし防止）",
    async () => {
      setSystemTime(new Date(2020, 0, 1, 0, 0, 0));

      const editDeferred = deferred<void>();
      const editMock = mock(() => editDeferred.promise);
      const initialMessage = { id: "bot-1", edit: editMock } as unknown as Message;
      const sendMock = mock(() =>
        Promise.resolve({ id: "bot-2", edit: mock() } as unknown as Message),
      );
      const originalMessage = {
        id: "trigger-1",
        channel: { id: "chan-1", send: sendMock },
      } as unknown as Message;

      const { updater } = channelUpdater(originalMessage, initialMessage, "Model", 0);

      setSystemTime(new Date(2020, 0, 1, 0, 0, 2, 100));
      const firstStage = updater.stageContent("first");

      await Promise.resolve();
      await Promise.resolve();
      expect(editMock).toHaveBeenCalledTimes(1);

      // 1本目の reconciliation がまだ pending のうちに新しいテキストで stageContent する。
      // updateInFlight による再入判定が先に効くため、スロットル間隔を経過させなくても
      // dirty が立つだけで即座に返る（2本目はまだ開始されない）。
      await updater.stageContent("second");
      expect(editMock).toHaveBeenCalledTimes(1);

      // 1本目を resolve すると、dirty により trailing reconciliation が自動的に走り、
      // 最新テキスト（"second"）で再描画される。
      editDeferred.resolve();
      await firstStage;

      expect(editMock).toHaveBeenCalledTimes(2);
      const calls = (editMock as ReturnType<typeof mock>).mock.calls;
      const firstCallPayload = JSON.stringify(calls[0]?.[0]);
      const secondCallPayload = JSON.stringify(calls[1]?.[0]);
      expect(firstCallPayload).toContain("first");
      expect(secondCallPayload).toContain("second");
    },
  );

  test(
    "2つの pending edit をまたいで3回 stage する: 1回目の trailing はスロットルをバイパスするが、" +
      "2周目以降はスロットル未経過だと即時 edit を発生させない",
    async () => {
      setSystemTime(new Date(2020, 0, 1, 0, 0, 0));

      const editDeferreds = [deferred<void>(), deferred<void>()];
      let editCallIndex = 0;
      const editMock = mock(() => {
        const next = editDeferreds[editCallIndex] ?? deferred<void>();
        editCallIndex++;
        return next.promise;
      });
      const initialMessage = { id: "bot-1", edit: editMock } as unknown as Message;
      const sendMock = mock(() =>
        Promise.resolve({ id: "bot-2", edit: mock() } as unknown as Message),
      );
      const originalMessage = {
        id: "trigger-1",
        channel: { id: "chan-1", send: sendMock },
      } as unknown as Message;

      const { updater } = channelUpdater(originalMessage, initialMessage, "Model", 0);

      // 1回目の stage: スロットル間隔を経過させて実際に reconciliation (edit #1) を開始させる。
      setSystemTime(new Date(2020, 0, 1, 0, 0, 2, 100));
      const firstStage = updater.stageContent("first");

      await Promise.resolve();
      await Promise.resolve();
      expect(editMock).toHaveBeenCalledTimes(1);

      // edit #1 が pending のうちに2回目 stage: updateInFlight による再入判定で dirty が立つだけ、
      // 2本目はまだ開始されない。
      await updater.stageContent("second");
      expect(editMock).toHaveBeenCalledTimes(1);

      // edit #1 を resolve する: dirty により「最初の trailing」がスロットル判定を経由せず即座に
      // 走り、edit #2 が発火する（ここまでは1回目のバイパスなので許容される挙動）。
      editDeferreds[0].resolve();
      for (let i = 0; i < 5; i++) {
        await Promise.resolve();
      }
      expect(editMock).toHaveBeenCalledTimes(2);

      // edit #2 が pending のうちに3回目 stage: 同様に dirty が立つだけで即座に返る。
      await updater.stageContent("third");
      expect(editMock).toHaveBeenCalledTimes(2);

      // edit #2 を resolve する: ここは「2周目以降の trailing」にあたるため、
      // STREAM_UPDATE_INTERVAL (2秒) が経過していない限り、3本目の edit は即座には発生しない
      // （dirty を残したままループを抜ける）。
      editDeferreds[1].resolve();
      await firstStage;

      expect(editMock).toHaveBeenCalledTimes(2);
    },
  );

  test(
    "trailing 実行中に到着した dirty が、スロットル経過後の次の通常パスへ残留せず、" +
      "同一内容の重複 edit を発生させない",
    async () => {
      setSystemTime(new Date(2020, 0, 1, 0, 0, 0));

      const editDeferreds = [deferred<void>(), deferred<void>()];
      let editCallIndex = 0;
      const editMock = mock(() => {
        const next = editDeferreds[editCallIndex];
        editCallIndex++;
        // 3回目以降の edit（今回の再現対象であるトレーリング後の通常パス、および
        // バグがあれば発生する重複パス）は即座に解決させ、テスト側での手動制御を不要にする。
        return next ? next.promise : Promise.resolve();
      });
      const initialMessage = { id: "bot-1", edit: editMock } as unknown as Message;
      const sendMock = mock(() =>
        Promise.resolve({ id: "bot-2", edit: mock() } as unknown as Message),
      );
      const originalMessage = {
        id: "trigger-1",
        channel: { id: "chan-1", send: sendMock },
      } as unknown as Message;

      const { updater } = channelUpdater(originalMessage, initialMessage, "Model", 0);

      // 1回目の stage: スロットル間隔を経過させて実際に reconciliation (edit #1, "first") を開始させる。
      setSystemTime(new Date(2020, 0, 1, 0, 0, 2, 100));
      const firstStage = updater.stageContent("first");
      await Promise.resolve();
      await Promise.resolve();
      expect(editMock).toHaveBeenCalledTimes(1);

      // edit #1 が pending のうちに2回目 stage: dirty が立つだけで即座に返る。
      await updater.stageContent("second");
      expect(editMock).toHaveBeenCalledTimes(1);

      // edit #1 を resolve する: dirty により「最初の trailing」がスロットル判定を経由せず
      // 即座に走り、edit #2 ("second") が発火する。
      editDeferreds[0].resolve();
      for (let i = 0; i < 5; i++) {
        await Promise.resolve();
      }
      expect(editMock).toHaveBeenCalledTimes(2);

      // edit #2（trailing パス自体）が pending のうちに3回目 stage: この trailing パス
      // 「実行中」に到着した変更として dirty が立つ（実際の未描画内容）。
      await updater.stageContent("third");
      expect(editMock).toHaveBeenCalledTimes(2);

      // edit #2 を resolve する: これは2周目以降の trailing にあたり、スロットル間隔
      // (2秒) が未経過のため即座には走らず、dirty=true を残したまま reconcile() を抜ける
      // （firstStage が resolve する）。
      editDeferreds[1].resolve();
      await firstStage;
      expect(editMock).toHaveBeenCalledTimes(2);

      // スロットル間隔を経過させてから、通常の stageContent パスをもう1回実行する。
      // このパスは開始時点で `this.text`（既に "fourth"）をそのまま描画するだけで、
      // パス実行中に新たな変更は一切来ない。
      setSystemTime(new Date(2020, 0, 1, 0, 0, 4, 300));
      await updater.stageContent("fourth");

      // edit #3 ("fourth") のみが発生する。修正前は、上で残留した古い dirty=true を
      // このパスが「自分の実行中に来た変更」と誤認し、同一内容 "fourth" のまま
      // スロットルを無視した重複 edit (#4) をもう1回発生させてしまっていた。
      expect(editMock).toHaveBeenCalledTimes(3);
      const calls = (editMock as ReturnType<typeof mock>).mock.calls;
      expect(JSON.stringify(calls[2]?.[0])).toContain("fourth");
    },
  );

  test("markFinalized 後は commitTurn/abortTurn を呼んでも stageContent 経由の書き込みは再開しない", async () => {
    setSystemTime(new Date(2020, 0, 1, 0, 0, 0));

    const editMock = mock(() => Promise.resolve());
    const initialMessage = { id: "bot-1", edit: editMock } as unknown as Message;
    const sendMock = mock(() =>
      Promise.resolve({ id: "bot-2", edit: mock() } as unknown as Message),
    );
    const originalMessage = {
      id: "trigger-1",
      channel: { id: "chan-1", send: sendMock },
    } as unknown as Message;

    const { updater } = channelUpdater(originalMessage, initialMessage, "Model", 0);

    updater.markFinalized();
    updater.beginTurn();
    setSystemTime(new Date(2020, 0, 1, 0, 0, 2, 100));
    await updater.stageContent("hello");
    updater.commitTurn("final");

    expect(editMock).not.toHaveBeenCalled();
    expect(sendMock).not.toHaveBeenCalled();
  });

  test("ツールを挟んだ次のターンの本文は、前のターンの本文と空行で区切る", async () => {
    const initialMessage = {
      id: "bot-1",
      edit: mock(() => Promise.resolve()),
    } as unknown as Message;
    const originalMessage = {
      id: "trigger-1",
      channel: { id: "chan-1", send: mock() },
    } as unknown as Message;

    const { updater } = channelUpdater(originalMessage, initialMessage, "Model", 0);
    updater.beginTurn();
    await updater.stageContent("過去の発言を読みます。");
    await updater.commitTurn("tool_calls");
    updater.beginTurn();
    expect(updater.text).toBe("過去の発言を読みます。");
    await updater.stageContent("### 結果");
    expect(updater.text).toBe("過去の発言を読みます。\n\n### 結果");
    await updater.commitTurn("tool_calls");
    updater.beginTurn();
    await updater.stageContent("\n続き");
    expect(updater.text).toBe("過去の発言を読みます。\n\n### 結果\n\n続き");
  });

  test('空白だけの preamble は commitTurn("tool_calls") で描画されない', async () => {
    const editMock = mock(() => Promise.resolve());
    const initialMessage = { id: "bot-1", edit: editMock } as unknown as Message;
    const originalMessage = {
      id: "trigger-1",
      channel: { id: "chan-1", send: mock() },
    } as unknown as Message;

    const { updater } = channelUpdater(originalMessage, initialMessage, "Model", 0);
    updater.beginTurn();
    await updater.stageContent("\n");
    await updater.commitTurn("tool_calls");

    expect(editMock).not.toHaveBeenCalled();
  });

  test(
    'スロットル間隔内で描画がスキップされた preamble は、commitTurn("tool_calls") で' +
      "スロットルを無視して 1 回描画される",
    async () => {
      setSystemTime(new Date(2020, 0, 1, 0, 0, 0));

      const editMock = mock(() => Promise.resolve());
      const initialMessage = { id: "bot-1", edit: editMock } as unknown as Message;
      const sendMock = mock(() =>
        Promise.resolve({ id: "bot-2", edit: mock() } as unknown as Message),
      );
      const originalMessage = {
        id: "trigger-1",
        channel: { id: "chan-1", send: sendMock },
      } as unknown as Message;

      const { updater } = channelUpdater(originalMessage, initialMessage, "Model", 0);

      // コンストラクタ直後（lastUpdate 初期値からスロットル間隔未経過）に stageContent する:
      // 描画は一切走らず、内部テキストだけが更新される。
      updater.beginTurn();
      await updater.stageContent("preamble");
      expect(editMock).not.toHaveBeenCalled();

      // tool 呼び出しへ遷移: 未描画の preamble があるため、スロットルを無視して 1 回だけ
      // reconciliation が走り、最新テキストが反映される。
      await updater.commitTurn("tool_calls");

      expect(editMock).toHaveBeenCalledTimes(1);
      const calls = (editMock as ReturnType<typeof mock>).mock.calls;
      expect(JSON.stringify(calls[0]?.[0])).toContain("preamble");

      // 既に描画済みの内容に対して commitTurn を重ねて呼んでも、追加の edit は発生しない。
      await updater.commitTurn("tool_calls");
      expect(editMock).toHaveBeenCalledTimes(1);
    },
  );

  test(
    "reconciliation の edit が失敗しても lastRenderedText は更新されず、" +
      '次の commitTurn("tool_calls") で再描画が試行される',
    async () => {
      setSystemTime(new Date(2020, 0, 1, 0, 0, 0));

      let editCallCount = 0;
      const editMock = mock(() => {
        editCallCount++;
        // 1回目の edit は失敗させ、2回目以降は成功させる。
        if (editCallCount === 1) return Promise.reject(new Error("edit failed"));
        return Promise.resolve();
      });
      const initialMessage = { id: "bot-1", edit: editMock } as unknown as Message;
      const sendMock = mock(() =>
        Promise.resolve({ id: "bot-2", edit: mock() } as unknown as Message),
      );
      const originalMessage = {
        id: "trigger-1",
        channel: { id: "chan-1", send: sendMock },
      } as unknown as Message;

      const { updater } = channelUpdater(originalMessage, initialMessage, "Model", 0);

      // スロットル間隔を経過させ、stageContent 自体が reconciliation を起動するようにする。
      setSystemTime(new Date(2020, 0, 1, 0, 0, 2, 100));
      updater.beginTurn();
      await updater.stageContent("preamble");

      // 1本目の edit が失敗している: lastRenderedText は更新されていないはず。
      expect(editMock).toHaveBeenCalledTimes(1);

      // tool 呼び出しへ遷移する。失敗した reconciliation を「描画済み」と誤認していれば
      // ここで追加の edit は発生しないが、正しく未描画として扱われていれば
      // スロットルを無視して再描画が試行される。
      await updater.commitTurn("tool_calls");

      expect(editMock).toHaveBeenCalledTimes(2);
      const calls = (editMock as ReturnType<typeof mock>).mock.calls;
      expect(JSON.stringify(calls[1]?.[0])).toContain("preamble");
    },
  );
});

describe("updateFinalMessages — artifacts", () => {
  const image = { kind: "image" as const, bytes: new Uint8Array([1]), filename: "img_1_1.png" };
  const details = { showDetails: false };

  function apiError(status: number): DiscordAPIError {
    return new DiscordAPIError(
      { code: 50035, message: "Invalid Form Body" },
      50035,
      status,
      "PATCH",
      "https://discord.test",
      { body: { secret: "REQUEST-BODY" }, files: undefined },
    );
  }

  function replyWith(edit: (payload: MessageEditOptions) => Promise<Message>): {
    destination: ChannelReplyDestination;
    edits: MessageEditOptions[];
    send: Mock<() => Promise<Message>>;
  } {
    const edits: MessageEditOptions[] = [];
    const page = {
      id: "page",
      edit: mock(async (payload: MessageEditOptions) => {
        edits.push(payload);
        return edit(payload);
      }),
    } as unknown as Message;
    const send = mock(async () => page);
    const original = { id: "1", channel: { send } } as unknown as Message;
    return { destination: new ChannelReplyDestination(original, [page]), edits, send };
  }

  test("a page Discord refuses is written again without the image and with a warning", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    const { destination, edits } = replyWith(async (payload) => {
      if (payload.files?.length) throw apiError(400);
      return {} as Message;
    });
    await updateFinalMessages(destination, "本文", "model", 0, details, undefined, undefined, {
      artifacts: [image],
    });
    expect(edits).toHaveLength(2);
    expect(JSON.stringify(componentsOf(edits[0] ?? {}))).toContain("attachment://img_1_1.png");
    const rebuilt = JSON.stringify(componentsOf(edits[1] ?? {}));
    expect(rebuilt).toContain("本文");
    expect(rebuilt).toContain("画像を表示できませんでした");
    expect(rebuilt).not.toContain("attachment://");
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("Discord refused a page with files");
    expect(logged).not.toContain("REQUEST-BODY");
    warn.mockRestore();
  });

  test.each([
    ["a server error", () => apiError(500)] as const,
    ["a lost connection", () => new TypeError("socket closed")] as const,
  ])("%s is not retried, because the page may have been written", async (_name, failure) => {
    const error = failure();
    const { destination, edits } = replyWith(async () => {
      throw error;
    });
    await expect(
      updateFinalMessages(destination, "本文", "model", 0, details, undefined, undefined, {
        artifacts: [image],
      }),
    ).rejects.toBe(error);
    expect(edits).toHaveLength(1);
  });

  test("a refusal of a page without artifacts is thrown", async () => {
    const error = apiError(400);
    const { destination, edits } = replyWith(async () => {
      throw error;
    });
    await expect(updateFinalMessages(destination, "本文", "model", 0, details)).rejects.toBe(error);
    expect(edits).toHaveLength(1);
  });

  const mathAnswer = "上\n$$a+b$$\n下 $c$";

  test("the first final edit carries the math images", async () => {
    const { destination, edits } = replyWith(async () => ({}) as Message);
    await updateFinalMessages(destination, mathAnswer, "model", 0, details);
    expect(edits).toHaveLength(1);
    expect(edits[0]?.files).toMatchObject([{ name: "math_1_1.png" }]);
    expect(componentsOf(edits[0] ?? {})).toMatchObject([
      { type: ComponentType.TextDisplay, content: "**Model:** model" },
      { type: ComponentType.TextDisplay, content: "上" },
      {
        type: ComponentType.MediaGallery,
        items: [{ media: { url: "attachment://math_1_1.png" }, description: "a+b" }],
      },
      { type: ComponentType.TextDisplay, content: "下 `c`" },
    ]);
  });

  test("a refused page shows its math as code in place, and only the generated image as a loss", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    const { destination, edits } = replyWith(async (payload) => {
      if (payload.files?.length) throw apiError(403);
      return {} as Message;
    });
    await updateFinalMessages(destination, mathAnswer, "model", 0, details, undefined, undefined, {
      artifacts: [image],
    });
    expect(edits).toHaveLength(2);
    expect(edits[1]?.attachments).toEqual([]);
    expect(componentsOf(edits[1] ?? {})).toMatchObject([
      { content: "**Model:** model" },
      { content: "上\n```tex\na+b\n```\n下 `c`" },
      { content: "-# ⚠️ 画像を表示できませんでした" },
    ]);
    warn.mockRestore();
  });

  test("where files are refused, a long reasoning does not fail the reply", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    const { destination, edits } = replyWith(async (payload) => {
      if (payload.files?.length) throw apiError(403);
      return {} as Message;
    });
    await updateFinalMessages(destination, "本文", "model", 0, details, "考える。".repeat(3000));
    expect(edits).toHaveLength(2);
    expect(edits[0]?.files).toMatchObject([{ name: "reasoning.md" }]);
    const rebuilt = JSON.stringify(componentsOf(edits[1] ?? {}));
    expect(rebuilt).toContain("本文");
    expect(rebuilt).toContain("推論の全文（reasoning.md）を添付できませんでした");
    expect(rebuilt).not.toContain("attachment://");
    warn.mockRestore();
  });

  test("math that cannot be drawn, or not in time, is code in the final reply", async () => {
    const { destination, edits } = replyWith(async () => ({}) as Message);
    const undrawable = "$$\\text{速さ}$$";
    await updateFinalMessages(destination, `${undrawable}\n$$x$$`, "model", 0, details);
    expect(JSON.stringify(componentsOf(edits[0] ?? {}))).toContain("```tex\\n\\\\text{速さ}\\n```");
    expect(edits[0]?.files).toHaveLength(1);

    let time = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => (time += 10_000));
    await updateFinalMessages(destination, "$$x$$", "model", 0, details);
    clock.mockRestore();
    expect(componentsOf(edits[1] ?? {})).toMatchObject([
      { content: "**Model:** model" },
      { content: "```tex\nx\n```" },
    ]);
    expect(edits[1]?.files ?? []).toHaveLength(0);
  });

  test.each([
    [
      "stopped",
      (destination: ChannelReplyDestination, text: string) =>
        updateStoppedMessages(destination, text, "model", 0, 1, 10, "user"),
    ] as const,
    [
      "failed",
      (destination: ChannelReplyDestination, text: string) =>
        cleanupBotMessagesOnFatalError(destination, text, "model", 0),
    ] as const,
  ])("a %s reply shows its math as code and keeps no image", async (_name, rewrite) => {
    const { destination, edits } = replyWith(async () => ({}) as Message);
    await rewrite(destination, `${mathAnswer}\n$$未完`);
    expect(edits).toHaveLength(1);
    expect(edits[0]?.attachments).toEqual([]);
    expect(edits[0]?.files).toBeUndefined();
    expect(componentsOf(edits[0] ?? {})[1]).toMatchObject({
      content: "上\n```tex\na+b\n```\n下 `c`\n$$未完",
    });
  });

  // The TeX fits one page as written, and only its code blocks overflow it.
  const overflowing = `${"w".repeat(3550)}${"\n$$x$$".repeat(20)}`;

  test.each([
    ["one page overflows", overflowing],
    ["several pages overflow", "w".repeat(12_000)],
  ])(
    "the cleanup counts only the pages that exist when every send is refused: %s",
    async (_name, text) => {
      const warn = spyOn(logger, "warn").mockImplementation(() => {});
      const { destination, edits, send } = replyWith(async () => ({}) as Message);
      send.mockRejectedValue(apiError(403));
      expect(await cleanupBotMessagesOnFatalError(destination, text, "model", 0)).toBe(1);
      expect(send).toHaveBeenCalled();
      expect(edits).toHaveLength(1);
      expect(destination.messages).toHaveLength(1);
      warn.mockRestore();
    },
  );

  test("the cleanup counts a page it sent", async () => {
    const { destination } = replyWith(async () => ({}) as Message);
    expect(await cleanupBotMessagesOnFatalError(destination, overflowing, "model", 0)).toBe(2);
  });
});

describe("regenerating into existing pages", () => {
  function existingPages(count: number): {
    pages: Message[];
    shown: MessageEditOptions[][];
    send: ReturnType<typeof mock>;
    original: Message;
  } {
    const shown: MessageEditOptions[][] = Array.from({ length: count }, () => []);
    const pages = shown.map(
      (edits, i) =>
        ({
          id: `page-${i + 1}`,
          edit: mock(async (payload: MessageEditOptions) => {
            edits.push(payload);
          }),
        }) as unknown as Message,
    );
    const send = mock(async () => ({ id: "sent" }));
    return {
      pages,
      shown,
      send,
      original: { id: "42", channel: { send } } as unknown as Message,
    };
  }

  function hasRegenerateButton(payload: MessageEditOptions | undefined): boolean {
    return JSON.stringify(payload ? componentsOf(payload) : []).includes("regenerate_response_42");
  }

  afterEach(() => setSystemTime());

  test("streams into the next existing page instead of sending, and leaves the page before it fixed", async () => {
    setSystemTime(new Date(2020, 0, 1));
    const { pages, shown, send, original } = existingPages(2);
    const destination = new ChannelReplyDestination(original, pages);
    const updater = new DiscordStreamingUpdater(destination, "Model", 0);
    updater.beginTurn();
    setSystemTime(new Date(2020, 0, 1, 0, 0, 3));
    await updater.stageContent("a".repeat(5_000));
    expect(shown.map((edits) => edits.length)).toEqual([1, 1]);
    setSystemTime(new Date(2020, 0, 1, 0, 0, 6));
    await updater.stageContent("a".repeat(5_100));
    expect(shown.map((edits) => edits.length)).toEqual([1, 2]);
    expect(send).not.toHaveBeenCalled();
  });

  test.each([true, false])(
    "the last page of a finished, stopped, or failed reply has the button (latest: %p)",
    async (latest) => {
      const text = "a".repeat(5_000);
      const render: ((destination: ChannelReplyDestination) => Promise<number>)[] = [
        (d) => updateFinalMessages(d, text, "model", 0, { showDetails: false }),
        (d) => updateStoppedMessages(d, text, "model", 0, 1, 5_000, "shutdown"),
        (d) => cleanupBotMessagesOnFatalError(d, text, "model", 0),
      ];
      for (const draw of render) {
        const { pages, shown, original } = existingPages(2);
        const destination = new ChannelReplyDestination(
          original,
          pages,
          undefined,
          undefined,
          () => latest,
        );
        expect(await draw(destination)).toBe(2);
        expect(shown.map((edits) => hasRegenerateButton(edits.at(-1)))).toEqual([false, latest]);
      }
    },
  );

  test("a fatal cleanup counts the pages it wrote, and keeps the rest when it wrote none", async () => {
    const { pages, original } = existingPages(3);
    const fail = async (): Promise<never> => {
      throw new Error("Unknown Message");
    };
    (pages[0].edit as unknown as ReturnType<typeof mock>).mockImplementation(fail);
    const deleted: string[] = [];
    const cleanup = (text: string): Promise<number> =>
      cleanupBotMessagesOnFatalError(
        new ChannelReplyDestination(original, pages, async ({ id }) => {
          deleted.push(id);
        }),
        text,
        "model",
        0,
      );
    expect(await cleanup("短い")).toBe(0);
    expect(deleted).toEqual([]);
    expect(await cleanup("a".repeat(5_000))).toBe(1);
    expect(deleted).toEqual(["page-3"]);
  });
});
