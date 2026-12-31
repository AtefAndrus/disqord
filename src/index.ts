import { Events, PermissionFlagsBits } from "discord.js";
import packageJson from "../package.json";
import { createBotClient } from "./bot/client";
import { registerCommands } from "./bot/commands";
import { createCommandHandlers } from "./bot/commands/handlers";
import { createInspectInputHandler } from "./bot/events/inspectInputCommand";
import { createInteractionCreateHandler } from "./bot/events/interactionCreate";
import { createMessageCreateHandler } from "./bot/events/messageCreate";
import { onReady } from "./bot/events/ready";
import { createRegenerateHandler } from "./bot/events/regenerateButton";
import { createReplyRecordCleanupHandlers } from "./bot/events/replyRecordCleanup";
import { createReportReplyHandler } from "./bot/events/reportReplyCommand";
import { McpApprovals } from "./bot/mcpApprovals";
import { cancelOnDeletion, ReplyDeletion } from "./bot/replyDeletion";
import { loadConfig } from "./config";
import { getDatabase } from "./db";
import { ApiKeyRepository } from "./db/repositories/apiKey";
import { BotStateRepository } from "./db/repositories/botState";
import { CronRepository } from "./db/repositories/cronRepository";
import { GuildSettingsRepository } from "./db/repositories/guildSettings";
import { McpServerRepository } from "./db/repositories/mcpServer";
import { ReplyRecordRepository } from "./db/repositories/replyRecord";
import { ReplyReportRepository } from "./db/repositories/replyReport";
import { ReplyResultRepository } from "./db/repositories/replyResult";
import { UsageRepository } from "./db/repositories/usageRepository";
import { assertEncryptionKeyConfigured } from "./db/schema";
import { startHttpServer, trackGatewayConnection } from "./health";
import { createOAuthCallbackHandler } from "./http/oauthCallback";
import { OpenRouterGenerationLogClient } from "./llm/generationLog";
import { McpClient } from "./llm/mcpClient";
import { OpenRouterClient } from "./llm/openrouter";
import { createAddReactionTool } from "./llm/tools/discord/addReaction";
import { createCreateEventTool } from "./llm/tools/discord/createEvent";
import { createCreatePollTool } from "./llm/tools/discord/createPoll";
import { createCreateThreadTool } from "./llm/tools/discord/createThread";
import { createGetChannelInfoTool } from "./llm/tools/discord/getChannelInfo";
import { createListEventsTool } from "./llm/tools/discord/listEvents";
import { createListPinsTool } from "./llm/tools/discord/listPins";
import { createPinMessageTool } from "./llm/tools/discord/pinMessage";
import { createGenerateImageTool } from "./llm/tools/generateImage";
import { createProposeCronJobTool } from "./llm/tools/proposeCronJob";
import { createReadEarlierMessagesTool } from "./llm/tools/readEarlierMessages";
import { createReadXPostTool } from "./llm/tools/readXPost";
import { ToolRegistry } from "./llm/tools/registry";
import { createSearchMessagesTool } from "./llm/tools/searchMessages";
import { createViewAttachmentTool } from "./llm/tools/viewAttachment";
import { ApiKeyService } from "./services/apiKeyService";
import { ChatService } from "./services/chatService";
import { ConversationWindowService, WINDOW_REBUILD_AFTER_MS } from "./services/conversationWindow";
import { CronService, startCronService } from "./services/cronService";
import { CryptoService } from "./services/cryptoService";
import {
  DiscordMessageReader,
  type DiscordRestClient,
  toSearchParams,
} from "./services/discordMessageReader";
import { McpService } from "./services/mcpService";
import { MediaModelService } from "./services/mediaModelService";
import { MessageBatcher } from "./services/messageBatcher";
import { MissedMessageRecovery, RECEIPT_INTERVAL_MS } from "./services/missedMessageRecovery";
import { ModelService } from "./services/modelService";
import { ReactionGateService } from "./services/reactionGateService";
import {
  createReleaseSender,
  ReleaseAnnouncer,
  resolveMessageChannel,
} from "./services/releaseAnnouncer";
import { loadReleaseNotes } from "./services/releaseNotes";
import { ReplyGateService } from "./services/replyGateService";
import { ReplyRecordService } from "./services/replyRecordService";
import { hasLeftGuildSince, ReplyReportService } from "./services/replyReportService";
import { canManageGuildSettings, fetchSettingsActor } from "./services/settingsAuthorization";
import { SettingsService } from "./services/settingsService";
import { StatsService } from "./services/statsService";
import { TweetService } from "./services/tweetService";
import type { HiddenSwitches } from "./utils/configPanel";
import { createInFlightTracker } from "./utils/inFlight";
import { createLogFileWriter } from "./utils/logFile";
import { logger, setLogFileWriter } from "./utils/logger";
import { metrics } from "./utils/metrics";

