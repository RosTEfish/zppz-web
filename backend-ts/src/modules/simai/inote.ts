/** Shared &inote_N= block pattern: prefix, slot, body. */
export const INOTE_PATTERN =
  /(^&inote_([1-7])=)([\s\S]*?)(?=^&[A-Za-z0-9_]+=|(?![\s\S]))/gim;
