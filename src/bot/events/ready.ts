import type { Client } from "discord.js";
import { logger } from "../../utils/logger";

export function onReady(client: Client) {
  logger.info(`DisQord logged in as ${client.user?.tag ?? "unknown user"}`);
}