// Fit below Kubernetes' default 30s termination grace period and docker stop's default 10s.
const CHAT_SHUTDOWN_TIMEOUT_MS = 8_000;
const REPORT_EXPIRY_INTERVAL_MS = 24 * 60 * 60_000;

async function bootstrap(): Promise<void> {
  const config = loadConfig();

  const logFileWriter = createLogFileWriter({
    dir: config.logDir,
    maxBytes: config.logMaxBytes,
    env: config.nodeEnv,
  });
  setLogFileWriter(logFileWriter);
  metrics.attach({
    databasePath: config.databasePath,
    logFileWriter,
  });

  logger.info("Configuration loaded", { nodeEnv: config.nodeEnv, version: packageJson.version });

  const db = getDatabase(config.databasePath);
  assertEncryptionKeyConfigured(db, config.encryptionKey);
  logger.info("Database initialized");

  const guildSettingsRepo = new GuildSettingsRepository(db, config.defaultModel);
  const cronRepository = new CronRepository(db);
  const replyRecordRepository = new ReplyRecordRepository(db);
  const replyResults = new ReplyResultRepository(db);
  const usageRepository = new UsageRepository(db);
  const mcpServerRepository = new McpServerRepository(db);
  const replyRecordService = new ReplyRecordService(replyRecordRepository);
  await replyRecordService.markPendingFailed();

  const llmClient = OpenRouterClient.fromConfig(config);
  const apiKeyService = new ApiKeyService(
    new ApiKeyRepository(db),
    config.encryptionKey ? new CryptoService(config.encryptionKey) : null,
    llmClient,
    config.openRouterApiKey,
    config.allowUnauthenticated,
    config.oauthCallbackUrl,
  );
  const settingsService = new SettingsService(guildSettingsRepo);
  const modelService = new ModelService(llmClient);
  void modelService.refreshCache().catch((error: unknown) => {
    logger.warn("Failed to warm the model cache", { error });
  });
  const mediaModels = new MediaModelService(
    llmClient,
    config.transcriptionZdrRequired,
    config.imageGenerationEnabled ? config.imageGenerationModel : undefined,
  );
  // Autocomplete cannot wait for the list, so the first one after a start would offer nothing.
  if (config.imageGenerationEnabled) mediaModels.getAutocompleteImageModels();
  const tweetService = new TweetService(config.fxtwitterApiBase, packageJson.version);
  const toolRegistry = new ToolRegistry();
  toolRegistry.register(createReadEarlierMessagesTool());
  toolRegistry.register(createSearchMessagesTool());
  toolRegistry.register(createViewAttachmentTool());
  toolRegistry.register(createReadXPostTool());
  toolRegistry.register(createAddReactionTool());
  toolRegistry.register(createCreatePollTool());
  toolRegistry.register(createCreateEventTool());
  toolRegistry.register(createCreateThreadTool());
  toolRegistry.register(createPinMessageTool());
  toolRegistry.register(createListPinsTool());
  toolRegistry.register(createGetChannelInfoTool());
  toolRegistry.register(createListEventsTool());
  toolRegistry.register(createProposeCronJobTool());
  toolRegistry.register(createGenerateImageTool());
  const hiddenSwitches: HiddenSwitches = new Set([
    ...(config.imageGenerationEnabled ? [] : (["image_generation"] as const)),
    ...(config.codeExecutionEnabled ? [] : (["code_execution", "code_execution_network"] as const)),
  ]);
  const chatService = new ChatService(
    settingsService,
    toolRegistry,
    config.webSearchEngine,
    tweetService,
    modelService,
    apiKeyService,
    usageRepository,
    // A secret of this deployment that OpenRouter never receives, unlike the API keys.
    config.discordToken,
    mediaModels.defaultImageModel,
    config.codeExecutionEnabled
      ? { allowedDomains: config.codeExecutionAllowedDomains }
      : undefined,
    hiddenSwitches,
    config.mcpEnabled,
  );

  const releaseNotes = await loadReleaseNotes();
  const commandHandlers = createCommandHandlers(
    settingsService,
    modelService,
    releaseNotes,
    apiKeyService,
    new StatsService(usageRepository),
    hiddenSwitches,
    mediaModels,
    config.mcpEnabled,
  );

  const client = await createBotClient();
  const tracker = createInFlightTracker();
  const mcpService = config.mcpEnabled
    ? new McpService(
        mcpServerRepository,
        new McpClient(),
        config.encryptionKey ? new CryptoService(config.encryptionKey) : null,
        config.mcpPrivateOrigins,
        async (guildId, userId) =>
          canManageGuildSettings(
            await fetchSettingsActor(client, guildId, userId),
            await settingsService.getGuildSettings(guildId),
          ),
        async (guildId, userId) => (await fetchSettingsActor(client, guildId, userId)).roleIds,
        tracker.track,
      )
    : undefined;
  const cronService = new CronService(cronRepository, settingsService, chatService, {
    resolve: async (guildId, channelId, userId) => {
      const guild = await client.guilds.fetch(guildId);
      const channel = await resolveMessageChannel(guild, channelId, true);
      if (userId) {
        const member = await guild.members.fetch({ user: userId, force: true, cache: false });
        if (!channel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel))
          throw new Error("提案者が配信先を閲覧できません。");
      }
      return {
        parentId: channel.isThread() ? channel.parentId : null,
        send: async (payload) => {
          await channel.send(payload);
        },
        notifyPaused: async (recipientId, name) => {
          await channel.send({
            content: `<@${recipientId}> 定期実行「${name}」は 3 回連続で失敗したため停止しました。`,
            allowedMentions: { users: [recipientId], parse: [] },
          });
        },
      };
    },
  });
  const messageReader = new DiscordMessageReader({
    get: (route, options) => {
      const query = options?.query ? toSearchParams(options.query) : undefined;
      return client.rest.get(route as `/${string}`, {
        ...(query && { query }),
        ...(options?.signal && { signal: options.signal }),
      });
    },
  } satisfies DiscordRestClient);
  const conversationWindow = new ConversationWindowService(
    messageReader,
    replyRecordRepository,
    () => Date.now(),
    async (model, kind) => (await modelService.isMultimodalCapable(model, kind)) === true,
  );
  const replyReportService = new ReplyReportService(
    new ReplyReportRepository(db),
    replyRecordRepository,
    messageReader,
    (guildId, since) => hasLeftGuildSince(client, isGatewayConnected, guildId, since),
  );
  replyReportService.deleteExpired();

  const batcher = new MessageBatcher();
  const mcpApprovals =
    mcpService &&
    new McpApprovals(
      mcpService,
      replyResults,
      (triggerId) => replyDeletion.isDeleted(triggerId),
      tracker.track,
      (trigger, continuation) =>
        messageCreateHandler(trigger, undefined, undefined, undefined, undefined, continuation),
    );
  const replyDeletion: ReplyDeletion = new ReplyDeletion(
    replyRecordService,
    replyResults,
    cancelOnDeletion(chatService, mcpApprovals),
    (id) => client.channels.fetch(id),
  );
  const messageCreateHandler = createMessageCreateHandler(
    chatService,
    settingsService,
    modelService,
    apiKeyService,
    {
      e2eTesterBotId: config.e2eTesterBotId,
      webSearchEngine: config.webSearchEngine,
      conversationWindow,
      messageSearcher: messageReader,
      replyRecordService,
      replyResults,
      replyDeletion,
      cronService,
      replyGate: new ReplyGateService(llmClient, config.replyGateThreshold),
      reactionGate: new ReactionGateService(),
      batcher,
      mediaModels,
      ...(mcpService &&
        mcpApprovals && {
          mcp: { service: mcpService, approvals: mcpApprovals, records: replyRecordRepository },
        }),
    },
  );
  const interactionCreateHandler = createInteractionCreateHandler(
    commandHandlers,
    settingsService,
    modelService,
    chatService,
    config.webSearchEngine,
    cronService,
    createInspectInputHandler(
      settingsService,
      replyRecordService,
      new OpenRouterGenerationLogClient(config.openRouterApiKey),
      60_000,
      apiKeyService,
    ),
    apiKeyService,
    tracker,
    { window: conversationWindow, e2eTesterBotId: config.e2eTesterBotId },
    createReportReplyHandler(replyRecordService, replyReportService),
    hiddenSwitches,
    config.codeExecutionAllowedDomains,
    createRegenerateHandler(replyRecordService, chatService, (message, regeneration) =>
      messageCreateHandler(message, undefined, regeneration),
    ),
    mediaModels,
    mcpService,
    mcpApprovals,
  );

  const botState = new BotStateRepository(db);
  const releaseAnnouncer = new ReleaseAnnouncer(
    botState,
    settingsService,
    () => client.guilds.cache.keys(),
    createReleaseSender(client),
  );
  const replyRecordCleanup = createReplyRecordCleanupHandlers(
    replyRecordService,
    cronRepository,
    apiKeyService,
    replyReportService,
    (shardId) => client.guilds.cache.filter((guild) => guild.shardId === shardId).keys(),
    batcher,
    // Also while MCP_ENABLED is false: the rows hold tokens of the guild that was left.
    mcpServerRepository,
  );
  client.once(Events.ClientReady, () => {
    onReady(client);
    void startCronService(cronService, () =>
      replyRecordCleanup.reconcileGuilds(client.guilds.cache.keys()),
    );
    void releaseAnnouncer.announce(packageJson.version, releaseNotes);
  });
  client.on(Events.Raw, (packet) => void replyDeletion.rawPacket(packet));
  client.on(Events.GuildDelete, (guild) => void replyRecordCleanup.guildDelete(guild));
  client.on(Events.ChannelDelete, (channel) => void replyRecordCleanup.channelDelete(channel));
  client.on(Events.Raw, (packet, shardId) => void replyRecordCleanup.rawPacket(packet, shardId));
  let shuttingDown = false;
  client.on("messageCreate", (message): void => {
    if (shuttingDown) return;
    // The tracker settles on rejection too, so log here or the error would vanish.
    tracker.track(
      messageCreateHandler(message).catch((error: unknown) => {
        logger.error("messageCreate handler failed", { error });
      }),
    );
  });
  client.on(Events.TypingStart, ({ channel, user }) => batcher.typing(channel.id, user.id));
  client.on("interactionCreate", interactionCreateHandler);

  metrics.attach({ client });

  await registerCommands(config.applicationId, config.discordToken);
  logger.info("Slash commands registered");

  const isGatewayConnected = trackGatewayConnection(client);
  const missedMessages = new MissedMessageRecovery(
    client,
    settingsService,
    replyRecordRepository,
    botState,
    isGatewayConnected,
    (message, claim) => {
      const work = messageCreateHandler(message, claim);
      tracker.track(work);
      return work;
    },
    () => shuttingDown,
    config.e2eTesterBotId,
  );
  await client.login(config.discordToken);
  logger.info("Bot logged in");

  const httpServer = startHttpServer({
    client,
    isGatewayConnected,
    port: config.healthPort,
    adminApiSecret: config.adminApiSecret,
    logFileWriter,
    replyReports: replyReportService,
    ...(config.oauthCallbackUrl && { oauthCallback: createOAuthCallbackHandler(apiKeyService) }),
  });
  const windowSweepTimer = setInterval(
    () => conversationWindow.sweepStaleChannels(),
    WINDOW_REBUILD_AFTER_MS,
  );
  windowSweepTimer.unref();
  const receiptTimer = setInterval(() => missedMessages.recordReceipt(), RECEIPT_INTERVAL_MS);
  receiptTimer.unref();
  const reportExpiryTimer = setInterval(
    () => replyReportService.deleteExpired(),
    REPORT_EXPIRY_INTERVAL_MS,
  );
  reportExpiryTimer.unref();

  const shutdown = async (signal: string, exitCode = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}, shutting down gracefully...`);
    clearInterval(windowSweepTimer);
    clearInterval(receiptTimer);
    missedMessages.recordReceipt();
    clearInterval(reportExpiryTimer);
    httpServer.stop();
    chatService.cancelAll();
    mcpApprovals?.close();
    batcher.close();
    const deadline = Date.now() + CHAT_SHUTDOWN_TIMEOUT_MS;
    await cronService.stop();
    // Last, because a token refresh can still start while the scheduled runs stop.
    const unsettled = await tracker.drain(Math.max(0, deadline - Date.now()));
    if (unsettled > 0) logger.warn("Work still running at shutdown", { count: unsettled });
    client.destroy();
    db.close();
    logFileWriter.flush();
    logFileWriter.close();
    logger.info("Shutdown complete");
    process.exit(exitCode);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  process.on("unhandledRejection", (reason: unknown) => {
    logger.error("Unhandled rejection", { reason });
  });

  process.on("uncaughtException", (error: Error) => {
    logger.error("Uncaught exception, shutting down", { error });
    void shutdown("uncaughtException", 1);
  });
}

bootstrap().catch((error) => {
  logger.error("DisQord failed to start", { error });
  process.exitCode = 1;
});
