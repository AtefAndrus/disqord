import { describe, expect, test } from "bun:test";
import { ComponentType } from "discord.js";
import { buildFixtures, type IFixture } from "../../../scripts/preview/fixtures";
import { messagesToMarkup } from "../../../scripts/preview/payloadToMarkup";

const fixtures = await buildFixtures();

function findFixture(id: string): IFixture {
  const fixture = fixtures.find((f) => f.id === id);
  if (!fixture) throw new Error(`fixture not found: ${id}`);
  return fixture;
}

/** Container の TextDisplay の文言を上から順に取り出す（Section 内の TextDisplay も含む） */
function textsOf(fixture: IFixture, messageIndex: number): string[] {
  const component = fixture.messages[messageIndex].components[0];
  if (component.type !== ComponentType.Container) {
    throw new Error(`message ${messageIndex} is not a Container`);
  }
  const texts: string[] = [];
  for (const child of component.components) {
    if (child.type === ComponentType.TextDisplay) texts.push(child.content);
    if (child.type === ComponentType.Section) {
      for (const inner of child.components) texts.push(inner.content);
    }
  }
  return texts;
}

describe("プレビュー fixture", () => {
  test("すべての fixture が message 数ぶん描画され、退避プレースホルダを残さない", () => {
    expect(fixtures.length).toBeGreaterThan(0);
    for (const fixture of fixtures) {
      const markup = messagesToMarkup(fixture.messages);
      const rendered = markup.split("<discord-message ").length - 1;
      expect(rendered).toBe(fixture.messages.length);
      expect(markup).not.toContain("");

      // message の個数だけでは、中身の描画が丸ごと空になる回帰を検出できない。
      // payload にある Embed / Container の個数ぶん、対応する要素が出ていることまで見る。
      const embeds = fixture.messages.reduce((n, m) => n + (m.embeds?.length ?? 0), 0);
      const containers = fixture.messages.reduce(
        (n, m) => n + m.components.filter((c) => c.type === ComponentType.Container).length,
        0,
      );
      expect(markup.split("<discord-embed ").length - 1).toBe(embeds);
      expect(markup.split('class="dq-container"').length - 1).toBe(containers);
      expect(embeds + containers).toBeGreaterThan(0);
    }
  });

  // 本文の段落数は 1 message の本文予算に対する相対値でしか意味を持たない。予算が変わって
  // 1 message に収まるようになると、ページ番号フッターが描画されない fixture に退化する。
  test("chat-final-long が複数 message へ分割され、ページ番号フッターを持つ", () => {
    const fixture = findFixture("chat-final-long");

    expect(fixture.messages.length).toBeGreaterThan(1);

    const total = fixture.messages.length;
    const firstTexts = textsOf(fixture, 0);
    const lastTexts = textsOf(fixture, total - 1);

    expect(firstTexts[0]).toStartWith("**Model:**");
    expect(firstTexts.at(-1)).toBe(`ページ 1/${total}`);
    // LLM 詳細情報は末尾 message のフッターにだけ載る
    expect(lastTexts.at(-1)).toContain(`ページ ${total}/${total} | Tokens:`);
    expect(firstTexts.at(-1)).not.toContain("Tokens:");

    // payload だけでなく、描画されたマークアップにも本文とフッターが出ていること
    const markup = messagesToMarkup(fixture.messages);
    expect(markup).toContain(`ページ 1/${total}`);
    expect(markup).toContain(`ページ ${total}/${total}`);
    expect(markup).toContain('<discord-header level="2">長文応答の分割プレビュー</discord-header>');
  });

  test("chat-streaming の末尾 message が Section の停止ボタンを持つ", () => {
    const fixture = findFixture("chat-streaming");
    const last = fixture.messages.at(-1)?.components[0];

    if (last?.type !== ComponentType.Container) throw new Error("not a Container");
    const section = last.components.find((c) => c.type === ComponentType.Section);
    expect(section).toBeDefined();
    if (section?.type !== ComponentType.Section) throw new Error("not a Section");
    expect(section.accessory.type).toBe(ComponentType.Button);
  });

  test("/status が設定の要約とパネルを開くボタンを描画する", () => {
    const fixture = findFixture("status-guild");
    const component = fixture.messages[0]?.components[0];
    if (component?.type !== ComponentType.Container) throw new Error("not a Container");
    const sections = component.components.filter((child) => child.type === ComponentType.Section);

    expect(textsOf(fixture, 0)[0]).toContain("## ステータス");
    expect(sections).toHaveLength(0);
    expect(JSON.stringify(component)).toContain("cfg:open");
    expect(JSON.stringify(component)).not.toContain("status_set:");
  });

  test("/help と /model の TextDisplay は4,000文字以内で描画される", () => {
    for (const id of ["help", "model-current"]) {
      const fixture = findFixture(id);
      const text = textsOf(fixture, 0)[0];
      expect(text?.length).toBeLessThanOrEqual(4000);
      expect(messagesToMarkup(fixture.messages)).toContain('class="dq-container"');
    }
  });

  test("モデル変更のカードのタイトルリンクと価格の差分を描画する", () => {
    const fixture = findFixture("model-set");
    const text = textsOf(fixture, 0)[0] ?? "";
    const markup = messagesToMarkup(fixture.messages);

    expect(text).toContain("- Demo Small Model\n-   demo/small-model\n+ Demo Large Model");
    expect(text).toContain("  入力（+200%）\n- $1.00/1M\n+ $3.00/1M");
    expect(markup).toContain(
      '<discord-link href="https://openrouter.ai/demo/large-model">モデル変更</discord-link>',
    );
  });

  test("error and success notices use Containers with their expected content", () => {
    const errorMarkup = messagesToMarkup(findFixture("error").messages);
    const successMarkup = messagesToMarkup(findFixture("auto-reply-list").messages);

    expect(errorMarkup).toContain('<discord-header level="2">');
    expect(errorMarkup).toContain("エラー</discord-header>");
    expect(errorMarkup).toContain("OpenRouter API がタイムアウトしました。");
    expect(successMarkup).toContain('<discord-header level="2">設定パネル</discord-header>');
    expect(successMarkup).toContain("「チャンネル」ページで確認できます");
  });

  test("chat-final-math は描けた 3 式を絵として本文の位置に出し、描けない式をコードブロックにする", () => {
    const markup = messagesToMarkup(findFixture("chat-final-math").messages);
    expect(markup.split('<img class="dq-picture" src="data:image/png;base64,').length - 1).toBe(3);
    expect(markup).not.toContain('class="dq-attachment"');
    expect(textsOf(findFixture("chat-final-math"), 0).join("\n")).toContain(
      "```tex\n\\color{red}{E} = mc^2\n```",
    );
  });

  test("chat-final-reasoning は閉じ、chat-final-reasoning-open は同じ推論を開いて描く", () => {
    const closed = messagesToMarkup(findFixture("chat-final-reasoning").messages);
    const open = messagesToMarkup(findFixture("chat-final-reasoning-open").messages);
    expect(closed).toContain("［ファイル］reasoning.md");
    expect(closed).not.toContain(" open>");
    expect(open.split(" open>")).toHaveLength(3);
    expect(open.replaceAll(" open>", ">")).toBe(closed);
  });

  test("chat-final-math-only は「（応答なし）」を出さない", () => {
    expect(textsOf(findFixture("chat-final-math-only"), 0)).toHaveLength(2);
  });
});
