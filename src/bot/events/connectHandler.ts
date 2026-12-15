import {
  ActionRowBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  type ChatInputCommandInteraction,
  ContainerBuilder,
  MessageFlags,
  ModalBuilder,
  type ModalSubmitInteraction,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { formatKeyBalance, getKeyInfo } from "../../llm/openrouterAuth";
import {
  type ConnectionOutcome,
  ConnectionSaveError,
  type ConnectionTarget,
  type IApiKeyService,
  StaleConnectionError,
} from "../../services/apiKeyService";
import { REPLY_GATE_MODEL } from "../../services/replyGateService";
import {
  canManageGuildSettings,
  fetchSettingsActor,
  settingsActorFromInteraction,
} from "../../services/settingsAuthorization";
import type { ISettingsService } from "../../services/settingsService";
import { EmbedColors } from "../../types/embed";
import {
  buildSuccessNoticeContainer,
  toNoticeEditPayload,
  toNoticePayload,
} from "../../utils/chatContainerBuilder";
import { buildAccountPanel } from "../../utils/configPanel";
import { logger } from "../../utils/logger";

const KEYS_LINK = "[キー設定](https://openrouter.ai/keys)";
const PERMISSION_DENIED = "この操作には「サーバーの管理」権限か管理ロールが必要です。";

export function buildConnectionNotice(text: string, failed: boolean): ContainerBuilder {
  const title = failed ? "OpenRouter 接続エラー" : "OpenRouter 接続";
  return new ContainerBuilder()
    .setAccentColor(failed ? EmbedColors.RED : EmbedColors.BLURPLE)
    .addTextDisplayComponents((display) => display.setContent(`### ${title}\n${text}`));
}

async function connectionBalance(
  apiKeys: IApiKeyService,
  target: ConnectionTarget,
): Promise<string> {
  try {
    const payer =
      target.scope === "guild"
        ? apiKeys.resolveForGuild(target.guildId)
        : apiKeys.resolveForMention(target.userId, "");
    return formatKeyBalance(payer?.source === target.scope ? await getKeyInfo(payer.key) : null);
  } catch {
    return formatKeyBalance(null);
  }
}

export async function openAccountPanel(
  interaction: ChatInputCommandInteraction,
  apiKeys?: IApiKeyService,
): Promise<void> {
  const target: ConnectionTarget = { scope: "user", userId: interaction.user.id };
  const connection = apiKeys?.enabled ? apiKeys.getConnection(target) : undefined;
  if (!apiKeys || connection?.status !== "connected") {
    await interaction.reply(toNoticePayload(buildAccountPanel(connection), true));
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const balance = await connectionBalance(apiKeys, target);
  const latest = apiKeys.getConnection(target);
  await interaction.editReply(
    toNoticeEditPayload(
      buildAccountPanel(latest, latest.revision === connection.revision ? balance : undefined),
    ),
  );
}

function connectionPath(target: ConnectionTarget): string {
  return target.scope === "user" ? "`/account`" : "`/config` の「管理」ページ";
}

function outcomeText(
  outcome: ConnectionOutcome,
  target: ConnectionTarget,
  replacing = false,
): string {
  if (outcome === "connected") {
    const cleanup = replacing
      ? `\n-# 接続し直す前のキーは、不要なら OpenRouter の ${KEYS_LINK} から削除してください。`
      : "";
    return `**状態**: 接続済み${cleanup}\n-# 接続の状態は ${connectionPath(target)} を開き直すと確認できます。`;
  }
  if (outcome === "not_saved")
    return `**状態**: Bot は新しい接続を保存しませんでした。\n-# OpenRouter で作られたキーは、承認したアカウントの ${KEYS_LINK} から削除できます。\n-# 使ったコードは再利用できません。${connectionPath(target)} から接続をやり直してください。`;
  return `**状態**: 接続できませんでした。\n-# ${connectionPath(target)} からやり直してください。`;
}

export function createConnectHandler(
  apiKeys: IApiKeyService | undefined,
  settingsService: ISettingsService,
): (interaction: ButtonInteraction | ModalSubmitInteraction) => Promise<void> {
  return async (interaction): Promise<void> => {
    const [namespace, action, scope, value] = interaction.customId.split(":");
    const target: ConnectionTarget | undefined =
      scope === "user"
        ? { scope, userId: interaction.user.id }
        : scope === "guild" && interaction.guildId
          ? { scope, guildId: interaction.guildId }
          : undefined;
    const notice = async (text: string, failed = false): Promise<void> => {
      const container = buildConnectionNotice(text, failed);
      if (interaction.deferred || interaction.replied)
        await interaction.editReply(toNoticeEditPayload(container));
      else await interaction.reply(toNoticePayload(container, true));
    };
    const defer = (): Promise<unknown> => interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      if (!apiKeys?.enabled) {
        await notice("**状態**: この Bot では使えません。", true);
        return;
      }
      if (namespace !== "connect" || !target) {
        await notice("**状態**: 接続の操作を確認できません。", true);
        return;
      }
      const freshAuthorization = async (): Promise<boolean> => {
        if (target.scope === "user") return true;
        try {
          const actor = await fetchSettingsActor(
            interaction.client,
            target.guildId,
            interaction.user.id,
          );
          const settings = await settingsService.getGuildSettings(target.guildId);
          return canManageGuildSettings(actor, settings);
        } catch (error) {
          logger.warn("Failed to verify connection permissions", { error });
          return false;
        }
      };
      if (
        target.scope === "guild" &&
        !canManageGuildSettings(
          settingsActorFromInteraction(interaction),
          await settingsService.getGuildSettings(target.guildId),
        )
      ) {
        await notice(PERMISSION_DENIED, true);
        return;
      }

      if (interaction.isModalSubmit() && action === "code" && value) {
        await defer();
        const replacing = apiKeys.getConnection(target).revision !== null;
        const result = await apiKeys.completeConnection(
          interaction.user.id,
          target,
          interaction.fields.getTextInputValue("code").trim(),
          value,
        );
        await notice(
          result === "processing"
            ? "**状態**: 処理中です。"
            : outcomeText(result, target, replacing),
        );
        return;
      }
      if (!interaction.isButton()) {
        await notice(outcomeText("failed", target), true);
        return;
      }
      if (action === "enter" && value) {
        if (
          apiKeys.connectionMode !== "paste" ||
          !apiKeys.hasPendingConnection(interaction.user.id, target, value)
        ) {
          await notice(outcomeText("failed", target), true);
          return;
        }
        await interaction.showModal(
          new ModalBuilder()
            .setCustomId(`connect:code:${scope}:${value}`)
            .setTitle("OpenRouter の認可コード")
            .addComponents(
              new ActionRowBuilder<TextInputBuilder>().addComponents(
                new TextInputBuilder()
                  .setCustomId("code")
                  .setLabel("認可ページに表示されたコード")
                  .setStyle(TextInputStyle.Short)
                  .setRequired(true),
              ),
            ),
        );
        return;
      }
      if (action === "balance" && target.scope === "guild") {
        await defer();
        const connection = apiKeys.getConnection(target);
        const balance =
          connection.status === "connected"
            ? await connectionBalance(apiKeys, target)
            : formatKeyBalance(null);
        if (!(await freshAuthorization())) {
          await notice(PERMISSION_DENIED, true);
          return;
        }
        const latest = apiKeys.getConnection(target);
        await notice(
          latest.status === "disconnected"
            ? "**状態**: サーバーの接続はありません。"
            : `**残額**: ${latest.revision === connection.revision ? balance : formatKeyBalance(null)}`,
        );
        return;
      }
      if ((action !== "start" && action !== "remove") || !value) {
        await notice(outcomeText("failed", target), true);
        return;
      }
      const revision = value === "none" ? null : value;
      if (apiKeys.getConnection(target).revision !== revision) throw new StaleConnectionError();
      if (action === "remove") {
        const result = apiKeys.disconnect(target);
        await notice(
          `**状態**: 未接続\n-# Bot に保存した接続を解除しました。\n-# OpenRouter 上のキーは、不要なら [キー設定](https://openrouter.ai/keys${result.keyHash ? `/${result.keyHash}` : ""}) から削除してください。`,
        );
        return;
      }
      await defer();
      const { url, requestId } = apiKeys.startConnection(
        interaction.user.id,
        target,
        {
          authorize: freshAuthorization,
          report: (outcome) =>
            notice(outcomeText(outcome, target, revision !== null), outcome !== "connected"),
        },
        revision,
      );
      const text = [
        "### OpenRouter の認可",
        "**操作**: 認可ページで接続を承認してください。",
        apiKeys.connectionMode === "paste"
          ? "認可後に表示されるコードを「コードを入力」から貼り付けてください。"
          : "承認すると自動的に接続が完了します。",
        "-# ・認可ページのリンクを他人に渡さないでください。",
        "-# ・キーは Bot 運営者のサーバーに暗号化して保存します。OpenRouter でキーの利用額に上限を設定できます。",
        "-# ・OpenRouter の入出力ログを有効にすると、アカウントの持ち主や組織の管理者が入出力を読めます。",
        target.scope === "user"
          ? "-# ・自分の接続は、この Bot が参加しているすべてのサーバーで使われます。"
          : `-# ・自動応答の取捨選択を使うには、OpenRouter の workspace で ${REPLY_GATE_MODEL} を許可してください。`,
        ...(revision === null
          ? []
          : [
              `-# ・古いキーは OpenRouter に残ります。不要なら ${KEYS_LINK} から削除してください。`,
            ]),
      ].join("\n");
      const container = buildSuccessNoticeContainer(text);
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setLabel("認可ページを開く").setStyle(ButtonStyle.Link).setURL(url),
      );
      if (apiKeys.connectionMode === "paste")
        row.addComponents(
          new ButtonBuilder()
            .setCustomId(`connect:enter:${scope}:${requestId}`)
            .setLabel("コードを入力")
            .setStyle(ButtonStyle.Primary),
        );
      container.addActionRowComponents(row);
      await interaction.editReply(toNoticeEditPayload(container));
    } catch (error) {
      logger.warn("OpenRouter connection operation failed", {
        errorType: error instanceof Error ? error.constructor.name : typeof error,
      });
      try {
        if (target && error instanceof ConnectionSaveError) {
          await notice(outcomeText("not_saved", target), true);
        } else if (target && error instanceof StaleConnectionError) {
          await notice(
            `**状態**: パネルの表示後に接続が変わりました。${connectionPath(target)} を開き直してください。`,
            true,
          );
        } else if (
          target &&
          action === "code" &&
          value &&
          apiKeys?.hasPendingConnection(interaction.user.id, target, value)
        ) {
          await notice(
            `**状態**: 接続できませんでした。コードを確認して「コードを入力」から入力し直すか、${connectionPath(target)} からやり直してください。`,
            true,
          );
        } else {
          await notice(
            target ? outcomeText("failed", target) : "**状態**: 接続の操作に失敗しました。",
            true,
          );
        }
      } catch (replyError) {
        logger.warn("Failed to report the OpenRouter connection failure", {
          errorType: replyError instanceof Error ? replyError.constructor.name : typeof replyError,
        });
      }
    }
  };
}
