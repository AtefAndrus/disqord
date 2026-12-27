export function buildFinishReasonNote(
  finishReason: "stop" | "length" | "content_filter",
): string | undefined {
  switch (finishReason) {
    case "length":
      return "応答が最大出力長に達したため途中で打ち切られました";
    case "content_filter":
      return "プロバイダのコンテンツフィルタにより応答が制限されました";
    default:
      return undefined;
  }
}
