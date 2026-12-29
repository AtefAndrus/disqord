import {
  type ButtonInteraction,
  type ContainerBuilder,
  FileBuilder,
  MessageFlags,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
  type UserSelectMenuInteraction,
} from "discord.js";
import type { McpAccess } from "../../db/repositories/mcpServer";
import {
  MAX_MCP_DEFINITION_TOKENS,
  MAX_MCP_SERVERS_PER_GUILD,
  MAX_MCP_TOOLS_PER_SERVER,
  MAX_MCP_USERS,
  type McpChangeError,
  type McpRegistrationError,
  type McpServerView,
  type McpService,
  type McpSignInError,
} from "../../services/mcpService";
import {
  canManageGuildSettings,
  settingsActorFromInteraction,
  settingsPermissionDeniedMessage,
} from "../../services/settingsAuthorization";
import type { ISettingsService } from "../../services/settingsService";
import {
  buildErrorContainer,
  buildSuccessNoticeContainer,
  toNoticeEditPayload,
  toNoticePayload,
} from "../../utils/chatContainerBuilder";
import { errorName } from "../../utils/errorName";
import { logger } from "../../utils/logger";
import {
  buildMcpAddressModal,
  buildMcpDetail,
  buildMcpList,
  buildMcpRegistrationModal,
  buildMcpRemoval,
  buildMcpSignIn,
  buildMcpTools,
  buildMcpUsers,
  formatMcpDefinitions,
  isMcpRegistrant,
  MCP_MODAL_FIELDS,
  type McpServerAction,
  mcpToolOption,
  mcpToolPage,
  parseMcpCustomId,
} from "../../utils/mcpPanel";

/** The most of an upload that is not the file itself. */
const REQUEST_OVERHEAD_BYTES = 64 * 1024;
const INVALID_MESSAGE = "この操作は無効です。`/config` から開き直してください。";

type McpError = McpRegistrationError | McpChangeError | McpSignInError;

export const MCP_ERROR_MESSAGES: Record<McpError, string> = {
  invalid_name: "名前は、英小文字と数字で 1〜16 文字にしてください。",
  invalid_url:
    "この URL は登録できません。`https://` で始まり、ユーザー名、パスワード、`?`、`#` を含まない URL を入力してください。",
  token_unsupported:
    "この Bot は token を保存できない設定なので、token の要る MCP サーバは登録できません。",
  not_permitted: "サーバーの設定を変える権限を確認できなかったため、登録しませんでした。",
  too_many_servers: `登録できるのは ${MAX_MCP_SERVERS_PER_GUILD} 件までです。使わない登録を削除してからやり直してください。`,
  name_taken: "同じ名前の登録があります。別の名前にしてください。",
  too_many_tools: `ツールが ${MAX_MCP_TOOLS_PER_SERVER} 個を超える MCP サーバは使えません。`,
  private_address:
    "接続先が見つからないか、公開されていないアドレスです。URL を確認してください。公開されていない接続先を使うには、Bot の運営者の設定が要ります。",
  redirected:
    "接続先が別の URL へ転送しました。転送先の URL を確認して、その URL を登録してください。",
  response_too_large: "MCP サーバの応答が大きすぎるため、読み取りませんでした。",
  cancelled: "MCP サーバへの接続を取りやめました。もう一度操作してください。",
  token_unreadable: "保存した token を読み取れません。この登録を削除して、登録し直してください。",
  timeout: "MCP サーバの応答が時間内に終わりませんでした。時間をおいてやり直してください。",
  unauthorized:
    "MCP サーバに認証を断られました。token を入力した場合は、正しいか確認してください。token を空にして登録すると、ブラウザでサインインできることがあります。",
  signin_required:
    "MCP サーバへのサインインが切れています。「サインインし直す」からサインインしてください。",
  signin_unsupported:
    "この MCP サーバのサインインには対応していません。固定の token を発行できる MCP サーバなら、token を入力して登録してください。",
  signin_rejected: "サインインを続けられなくなりました。始めからやり直してください。",
  signin_failed: "サインインを終えられませんでした。時間をおいて、もう一度サインインしてください。",
  signin_expired:
    "このサインインは、期限が切れたか、新しく始めたサインインに替わりました。新しいサインインの画面が出ていなければ、始めからやり直してください。",
  signin_wrong_address:
    "貼り付けたアドレスでは、サインインを確認できませんでした。承認した後のページのアドレスを、最後までコピーして貼り付けてください。",
  signin_denied:
    "サインインのページで承認されませんでした。使う場合は、もう一度サインインしてください。",
  signin_sharing_changed:
    "サインインの間に、使える人か使うツールが変わったため、アカウントを替えませんでした。今の内容を確認して、もう一度サインインしてください。",
  input_required: "この MCP サーバは、接続の途中で追加の入力を求めるため使えません。",
  failed:
    "MCP サーバからツールの一覧を取得できませんでした。URL を確認するか、時間をおいてやり直してください。",
  stale:
    "画面を表示した後に登録が変わったため、操作を反映しませんでした。画面を最新の内容に作り直したので、確認してからもう一度操作してください。",
  not_registrant: "この操作は、MCP サーバを登録した人だけができます。",
  too_many_users: `使える人は ${MAX_MCP_USERS} 人まで選べます。`,
  declared_write: "MCP サーバが書き込みをすると示しているツールは、確認なしにできません。",
  too_many_tokens: `このサーバーで使うツールの定義の合計が、上限（${MAX_MCP_DEFINITION_TOKENS.toLocaleString("en-US")} トークン）を超えるため、保存しませんでした。使うツールを減らしてください。`,
};

