import { describe, expect, mock, test } from "bun:test";
import {
  type APIInteractionGuildMember,
  type Client,
  type GuildMember,
  PermissionFlagsBits,
  PermissionsBitField,
} from "discord.js";
import {
  canManageGuildSettings,
  fetchSettingsActor,
  settingsActorFromInteraction,
  settingsPermissionDeniedMessage,
} from "../../../src/services/settingsAuthorization";

function permissions(...values: bigint[]): Readonly<PermissionsBitField> {
  return {
    has: mock((permission: bigint) => values.includes(permission)),
  } as unknown as Readonly<PermissionsBitField>;
}

describe("canManageGuildSettings", () => {
  test("allows ManageGuild without a configured administrator role", () => {
    expect(
      canManageGuildSettings(
        { permissions: permissions(PermissionFlagsBits.ManageGuild), roleIds: [] },
        { adminRoleId: null },
      ),
    ).toBe(true);
  });

  test("allows an actor with the configured administrator role", () => {
    expect(
      canManageGuildSettings(
        { permissions: permissions(), roleIds: ["admin-role"] },
        { adminRoleId: "admin-role" },
      ),
    ).toBe(true);
  });

  test("rejects an actor without ManageGuild or the configured role", () => {
    expect(
      canManageGuildSettings(
        { permissions: permissions(), roleIds: ["other-role"] },
        { adminRoleId: "admin-role" },
      ),
    ).toBe(false);
  });

  test("rejects an actor without ManageGuild when no role is configured", () => {
    expect(
      canManageGuildSettings({ permissions: permissions(), roleIds: [] }, { adminRoleId: null }),
    ).toBe(false);
  });

  test("uses a matching role when member permissions are unavailable", () => {
    expect(
      canManageGuildSettings(
        { permissions: null, roleIds: ["admin-role"] },
        { adminRoleId: "admin-role" },
      ),
    ).toBe(true);
    expect(
      canManageGuildSettings({ permissions: null, roleIds: [] }, { adminRoleId: "admin-role" }),
    ).toBe(false);
  });
});

describe("settingsActorFromInteraction", () => {
  test("reads cached role IDs from a GuildMember", () => {
    const member = {
      roles: {
        cache: new Map([
          ["role-one", {}],
          ["role-two", {}],
        ]),
      },
    } as unknown as GuildMember;

    expect(settingsActorFromInteraction({ memberPermissions: null, member })).toEqual({
      permissions: null,
      roleIds: ["role-one", "role-two"],
    });
  });

  test("uses the roles array from an APIInteractionGuildMember", () => {
    const member = { roles: ["role-three", "role-four"] } as unknown as APIInteractionGuildMember;

    expect(settingsActorFromInteraction({ memberPermissions: null, member })).toEqual({
      permissions: null,
      roleIds: ["role-three", "role-four"],
    });
  });

  test("returns no roles when member data is absent", () => {
    expect(settingsActorFromInteraction({ memberPermissions: null, member: null })).toEqual({
      permissions: null,
      roleIds: [],
    });
  });
});

describe("fetchSettingsActor", () => {
  test("does not take a permission that the role has lost from the cached guild", async () => {
    // discord.js works out a member's permissions from the roles of the guild object it came from.
    const guildWhoseRoleAllows = (...allowed: bigint[]): unknown => ({
      members: {
        fetch: async () => ({
          permissions: new PermissionsBitField(allowed),
          roles: { cache: new Map([["staff", {}]]) },
        }),
      },
    });
    const cached = guildWhoseRoleAllows(PermissionFlagsBits.ManageGuild);
    const current = guildWhoseRoleAllows(PermissionFlagsBits.SendMessages);
    const client = {
      guilds: {
        fetch: async ({ force = false }: { force?: boolean }) => (force ? current : cached),
      },
    } as unknown as Client;

    const actor = await fetchSettingsActor(client, "guild", "user");

    expect(actor.roleIds).toEqual(["staff"]);
    expect(canManageGuildSettings(actor, { adminRoleId: null })).toBe(false);
  });
});

describe("settingsPermissionDeniedMessage", () => {
  test("includes the configured role mention when one is set", () => {
    expect(settingsPermissionDeniedMessage({ adminRoleId: "admin-role" })).toBe(
      "この設定の変更には「サーバーの管理」権限か <@&admin-role> ロールが必要です。",
    );
  });

  test("only requires ManageGuild when no role is configured", () => {
    expect(settingsPermissionDeniedMessage({ adminRoleId: null })).toBe(
      "この設定の変更には「サーバーの管理」権限が必要です。",
    );
  });
});
