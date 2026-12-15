import type { Guild } from "discord.js";
import { logger } from "./logger";

export const CUSTOM_EMOJI_MARKUP = /<a?:([\w]{2,32}):(\d{1,20})>/gu;

const EMOJI_LIST_TTL_MS = 5 * 60 * 1000;
export const GUILD_EMOJI_LIST_LIMIT = 50;

export interface GuildCustomEmoji {
  id: string;
  name: string;
  animated: boolean;
}

export function findCustomEmoji<T extends { name: string | null }>(
  emojis: { find(predicate: (emoji: T) => boolean): T | undefined },
  name: string,
): T | undefined {
  return emojis.find((emoji) => emoji.name === name);
}

export function createGuildEmojiCache(
  now = Date.now,
): (guild: Guild) => Promise<GuildCustomEmoji[]> {
  const cache = new WeakMap<Guild, { expiresAt: number; emojis: Promise<GuildCustomEmoji[]> }>();
  return (guild) => {
    const cached = cache.get(guild);
    if (cached && cached.expiresAt > now()) return cached.emojis;
    const entry = { expiresAt: Infinity, emojis: loadGuildEmojis(guild) };
    cache.set(guild, entry);
    entry.emojis = entry.emojis.then((emojis) => {
      entry.expiresAt = now() + EMOJI_LIST_TTL_MS;
      return emojis;
    });
    return entry.emojis;
  };
}

async function loadGuildEmojis(guild: Guild): Promise<GuildCustomEmoji[]> {
  try {
    const emojis = await guild.emojis.fetch();
    const botRoles = guild.members.me?.roles.cache;
    const usable = new Map<string, GuildCustomEmoji>();
    for (const emoji of emojis.values()) {
      if (!emoji.name || !/^\w{2,32}$/u.test(emoji.name) || emoji.available === false) continue;
      // The public role cache omits restriction IDs missing from the guild role cache.
      const roles = (emoji as unknown as { _roles?: string[] })._roles;
      if (!roles || (roles.length > 0 && !roles.some((id) => botRoles?.has(id)))) continue;
      if (!usable.has(emoji.name)) {
        usable.set(emoji.name, {
          id: emoji.id,
          name: emoji.name,
          animated: emoji.animated === true,
        });
      }
      if (usable.size === GUILD_EMOJI_LIST_LIMIT) break;
    }
    return [...usable.values()];
  } catch (error) {
    logger.warn("Failed to list guild emoji for replies", { guildId: guild.id, error });
    return [];
  }
}

export function readEmojiShortcode(
  text: string,
  cursor: number,
  emojis: readonly GuildCustomEmoji[],
): { length: number; markup: string } | undefined {
  if (text[cursor] !== ":" || /\w/u.test(text[cursor - 1] ?? "")) return undefined;
  const match = /^:(\w{2,32}):/u.exec(text.slice(cursor));
  if (!match || /\w/u.test(text[cursor + match[0].length] ?? "")) return undefined;
  const emoji = findCustomEmoji(emojis, match[1]);
  if (!emoji) return undefined;
  return {
    length: match[0].length,
    markup: `<${emoji.animated ? "a" : ""}:${emoji.name}:${emoji.id}>`,
  };
}