type McpInteraction =
  | ButtonInteraction
  | StringSelectMenuInteraction
  | UserSelectMenuInteraction
  | ModalSubmitInteraction;

/**
 * What a menu decides, or null when a value is not one that the menu offers now.
 * A tool that stays unused is left out, so that its mark of a changed definition stays.
 */
function readMenu(
  view: McpServerView,
  action: McpServerAction,
  values: readonly string[],
): Map<string, McpAccess> | null {
  const { tools, readable } = mcpToolPage(view.tools, action.page);
  const offered = action.action === "read" ? readable : tools;
  if (!values.every((value) => offered.some((tool) => mcpToolOption(tool) === value))) return null;
  const access = new Map<string, McpAccess>();
  for (const tool of offered) {
    const chosen = values.includes(mcpToolOption(tool));
    if (action.action === "read") access.set(tool.name, chosen ? "read" : "write");
    else if (chosen !== (tool.access !== "unused"))
      access.set(tool.name, chosen ? "write" : "unused");
  }
  return access;
}

function describeExcluded(excluded: number): string {
  return excluded > 0
    ? `\n名前か定義が長すぎるツールと、名前を見分けられないツールは使えないため、${excluded} 個を一覧から除きました。`
    : "";
}

/** The panel of the page that the action belongs to, as the registration is now. */
function screenOf(view: McpServerView, action: McpServerAction, userId: string): ContainerBuilder {
  switch (action.action) {
    case "tools":
    case "use":
    case "read":
      return buildMcpTools(view, userId, action.page);
    case "users":
    case "self":
    case "everyone":
    case "people":
      return isMcpRegistrant(view, userId) ? buildMcpUsers(view) : buildMcpDetail(view, userId);
    case "remove":
      return buildMcpRemoval(view);
    default:
      return buildMcpDetail(view, userId);
  }
}

