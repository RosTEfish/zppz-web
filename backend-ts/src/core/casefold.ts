import mapping from "./casefoldMap.json";

const CASEFOLD = mapping as Record<string, string>;

/** Python `str.casefold` using the exported mapping table. */
export function casefold(value: string): string {
  let out = "";
  for (const char of value) {
    out += CASEFOLD[char] ?? char;
  }
  return out;
}
