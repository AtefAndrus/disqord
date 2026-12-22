import type { LlmParameters } from "../llm/parameters";
import type { ApiKeySource } from "./index";

export type ScopedSettingsTarget =
  | { scope: "guild" }
  | { scope: "channel"; channelId: string }
  | { scope: "user"; userId: string };

export interface ScopedSettings {
  model: string | null;
  imageModel: string | null;
  llmParams: string | null;
  systemPrompt: string | null;
  version: number;
}

export interface SettingsResolutionContext {
  channelId?: string;
  parentChannelId?: string | null;
  userId?: string;
  keySource: ApiKeySource;
}

export type SettingsSource = ScopedSettingsTarget["scope"] | "parent_channel" | "model_default";

export interface SourcedSetting<T> {
  value: T;
  source: SettingsSource;
}

export type ResolvedLlmParameters = Partial<
  Record<keyof LlmParameters, SourcedSetting<string | number>>
>;

export interface ResolvedSettings {
  model: SourcedSetting<string>;
  modelError?: string;
  /** Null when no scope holds one, and then the deployment's model is used. */
  imageModel: SourcedSetting<string> | null;
  llmParams: ResolvedLlmParameters;
  systemPrompt: SourcedSetting<string> | null;
}
