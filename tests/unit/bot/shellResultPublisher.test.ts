import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  ComponentType,
  DiscordAPIError,
  type Message,
  type MessageCreateOptions,
} from "discord.js";
import { ReplyDeletion } from "../../../src/bot/replyDeletion";
import {
  buildShellRunContainer,
  deleteShellResults,
  FULL_OUTPUT_FILENAME,
  MAX_ATTACHMENT_TOTAL_BYTES,
  MAX_CONTAINER_FILE_BYTES,
  publishShellResults,
  type ShellPublication,
  selectCandidates,
} from "../../../src/bot/shellResultPublisher";
import type { IReplyResultRepository } from "../../../src/db/repositories/replyResult";
import type { IContainerFileClient } from "../../../src/llm/containerFileClient";
import type {
  ShellCommandOutput,
  ShellFileReference,
  ShellItem,
} from "../../../src/llm/serverTools/shell";
import type { ShellRunRecord } from "../../../src/llm/toolLoop";
import { EmbedColors } from "../../../src/types/embed";
import { SHELL_RUN_COMPONENT_ID } from "../../../src/utils/chatContainerBuilder";
import { logger } from "../../../src/utils/logger";
import { onFakeClock } from "../../helpers/fakeClock";

const CONTAINER = "run_1_abcdef01";
const PNG = Buffer.from("\x89PNG\r\n\x1a\n0000", "latin1");
const JPG = Buffer.from("\xff\xd8\xff0000", "latin1");

function output(change: Partial<ShellCommandOutput> = {}): ShellCommandOutput {
  return { stdout: "", stderr: "", outcome: { type: "exit", exit_code: 0 }, ...change };
}

function fileRef(filename: string): ShellFileReference {
  return {
    type: "container_file_citation",
    container_id: CONTAINER,
    file_id: `cfile_${Buffer.from(filename).toString("base64url")}`,
    filename,
    start_index: 0,
    end_index: 0,
  };
}

function run(
  commands: string[],
  outputs: ShellCommandOutput[],
  files: string[] = [],
): Extract<ShellItem, { output: unknown }> {
  return {
    type: "openrouter:shell",
    status: "completed",
    container_id: CONTAINER,
    action: { commands },
    output: outputs,
    files: files.map(fileRef),
  };
}

function runs(items: ShellItem[], change: Partial<ShellRunRecord> = {}): ShellRunRecord {
  return {
    containerId: CONTAINER,
    items,
    unreadableCount: 0,
    omittedCount: 0,
    aborted: false,
    ...change,
  };
}

function apiError(code: number, status: number): DiscordAPIError {
  return new DiscordAPIError({ code, message: "refused" }, code, status, "POST", "https://x", {});
}

/** What the channel shows, as text and as attachment names. */
class FakeChannel {
  readonly posted: { id: string; payload: MessageCreateOptions }[] = [];
  readonly deleted: string[] = [];
  triggerDeleted = false;
  onSend: (payload: MessageCreateOptions) => void | Promise<void> = () => {};
  readonly send = mock(async (payload: MessageCreateOptions) => {
    await this.onSend(payload);
    const id = `result-${this.posted.length + 1}`;
    this.posted.push({ id, payload });
    return { id };
  });
  readonly messages = {
    fetch: mock(async () => {
      if (this.triggerDeleted) throw apiError(10008, 404);
      return {};
    }),
    delete: mock(async (id: string) => {
      this.deleted.push(id);
    }),
  };

  get texts(): string[] {
    return this.posted.map(({ payload }) => textOf(payload));
  }

  get files(): string[] {
    return this.posted.flatMap(({ payload }) =>
      (payload.files ?? []).map((file) => (file as { name: string }).name),
    );
  }
}

type Json = {
  type: number;
  id?: number;
  content?: string;
  label?: string;
  description?: string;
  expanded?: boolean;
  components?: Json[];
  items?: Json[];
};

function jsonOf(payload: MessageCreateOptions): Json {
  const [component] = (payload.components ?? []) as unknown as { toJSON(): Json }[];
  return component.toJSON();
}

