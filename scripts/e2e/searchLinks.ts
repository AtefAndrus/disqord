import { type APIMessageTopLevelComponent, ComponentType } from "discord.js";
import { SEARCH_LINKS_COMPONENT_ID } from "../../src/utils/chatContainerBuilder";

/** The URLs in the closed list of search results below an answer; empty when the message shows none. */
export function shownSearchLinks(message: { components?: unknown[] }): string[] {
  const components = (message.components ?? []) as APIMessageTopLevelComponent[];
  return components
    .flatMap((component) =>
      component.type === ComponentType.Container ? component.components : [],
    )
    .flatMap((child) =>
      child.type === ComponentType.Collapsible && child.id === SEARCH_LINKS_COMPONENT_ID
        ? child.items
        : [],
    )
    .filter(({ label, expanded }) => !expanded && /^検索結果 \d+ 件$/u.test(label))
    .flatMap((item) => item.components)
    .flatMap((inner) => (inner.type === ComponentType.TextDisplay ? [inner.content] : []))
    .flatMap((text) =>
      [...text.matchAll(/^- \[.+\]\(<(https?:\/\/[^>\s]+)>\)$/gmu)].flatMap(([, url]) => url ?? []),
    );
}
