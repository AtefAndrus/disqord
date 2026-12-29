import { describe, expect, test } from "bun:test";
import { ActivityType, type DMChannel, GatewayIntentBits, MessageFlags } from "discord.js";
import packageJson from "../../../package.json";
import { createBotClient } from "../../../src/bot/client";

describe("createBotClient", () => {
  test("再 IDENTIFY でも復元されるようにバージョン表示を ClientOptions に持たせる", async () => {
    const client = await createBotClient();

    expect(client.options.presence?.activities).toEqual([
      { name: `v${packageJson.version}`, type: ActivityType.Playing },
    ]);
  });

  test("a message sent again after a server error carries the nonce Discord drops a copy by", async () => {
    const client = await createBotClient();
    const sent: Record<string, unknown>[] = [];
    client.rest.setToken("test-token");
    client.rest.options.makeRequest = async (_url, init) => {
      sent.push(JSON.parse(String(init.body)));
      // Discord stored the message and the answer was lost.
      if (sent.length === 1) return new Response("", { status: 502 }) as never;
      return Response.json({ id: "2", channel_id: "1", author: { id: "3" } }) as never;
    };
    const channels = client.channels as unknown as { _add(data: unknown): DMChannel };
    const channel = channels._add({ id: "1", type: 1 });

    await channel.send({ flags: MessageFlags.IsComponentsV2, components: [] });
    await channel.send("次のページ");

    const [first, again, next] = sent;
    expect(first).toMatchObject({ enforce_nonce: true, nonce: expect.any(String) });
    expect(again).toEqual(first);
    expect(next).toMatchObject({ enforce_nonce: true, nonce: expect.any(String) });
    expect(next?.nonce).not.toBe(first?.nonce);
    await client.destroy();
  });

  test("receives the typing signals that hold a batch of messages", async () => {
    const client = await createBotClient();

    expect(client.options.intents.has(GatewayIntentBits.GuildMessageTyping)).toBe(true);
  });
});