function textOf(payload: MessageCreateOptions): string {
  return (jsonOf(payload).components ?? [])
    .flatMap((child) => child.items?.flatMap(({ components }) => components ?? []) ?? [child])
    .map(({ content }) => content ?? "")
    .join("\n");
}

/** The one item of the Collapsible that is all a run's message holds. */
function runItemOf(item: ShellItem, number = 1): Json {
  const { components } = buildShellRunContainer(item, number).container.toJSON() as Json;
  expect(components).toHaveLength(1);
  expect(components?.[0]).toMatchObject({
    type: ComponentType.Collapsible,
    id: SHELL_RUN_COMPONENT_ID,
  });
  const [shown] = components?.[0].items ?? [];
  expect(shown.components).toHaveLength(1);
  return shown;
}

function shownText(item: ShellItem): string {
  return runItemOf(item).components?.[0].content ?? "";
}

/** The deletion of a message whose reply has no page in the record. */
function onPacket(
  packet: { t: string; d: object },
  results: IReplyResultRepository,
  findChannel: (id: string) => Promise<unknown>,
): Promise<void> {
  return new ReplyDeletion(
    { listPages: () => [] },
    results,
    () => {},
    findChannel as never,
  ).rawPacket(packet);
}

let channel: FakeChannel;
let contents: Record<string, Uint8Array | Error>;
let sizes: Record<string, number>;
let downloads: string[];

const client: IContainerFileClient = {
  async size({ filename }) {
    const content = contents[filename] ?? PNG;
    return sizes[filename] ?? (content instanceof Error ? 1 : content.byteLength);
  },
  async download({ filename }, maxBytes) {
    downloads.push(filename);
    const content = contents[filename] ?? PNG;
    if (content instanceof Error) throw content;
    if (content.byteLength > maxBytes) throw new Error("too large");
    return content;
  },
};

beforeEach(() => {
  channel = new FakeChannel();
  contents = {};
  sizes = {};
  downloads = [];
});

function publish(record: ShellRunRecord, change: Partial<ShellPublication> = {}): Promise<void> {
  return publishShellResults({
    trigger: { id: "trigger", channel } as unknown as Message,
    runs: record,
    completed: true,
    files: client,
    closing: new AbortController().signal,
    ...change,
  });
}

