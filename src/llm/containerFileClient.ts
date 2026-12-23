import { isPlainObject } from "../utils/plainObject";
import { OPENROUTER_BASE_URL, readBodyBytes } from "./openrouter";
import type { ShellFileReference } from "./serverTools/shell";

const MAX_METADATA_BYTES = 64 * 1024;

export interface IContainerFileClient {
  /** The size OpenRouter reports, which the file can have outgrown by the time it is read. */
  size(file: ShellFileReference, signal: AbortSignal): Promise<number>;
  /** Rejects once the body passes `maxBytes`, whatever size was reported. */
  download(file: ShellFileReference, maxBytes: number, signal: AbortSignal): Promise<Uint8Array>;
}

/** Reads files of a sandbox with the key that ran it: a container belongs to that key's workspace. */
export class ContainerFileClient implements IContainerFileClient {
  constructor(private readonly apiKey: string) {}

  async size(file: ShellFileReference, signal: AbortSignal): Promise<number> {
    const response = await this.get(file, "", signal);
    const text = (await readBodyBytes(response, MAX_METADATA_BYTES)).toString("utf8");
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      // The parser's own message quotes the text, and the caller logs messages.
      throw new Error("The container file metadata is not JSON");
    }
    if (!isPlainObject(body) || !Number.isSafeInteger(body.bytes) || (body.bytes as number) < 0)
      throw new Error("The container file metadata has no size");
    return body.bytes as number;
  }

  async download(
    file: ShellFileReference,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    return readBodyBytes(await this.get(file, "/content", signal), maxBytes);
  }

  private async get(
    { container_id, file_id }: ShellFileReference,
    suffix: "" | "/content",
    signal: AbortSignal,
  ): Promise<Response> {
    const response = await fetch(
      `${OPENROUTER_BASE_URL}/containers/${encodeURIComponent(container_id)}/files/${encodeURIComponent(file_id)}${suffix}`,
      { headers: { Authorization: `Bearer ${this.apiKey}` }, signal },
    );
    if (response.ok) return response;
    await response.body?.cancel();
    throw new Error(`Container file request failed: HTTP ${response.status}`);
  }
}