/** Panels are ephemeral, including the pages of `/config`: they name the users and the destinations. */
export function createMcpPanelHandler(
  mcp: McpService,
  settingsService: ISettingsService,
): (interaction: McpInteraction) => Promise<void> {
  return async function onMcpPanel(interaction): Promise<void> {
    const notice = async (message: string): Promise<void> => {
      const payload = toNoticePayload(buildErrorContainer(message, "MCP サーバ"), true);
      if (interaction.deferred || interaction.replied) await interaction.followUp(payload);
      else await interaction.reply(payload);
    };
    const show = async (container: ContainerBuilder): Promise<void> => {
      const payload = toNoticeEditPayload(container);
      if (interaction.deferred || interaction.isModalSubmit()) await interaction.editReply(payload);
      else await interaction.update(payload);
    };
    try {
      const action = parseMcpCustomId(interaction.customId);
      const { guildId } = interaction;
      if (!action || !guildId) {
        await notice(INVALID_MESSAGE);
        return;
      }
      const settings = await settingsService.getGuildSettings(guildId);
      if (!canManageGuildSettings(settingsActorFromInteraction(interaction), settings)) {
        await notice(settingsPermissionDeniedMessage(settings));
        return;
      }
      const userId = interaction.user.id;
      const startSignInId = mcp.waitingSignIn(guildId, userId)?.id;
      const list = (): ContainerBuilder => buildMcpList(mcp.list(guildId), mcp.acceptsTokens);
      const newerSignIn = (): ContainerBuilder | null => {
        const waiting = mcp.waitingSignIn(guildId, userId);
        return waiting && waiting.id !== startSignInId ? buildMcpSignIn(waiting) : null;
      };

      const showRegistered = async (
        { server, excluded }: { server: { id: string }; excluded: number },
        done: string,
      ): Promise<void> => {
        const view = mcp.get(guildId, server.id);
        await show(
          view ? buildMcpDetail(view, userId, `${done}${describeExcluded(excluded)}`) : list(),
        );
      };

      if ("signInId" in action) {
        const { signInId } = action;
        const waiting = mcp.findSignIn(guildId, userId, signInId);
        if (action.action === "paste" && interaction.isButton()) {
          if (waiting) await interaction.showModal(buildMcpAddressModal(signInId));
          else {
            await show(list());
            await notice(MCP_ERROR_MESSAGES.signin_expired);
          }
        } else if (action.action === "answer" && interaction.isModalSubmit()) {
          await interaction.deferUpdate();
          const result = await mcp.completeSignIn(
            guildId,
            userId,
            signInId,
            interaction.fields.getTextInputValue(MCP_MODAL_FIELDS.address),
          );
          if ("error" in result) {
            await show(result.signIn ? buildMcpSignIn(result.signIn) : (newerSignIn() ?? list()));
            await notice(MCP_ERROR_MESSAGES[result.error]);
          } else
            await showRegistered(
              result,
              waiting?.current
                ? "**サインインし直しました。**"
                : "**サインインして、登録しました。**「使うツールを選ぶ」で選ぶまで、どのツールも使われません。",
            );
        } else await notice(INVALID_MESSAGE);
        return;
      }
      if (!("serverId" in action)) {
        if (action.action === "register" && interaction.isModalSubmit()) {
          await interaction.deferUpdate();
          const { fields } = interaction;
          const result = await mcp.register({
            guildId,
            userId,
            name: fields.getTextInputValue(MCP_MODAL_FIELDS.name).trim(),
            url: fields.getTextInputValue(MCP_MODAL_FIELDS.url),
            // The form has no such field when the bot cannot store a token.
            ...(fields.fields.has(MCP_MODAL_FIELDS.token) && {
              token: fields.getTextInputValue(MCP_MODAL_FIELDS.token),
            }),
          });
          if ("error" in result) {
            await show(newerSignIn() ?? list());
            await notice(MCP_ERROR_MESSAGES[result.error]);
            return;
          }
          if ("signIn" in result) {
            await show(
              buildMcpSignIn(
                result.signIn,
                "**この MCP サーバを使うには、サインインが要ります。** まだ登録していません。",
              ),
            );
            return;
          }
          await showRegistered(
            result,
            "**登録しました。**「使うツールを選ぶ」で選ぶまで、どのツールも使われません。",
          );
        } else if (action.action === "open" && interaction.isButton()) {
          await interaction.reply(toNoticePayload(list(), true));
        } else if (action.action === "list" && interaction.isButton()) {
          await show(list());
        } else if (action.action === "add" && interaction.isButton()) {
          await interaction.showModal(buildMcpRegistrationModal(mcp.acceptsTokens));
        } else await notice(INVALID_MESSAGE);
        return;
      }

      const { serverId, version } = action;
      const view = mcp.get(guildId, serverId);
      if (!view) {
        await show(list());
        await notice(MCP_ERROR_MESSAGES.stale);
        return;
      }
      const change = { guildId, serverId, userId, version };
      let error: McpError | null = null;
      if (action.action === "use" || action.action === "read") {
        if (!interaction.isStringSelectMenu()) {
          await notice(INVALID_MESSAGE);
          return;
        }
        const access = readMenu(view, action, interaction.values);
        error = access ? mcp.setAccess(change, access) : "stale";
      } else if (action.action === "people") {
        if (!interaction.isUserSelectMenu()) {
          await notice(INVALID_MESSAGE);
          return;
        }
        if (interaction.users.some(({ bot }) => bot)) {
          await show(screenOf(view, action, userId));
          await notice("Bot は選べません。人だけを選び直してください。");
          return;
        }
        // The registrant can always use the server, so choosing only oneself is 「自分だけ」.
        const userIds = interaction.values.filter((id) => id !== view.server.registeredBy);
        error = mcp.setUsers(change, { everyone: false, userIds });
      } else if (!interaction.isButton()) {
        await notice(INVALID_MESSAGE);
        return;
      } else if (action.action === "self" || action.action === "everyone") {
        error = mcp.setUsers(change, { everyone: action.action === "everyone", userIds: [] });
      } else if (action.action === "definitions") {
        await sendDefinitions(interaction, view, notice);
        return;
      } else if (action.action === "delete") {
        if (view.server.version === version) {
          mcp.remove(guildId, serverId);
          await show(list());
          return;
        }
        error = "stale";
      } else if (action.action === "signin") {
        await interaction.deferUpdate();
        const result = await mcp.signInAgain(change);
        if ("signIn" in result) {
          await show(buildMcpSignIn(result.signIn));
          return;
        }
        error = result.error;
      } else if (action.action === "refresh") {
        if (view.server.version === version) {
          await interaction.deferUpdate();
          const result = await mcp.refresh(guildId, serverId, userId);
          const current = mcp.get(guildId, serverId);
          if (!("error" in result) && current) {
            await show(
              buildMcpDetail(
                current,
                userId,
                `**ツールの一覧を更新しました。**${describeExcluded(result.excluded)}`,
              ),
            );
            return;
          }
          error = "error" in result ? result.error : "stale";
        } else error = "stale";
      }
      const current = mcp.get(guildId, serverId);
      await show(newerSignIn() ?? (current ? screenOf(current, action, userId) : list()));
      if (error) await notice(MCP_ERROR_MESSAGES[error]);
    } catch (error) {
      // The message of an error can quote the token or what the MCP server wrote.
      logger.error("MCP panel interaction failed", { errorType: errorName(error) });
      try {
        await notice("操作中にエラーが発生しました。");
      } catch (replyError) {
        logger.error("Failed to report the MCP panel failure", {
          errorType: errorName(replyError),
        });
      }
    }
  };
}

async function sendDefinitions(
  interaction: ButtonInteraction,
  view: McpServerView,
  notice: (message: string) => Promise<void>,
): Promise<void> {
  if (!isMcpRegistrant(view, interaction.user.id)) {
    await notice(MCP_ERROR_MESSAGES.not_registrant);
    return;
  }
  // Building and uploading megabytes can pass Discord's 3 seconds.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const file = Buffer.from(formatMcpDefinitions(view));
  if (file.byteLength > interaction.attachmentSizeLimit - REQUEST_OVERHEAD_BYTES) {
    await interaction.editReply(
      toNoticeEditPayload(
        buildErrorContainer("定義が大きすぎるため、添付できませんでした。", "MCP サーバ"),
      ),
    );
    return;
  }
  const name = `mcp-${view.server.name}-tools.json`;
  await interaction.editReply({
    ...toNoticeEditPayload(
      buildSuccessNoticeContainer(
        `Bot が保存している、${view.server.name} の全ツールの定義です。見えない文字は \`\\u200b\` のような形で書いています。`,
      ).addFileComponents(new FileBuilder().setURL(`attachment://${name}`)),
    ),
    files: [{ attachment: file, name }],
  });
}