describe("one shell run as a message", () => {
  test.each([
    ["成功", EmbedColors.GREEN, false, run(["cmd"], [output({ stdout: "5050" })])],
    [
      "失敗あり（1 コマンド中 1 件）",
      EmbedColors.RED,
      true,
      run(["cmd"], [output({ outcome: { type: "exit", exit_code: 2 } })]),
    ],
    [
      "タイムアウト（1 コマンド中 1 件）",
      EmbedColors.ORANGE,
      true,
      run(["cmd"], [output({ outcome: { type: "timeout" } })]),
    ],
    ["失敗あり（1 コマンド中 1 件）", EmbedColors.RED, true, run(["cmd"], [])],
    [
      "途中で終わりました",
      EmbedColors.RED,
      true,
      { ...run(["cmd"], [output()]), status: "incomplete" } as ShellItem,
    ],
    [
      "サンドボックスで失敗しました",
      EmbedColors.RED,
      true,
      {
        type: "openrouter:shell",
        status: "failed",
        action: { commands: ["ls"] },
        error: "container limit",
      } as ShellItem,
    ],
  ])(
    "is labelled %s in its color, and only a success starts closed",
    (status, color, expanded, item) => {
      const json = buildShellRunContainer(item, 3).container.toJSON();
      expect(json.accent_color).toBe(color);
      expect(runItemOf(item, 3)).toMatchObject({ label: `コード実行 3: ${status}`, expanded });
    },
  );

  test("a run without commands still has text to show", () => {
    expect(shownText(run([], []))).toBe("-# コマンドの記録がありません");
  });

  test("tells a nonzero exit, a timeout, a missing result, and a sandbox failure apart", () => {
    const text = shownText(
      run(
        ["a", "b", "c", "d"],
        [
          output({ stdout: "ok" }),
          output({ stderr: "bad", outcome: { type: "exit", exit_code: 7 } }),
          output({ outcome: { type: "timeout" } }),
        ],
      ),
    );
    expect(text).toContain("終了コード 7");
    expect(text).toContain("タイムアウトしました");
    expect(text).toContain("結果がありません");
    expect(text).not.toContain("終了コード 0");
    const failed = shownText({
      type: "openrouter:shell",
      status: "failed",
      action: { commands: ["ls"] },
      error: "container limit",
    });
    expect(failed).toContain("container limit");
    expect(failed).toContain("ls");
    expect(failed).toContain("実行されませんでした");
  });

  test("keeps output from closing its code block", () => {
    const hostile = "before\n```\n@everyone\n`````` after";
    const text = shownText(run(["printf '```'"], [output({ stdout: hostile })]));
    // Only the fences the publisher wrote are left: two per block.
    expect(text.match(/`{3,}/gu)).toHaveLength(4);
    expect(text.replaceAll("\u200B", "")).toContain(hostile);
  });

  test.each([
    ["one long output", run(["cmd"], [output({ stdout: "x".repeat(50_000) })])],
    [
      "long Japanese",
      run(["cmd"], [output({ stdout: "漢".repeat(9_000), stderr: "字".repeat(9_000) })]),
    ],
    [
      "many commands",
      run(
        Array.from({ length: 100 }, (_, i) => `echo ${i}`),
        Array.from({ length: 100 }, () => output({ stdout: "y".repeat(400) })),
      ),
    ],
    [
      "short lines",
      run(["cmd"], [output({ stdout: Array.from({ length: 200 }, (_, i) => i).join("\n") })]),
    ],
    ["backticks", run(["cmd"], [output({ stdout: "`".repeat(5_000) })])],
  ])("fits a message and says where the rest is: %s", (_name, item) => {
    const { shortened } = buildShellRunContainer(item, 1);
    const text = shownText(item);
    expect(shortened).toBe(true);
    expect(text.length).toBeLessThanOrEqual(4_000);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(9_000);
    expect(runItemOf(item).description).toContain(FULL_OUTPUT_FILENAME);
    expect(text.match(/```/gu)?.length ?? 0).toBeGreaterThan(0);
    expect((text.match(/`{3,}/gu)?.length ?? 1) % 2).toBe(0);
  });

  test("shows both ends of an output with many lines", () => {
    const stdout = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
    const text = shownText(run(["cmd"], [output({ stdout })]));
    expect(text).toContain("line 0\n");
    expect(text).toContain("line 199");
    expect(text).toContain("180 行省略");
    expect(text.split("\n").length).toBeLessThan(35);
  });

  test.each([
    ["one character a line", Array.from({ length: 5_000 }, () => "x").join("\n")],
    ["long lines at the end", `${"a\n".repeat(300)}${"z".repeat(3_000)}`],
    ["long lines at the start", `${"z".repeat(3_000)}${"\na".repeat(300)}`],
    ["few lines, one long", `${"b\n".repeat(15)}${"y".repeat(9_000)}\nend`],
  ])("keeps to twenty lines when it also cuts by length: %s", (_name, stdout) => {
    // Three outputs, so that the shorter limits are tried as well.
    for (const outputs of [1, 3]) {
      const item = run(
        Array.from({ length: outputs }, () => "cmd"),
        Array.from({ length: outputs }, () => output({ stdout, stderr: stdout })),
      );
      // Every second part is what stands between an opening and a closing fence.
      const blocks = shownText(item)
        .split(/^```(?:sh)?$/mu)
        .filter((_part, index) => index % 2 === 1)
        .map((block) => block.slice(1, -1).split("\n").length);
      expect(blocks.length).toBeGreaterThan(1);
      // Twenty lines and the one that says what is left out.
      expect(Math.max(...blocks)).toBeLessThanOrEqual(21);
      expect(Math.max(...blocks)).toBeGreaterThan(1);
    }
  });

  test("a call that lists tens of thousands of commands is shown without holding up the bot", () => {
    const commands = Array.from({ length: 100_000 }, () => "a");
    const text = shownText(run(commands, []));
    expect(text.length).toBeLessThanOrEqual(3_800);
    expect(text).toMatch(/-# ほか \d+ コマンド/);
  }, 2_000);

  test("offers no file for output that is shown whole", () => {
    const item = run(["cmd"], [output({ stdout: "5050" })]);
    expect(buildShellRunContainer(item, 1).shortened).toBe(false);
    expect(runItemOf(item).description).toBeUndefined();
  });
});

describe("publishing shell runs", () => {
  test("posts each run in order, then the files, without mentions", async () => {
    contents["out/data.csv"] = Buffer.from("a,b");
    await publish(
      runs([
        run(["first"], [output({ stdout: "@everyone" })], ["out/data.csv"]),
        run(["second"], [output()], ["out/plot.png"]),
      ]),
    );
    expect(channel.posted).toHaveLength(3);
    expect(channel.texts[0]).toContain("first");
    expect(channel.texts[1]).toContain("second");
    expect(channel.files).toEqual(["plot.png", "data.csv"]);
    const parts = jsonOf(channel.posted[2].payload).components?.map(({ type }) => type);
    expect(parts).toEqual([
      ComponentType.TextDisplay,
      ComponentType.MediaGallery,
      ComponentType.File,
    ]);
    for (const { payload } of channel.posted)
      expect(payload.allowedMentions).toEqual({ parse: [] });
  });

  test("attaches the whole output of a shortened run ahead of the generated files", async () => {
    const stdout = `start\n${"```".repeat(2_000)}\nend`;
    let attached = "";
    channel.onSend = ({ files }) => {
      const file = files?.[0] as { name: string; attachment: Buffer } | undefined;
      if (file?.name === FULL_OUTPUT_FILENAME) attached = file.attachment.toString("utf8");
    };
    await publish(runs([run(["cat x"], [output({ stdout })], ["shell-output.txt"])]));
    expect(channel.files).toEqual([FULL_OUTPUT_FILENAME, "shell-output_2.txt"]);
    expect(attached).toContain(stdout);
    expect(attached).toContain("cat x");
  });

  test("does not say that a command which never ran exited with 0", async () => {
    let attached = "";
    channel.onSend = ({ files }) => {
      const file = files?.[0] as { attachment: Buffer } | undefined;
      if (file) attached = file.attachment.toString("utf8");
    };
    const failed: ShellItem = {
      type: "openrouter:shell",
      status: "failed",
      action: { commands: [`echo ${"x".repeat(3_000)}`] },
      error: "container limit",
    };
    await publish(runs([failed]));
    expect(attached).toContain("--- 結果: 実行されませんでした ---");
    expect(attached).toContain("container limit");
    expect(attached).not.toContain("終了コード 0");
  });

  test("shows an image only when its content is what its name says", async () => {
    contents["a.png"] = JPG;
    contents["b.jpeg"] = JPG;
    contents["c.svg"] = Buffer.from("<svg/>");
    await publish(runs([run(["x"], [output()], ["a.png", "b.jpeg", "c.svg"])]));
    const [, gallery, ...files] = jsonOf(channel.posted[1].payload).components ?? [];
    expect(gallery.items).toHaveLength(1);
    expect(JSON.stringify(gallery)).toContain("b.jpeg");
    expect(files.map(({ type }) => type)).toEqual([ComponentType.File, ComponentType.File]);
  });

  test("gives every attachment a distinct ASCII name", async () => {
    await publish(
      runs([
        run(["x"], [output()], ["a/図 1.csv", "b/図 1.csv", "c/r.csv", "d/R.csv", "e/日本.txt"]),
      ]),
    );
    expect(new Set(channel.files.map((name) => name.toLowerCase())).size).toBe(5);
    for (const name of channel.files) expect(name).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u);
  });

  test("makes a safe name of one that starts or ends with dots", async () => {
    const names = ["..data.csv", "out/..csv", "a/...", "b/..plan", "report.", "../../x..y.txt"];
    await publish(runs([run(["x"], [output()], names)]));
    expect(channel.files).toEqual(["data.csv", "csv", "file", "plan", "report", "x.y.txt"]);
  });

  test("stops at ten attachments and counts what is left out", async () => {
    const names = Array.from({ length: 13 }, (_, i) => `f${i}.csv`);
    await publish(runs([run(["x"], [output()], names)]));
    expect(channel.files).toHaveLength(10);
    expect(downloads).toHaveLength(10);
    expect(channel.texts.at(-1)).toContain("ファイル 3 件は表示していません");
  });

  test("does not download what the reported size already rules out", async () => {
    sizes["big.bin"] = MAX_CONTAINER_FILE_BYTES + 1;
    sizes["empty.txt"] = 0;
    await publish(runs([run(["x"], [output()], ["big.bin", "empty.txt", "ok.csv"])]));
    expect(downloads).toEqual(["ok.csv"]);
    expect(channel.texts.at(-1)).toContain("ファイル 1 件は表示していません");
    expect(channel.texts.at(-1)).toContain("`empty.txt` は空のファイルです");
  });

  test("lists empty files instead of attaching them, even one emptied since its size was read", async () => {
    const names = Array.from({ length: 7 }, (_, i) => `e${i}.txt`);
    for (const name of names) contents[name] = new Uint8Array();
    sizes["e0.txt"] = 5;
    await publish(runs([run(["x"], [output()], [...names, "ok.csv"])]));
    expect(channel.files).toEqual(["ok.csv"]);
    expect(channel.texts.at(-1)).toContain("`e0.txt` は空のファイルです");
    expect(channel.texts.at(-1)).toContain("ほか 2 件も空のファイルです");
  });

  test("counts the bytes it read against the total, not the reported size", async () => {
    const big = new Uint8Array(MAX_CONTAINER_FILE_BYTES);
    for (const name of ["a.bin", "b.bin", "c.bin"]) {
      contents[name] = big;
      sizes[name] = 1;
    }
    let bytes = 0;
    channel.onSend = ({ files }) => {
      for (const file of files ?? []) bytes += (file as { attachment: Buffer }).attachment.length;
    };
    await publish(runs([run(["x"], [output()], ["a.bin", "b.bin", "c.bin"])]));
    expect(bytes).toBe(MAX_CONTAINER_FILE_BYTES * 2);
    expect(bytes).toBeLessThanOrEqual(MAX_ATTACHMENT_TOTAL_BYTES);
    expect(channel.texts.at(-1)).toContain("`c.bin` の取得に失敗しました");
  });

  test("names a file it could not read and shows the others", async () => {
    contents["bad`\n@everyone.csv"] = new Error("HTTP 404");
    await publish(runs([run(["x"], [output()], ["bad`\n@everyone.csv", "ok.csv"])]));
    expect(channel.files).toEqual(["ok.csv"]);
    expect(channel.texts.at(-1)).toContain("`bad @everyone.csv` の取得に失敗しました");
  });

  test("gives up on one slow file without losing the next", async () => {
    const slow: IContainerFileClient = {
      ...client,
      size: (file, signal) =>
        file.filename === "slow.csv"
          ? new Promise((_, reject) =>
              signal.addEventListener("abort", () => reject(signal.reason)),
            )
          : client.size(file, signal),
    };
    await onFakeClock(() =>
      publish(runs([run(["x"], [output()], ["slow.csv", "ok.csv"])]), {
        files: slow,
        fileDeadlineMs: 20,
      }),
    );
    expect(channel.files).toEqual(["ok.csv"]);
    expect(channel.texts.at(-1)).toContain("`slow.csv` の取得に失敗しました");
  });

  test("reports runs it could not check, and withholds every file", async () => {
    const record = runs([run(["x"], [output()], ["a.csv"])], { unreadableCount: 2 });
    await publish(record);
    expect(downloads).toEqual([]);
    expect(channel.texts.at(-1)).toContain(
      "2 件の実行結果を確認できなかったため、生成されたファイルは表示しません",
    );
  });

  test("still shows files when a run was only too large to keep", async () => {
    await publish(runs([run(["x"], [output()], ["a.csv"])], { omittedCount: 1 }));
    expect(channel.files).toEqual(["a.csv"]);
    expect(channel.texts.at(-1)).toContain("1 件の実行結果は大きすぎるため表示できません");
  });

  test.each([
    { completed: false, aborted: false },
    { completed: true, aborted: true },
  ])("shows commands and output but no files: %j", async ({ completed, aborted }) => {
    const long = output({ stdout: "z".repeat(9_000) });
    await publish(runs([run(["x"], [long], ["a.csv"])], { aborted }), { completed });
    expect(downloads).toEqual([]);
    expect(channel.files).toEqual([FULL_OUTPUT_FILENAME]);
  });
});

describe("ending a publication early", () => {
  const three = [1, 2, 3].map((n) => run([`cmd ${n}`], [output()], [`f${n}.csv`]));

  test("stops at the deadline, keeps what was sent, and says so", async () => {
    channel.onSend = () => Bun.sleep(30);
    await onFakeClock(() => publish(runs(three), { deadlineMs: 45 }));
    expect(channel.texts[0]).toContain("cmd 1");
    // Two sends of 30 ms start before the deadline, and the notice follows it.
    expect(channel.posted).toHaveLength(3);
    expect(channel.texts.at(-1)).toContain("表示を打ち切りました");
    expect(channel.files).toEqual([]);
    expect(channel.deleted).toEqual([]);
  });

  test("the deadline also ends a file download", async () => {
    const stuck: IContainerFileClient = {
      ...client,
      size: (_file, signal) =>
        new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    };
    await onFakeClock(() => publish(runs(three.slice(0, 1)), { files: stuck, deadlineMs: 30 }));
    expect(channel.texts.at(-1)).toContain("表示を打ち切りました");
    expect(channel.texts.at(-1)).not.toContain("取得に失敗");
  });

  test.each([1, 2, 3, 4])("removes everything when the message goes during send %d", async (n) => {
    channel.onSend = () => {
      if (channel.posted.length === n - 1) channel.triggerDeleted = true;
    };
    await publish(runs(three));
    expect(channel.posted).toHaveLength(n);
    expect(channel.deleted).toEqual(channel.posted.map(({ id }) => id));
  });

  test.each([
    ["the first message", 0],
    ["a later one", 2],
  ])("sends nothing more once the message cannot be read before %s", async (_name, before) => {
    channel.messages.fetch = mock(async () => {
      if (channel.posted.length >= before) throw apiError(50001, 403);
      return {};
    });
    await publish(runs(three));
    expect(channel.posted).toHaveLength(before);
    expect(channel.deleted).toEqual([]);
  });

  const deletionEvent = (): Promise<void> =>
    deleteShellResults(
      "trigger",
      { append: () => true, list: () => [] },
      () => channel.messages as never,
    );

  test.each([1, 4])(
    "the event of the deletion during send %d ends it, whatever a lookup says",
    async (n) => {
      channel.onSend = async () => {
        if (channel.posted.length === n - 1) await deletionEvent();
      };
      await publish(runs(three));
      expect(channel.posted).toHaveLength(n);
      expect(channel.deleted).toEqual(channel.posted.map(({ id }) => id));
    },
  );

  test("the event of the deletion during a lookup keeps the next message back", async () => {
    channel.messages.fetch = mock(async () => {
      await deletionEvent();
      return {};
    });
    await publish(runs(three));
    expect(channel.posted).toEqual([]);
  });

  test("a bulk deletion ends it while another message's results are still being deleted", async () => {
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const results = {
      append: (): boolean => true,
      list: (id: string): string[] => (id === "first" ? ["old"] : []),
    };
    let deletion: Promise<void> | undefined;
    channel.onSend = async () => {
      deletion ??= onPacket(
        { t: "MESSAGE_DELETE_BULK", d: { channel_id: "c", ids: ["first", "trigger"] } },
        results,
        async () => {
          await held;
          return null;
        },
      );
    };
    await publish(runs(three));
    expect(channel.posted).toHaveLength(1);
    release();
    await deletion;
  });

  const stuckClient = (onSize: () => void): IContainerFileClient => ({
    ...client,
    size: (_file, signal) => {
      const aborted = new Promise<number>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason)),
      );
      onSize();
      return aborted;
    },
  });

  test("sends nothing more once the bot is shutting down, and deletes nothing", async () => {
    const closing = new AbortController();
    channel.onSend = () => closing.abort();
    await publish(runs(three), { closing: closing.signal });
    expect(channel.posted).toHaveLength(1);
    expect(channel.deleted).toEqual([]);
  });

  test("a shutdown ends a lookup, and nothing is sent after it", async () => {
    const closing = new AbortController();
    channel.messages.fetch = mock(() => {
      closing.abort();
      return new Promise<object>(() => {});
    });
    await publish(runs(three), { closing: closing.signal });
    expect(channel.posted).toEqual([]);
  });

  test("a shutdown ends a file download without a notice", async () => {
    const closing = new AbortController();
    await publish(runs(three.slice(0, 1)), {
      files: stuckClient(() => closing.abort()),
      closing: closing.signal,
    });
    expect(channel.posted).toHaveLength(1);
  });

  test("attaches nothing when the deadline passes during the last lookup", async () => {
    channel.messages.fetch = mock(async () => {
      if (channel.posted.length === 1) await Bun.sleep(60);
      return {};
    });
    await onFakeClock(() => publish(runs(three.slice(0, 1)), { deadlineMs: 40 }));
    expect(channel.files).toEqual([]);
    expect(channel.texts.at(-1)).toContain("表示を打ち切りました");
  });

  test("does not claim to be cut short when the deadline passes after everything was sent", async () => {
    channel.onSend = () => Bun.sleep(30);
    await onFakeClock(() => publish(runs([run(["x"], [output()])]), { deadlineMs: 10 }));
    expect(channel.posted).toHaveLength(1);
  });

  test("says so when Discord refuses the attachments", async () => {
    channel.onSend = ({ files }) => {
      if (files) throw apiError(50013, 403);
    };
    await publish(runs(three));
    expect(channel.posted).toHaveLength(4);
    expect(channel.texts.at(-1)).toContain("ファイルを添付できませんでした");
  });

  test("a shutdown while Discord refuses the attachments keeps the notice back", async () => {
    const closing = new AbortController();
    channel.onSend = ({ files }) => {
      if (!files) return;
      closing.abort();
      throw apiError(50013, 403);
    };
    await publish(runs(three), { closing: closing.signal });
    expect(channel.posted).toHaveLength(3);
  });

  test("each message carries a nonce of its own, so that a repeated request creates no second one", async () => {
    await publish(runs(three));
    const nonces = channel.posted.map(({ payload }) => payload.nonce);
    expect(channel.posted.every(({ payload }) => payload.enforceNonce)).toBe(true);
    expect(nonces.every((nonce) => typeof nonce === "string" && nonce.length <= 25)).toBe(true);
    expect(new Set(nonces).size).toBe(channel.posted.length);
  });

  test("never rejects", async () => {
    channel.onSend = () => {
      throw new Error("network");
    };
    expect(await publish(runs(three))).toBeUndefined();
    expect(channel.send).toHaveBeenCalledTimes(1);
  });
});

