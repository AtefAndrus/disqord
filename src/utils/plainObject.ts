/**
 * Untyped JSON from a provider goes through this before a property is read, so that `null` or a
 * scalar reaches the caller's own error and not a raw `TypeError`. Arrays are excluded: `typeof`
 * calls one an object, but it is never the shape a JSON object is read as.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
