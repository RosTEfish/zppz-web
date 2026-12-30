/** Compare strings by Unicode code point, matching Python's `sort_keys=True` ordering. */
export function compareCodePoints(left: string, right: string): number {
  let leftIndex = 0;
  let rightIndex = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    const leftCodePoint = left.codePointAt(leftIndex)!;
    const rightCodePoint = right.codePointAt(rightIndex)!;
    if (leftCodePoint !== rightCodePoint) return leftCodePoint < rightCodePoint ? -1 : 1;
    leftIndex += leftCodePoint > 0xffff ? 2 : 1;
    rightIndex += rightCodePoint > 0xffff ? 2 : 1;
  }
  return left.length === right.length ? 0 : leftIndex < left.length ? 1 : -1;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => compareCodePoints(left, right))
      .map(([key, item]) => [key, sortKeys(item)]),
  );
}

/**
 * Canonical JSON matching Python's `json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))`.
 * Webhook fingerprints, signatures and preview tokens depend on these exact bytes across a Python rollback.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}