describe("the messages of a publication", () => {
  test("are recorded as they are sent and deleted with their trigger", async () => {
    const recorded: string[] = [];
    const results = {
      append: (trigger: string, id: string): boolean => {
        expect(trigger).toBe("trigger");
        recorded.push(id);
        return true;
      },
      list: (_trigger: string, _kind: string): string[] => recorded,
    };
    await publish(runs([run(["x"], [output()], ["a.csv"])]), { results });
    expect(recorded).toEqual(["result-1", "result-2"]);
    channel.messages.delete.mockImplementationOnce(async () => {
      throw apiError(10008, 404);
    });
    const find = mock(async (_id: string) => ({
      isTextBased: () => true,
      messages: channel.messages,
    }));
    const deletion = (d: object, t = "MESSAGE_DELETE"): Promise<void> =>
      onPacket({ t, d: { channel_id: "thread", ...d } }, results, find);
    results.list = (trigger, kind) => (trigger === "trigger" && kind === "shell" ? recorded : []);
    await deletion({ id: "trigger" }, "MESSAGE_CREATE");
    await deletion({ id: "other" });
    expect(find).not.toHaveBeenCalled();
    await deletion({ id: "trigger" });
    expect(find.mock.calls).toEqual([["thread"]] as never);
    expect(channel.messages.delete).toHaveBeenCalledTimes(2);
    await deletion({ ids: ["other", "trigger"] }, "MESSAGE_DELETE_BULK");
    expect(channel.messages.delete).toHaveBeenCalledTimes(4);
  });

  const locked = (): never => {
    throw new Error("database is locked");
  };

  test.each([
    ["the database fails", locked],
    ["the reply has no record", (): boolean => false],
  ])("are deleted at once and end the publication when %s", async (_name, append) => {
    await publish(runs([run(["x"], [output()], ["a.csv"])]), {
      results: { append, list: () => [] },
    });
    expect(channel.posted).toHaveLength(1);
    expect(channel.deleted).toEqual(["result-1"]);
  });

  test("leave a warning when an unrecorded one cannot be deleted", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    channel.messages.delete.mockImplementation(async () => {
      throw apiError(50013, 403);
    });
    try {
      await publish(runs([run(["x"], [output()])]), { results: { append: locked, list: locked } });
      expect(warn).toHaveBeenCalledWith("Failed to delete a message of a reply", {
        messageId: "result-1",
        error: expect.any(String),
      });
    } finally {
      warn.mockRestore();
    }
  });

  test("retry a transient failure when the trigger is deleted", async () => {
    const remove = mock(async (_id: string) => {});
    remove.mockImplementationOnce(async () => {
      throw new Error("connection reset");
    });
    await deleteShellResults("trigger", { append: locked, list: () => ["result"] }, () => ({
      delete: remove,
    }));
    expect(remove).toHaveBeenCalledTimes(2);
  });

  test("recover when the first channel lookup fails", async () => {
    const find = mock(async () => channel.messages as never);
    find.mockImplementationOnce(async () => {
      throw new Error("connection reset");
    });
    await deleteShellResults("trigger", { append: locked, list: () => ["result"] }, find);
    expect(channel.messages.delete).toHaveBeenCalledWith("result");
  });

  test("survive a failed look-up of what to delete", async () => {
    const results = { append: locked, list: locked };
    expect(
      await deleteShellResults("trigger", results, () => channel.messages as never),
    ).toBeUndefined();
  });

  test("are not sent to a channel that is gone", async () => {
    await publishShellResults({
      trigger: { id: "trigger", channel: null } as unknown as Message,
      runs: runs([run(["x"], [output()])]),
      completed: true,
      files: client,
      closing: new AbortController().signal,
    });
    expect(channel.posted).toEqual([]);
  });
});

describe("choosing the files to offer", () => {
  test("lists each path once, images first and later runs first", () => {
    const chosen = selectCandidates([
      run(["a"], [output()], ["old.csv", "plot.png", "./shared.csv"]),
      run(["b"], [output()], ["shared.csv", "new.PNG"]),
    ]);
    expect(chosen.map(({ filename }) => filename)).toEqual([
      "new.PNG",
      "plot.png",
      "shared.csv",
      "old.csv",
    ]);
  });

  test("leaves out caches", () => {
    const names = [".cache/matplotlib/fontlist.json", "a/__pycache__/m.pyc", ".npmrc", "keep.txt"];
    expect(selectCandidates([run(["a"], [output()], names)]).map((file) => file.filename)).toEqual([
      "keep.txt",
    ]);
  });
});
