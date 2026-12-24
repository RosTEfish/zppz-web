/** Chart text normalization ported from MiaCode (MIT License).
 *
 * Copyright (c) 2026 fanfaredash (original MiaCode ChartNormalization)
 * Adapted for zppz-web public package formatting.
 *
 * Source reference:
 * https://github.com/Team-MiaCode/MiaCode
 * docs/specs/chart/CHART_DIAGNOSTICS_AND_NORMALIZATION_SPEC.md §3
 * src/core/chart/transform/ChartNormalization.cpp
 * src/core/chart/transform/Non384SnapTable.cpp
 */

export const SNAP_384_MODULUS = 384;
export const MIN_SNAP_SUBDIVISION_BEATS = 16;
export const MAX_SNAP_SUBDIVISION_BEATS = 384;
export const SNAP_TOLERANCE_WHOLE = 1.0 / (2.0 * MAX_SNAP_SUBDIVISION_BEATS) + 1e-9;
export const DEFAULT_METER_NUMERATOR = 4;
export const DEFAULT_METER_DENOMINATOR = 4;
export const DEFAULT_BEATS = 4;
export const DEFAULT_BPM = 120.0;
export const SLIDE_OPS = "-^v<>Vpqszw";

const DIVISORS_OF_384: number[] = [];
for (let d = 1; d <= SNAP_384_MODULUS; d++) {
  if (SNAP_384_MODULUS % d === 0) DIVISORS_OF_384.push(d);
}

const INT64_MAX = 2n ** 63n - 1n;
const INT32_MAX = 2 ** 31 - 1;

/** Match Qt qRound / qRound64 half-away-from-zero for positive and negative. */
export function qround(value: number): number {
  if (value >= 0) return Math.trunc(value + 0.5);
  return Math.trunc(value - 0.5);
}

export function qbound(low: number, value: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

function gcdBig(left: bigint, right: bigint): bigint {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;
  while (b !== 0n) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a;
}

function gcdInt(left: number, right: number): number {
  return Number(gcdBig(BigInt(left), BigInt(right)));
}

function floorDiv(num: bigint, den: bigint): bigint {
  let q = num / den;
  const r = num % den;
  if (r !== 0n && num < 0n !== den < 0n) q -= 1n;
  return q;
}

export class Rational {
  numerator: bigint;
  denominator: bigint;

  constructor(numerator: number | bigint = 0, denominator: number | bigint = 1) {
    this.numerator = BigInt(numerator);
    this.denominator = BigInt(denominator);
    this.normalize();
  }

  normalize(): void {
    if (this.denominator === 0n) {
      this.numerator = 0n;
      this.denominator = 1n;
      return;
    }
    if (this.denominator < 0n) {
      this.numerator = -this.numerator;
      this.denominator = -this.denominator;
    }
    if (this.numerator === 0n) {
      this.denominator = 1n;
      return;
    }
    const g = gcdBig(this.numerator < 0n ? -this.numerator : this.numerator, this.denominator);
    if (g > 1n) {
      this.numerator /= g;
      this.denominator /= g;
    }
  }

  isZero(): boolean {
    return this.numerator === 0n;
  }

  copy(): Rational {
    return new Rational(this.numerator, this.denominator);
  }
}

function add(left: Rational, right: Rational): Rational {
  return new Rational(
    left.numerator * right.denominator + right.numerator * left.denominator,
    left.denominator * right.denominator,
  );
}

function sub(left: Rational, right: Rational): Rational {
  return new Rational(
    left.numerator * right.denominator - right.numerator * left.denominator,
    left.denominator * right.denominator,
  );
}

function lt(left: Rational, right: Rational): boolean {
  return left.numerator * right.denominator < right.numerator * left.denominator;
}

function le(left: Rational, right: Rational): boolean {
  return !lt(right, left);
}

function ge(left: Rational, right: Rational): boolean {
  return !lt(left, right);
}

export function toDouble(value: Rational): number {
  return Number(value.numerator) / Number(value.denominator);
}

export function safeLcm(left: number, right: number): number {
  if (left <= 0) return Math.max(1, right);
  if (right <= 0) return Math.max(1, left);
  const g = gcdInt(left, right);
  const scaled = Math.trunc(left / g);
  if (BigInt(scaled) > INT64_MAX / BigInt(right)) return 0;
  return scaled * right;
}

export function scaleRationalExact(value: Rational, scale: number): [boolean, number] {
  if (scale <= 0) return [false, 0];
  const scaledNumerator = value.numerator * BigInt(scale);
  if (scaledNumerator % value.denominator !== 0n) return [false, 0];
  return [true, Number(scaledNumerator / value.denominator)];
}

export function scaleRationalRounded(value: Rational, scale: number): number {
  return qround(toDouble(value) * scale);
}

export function scaledSnapError(value: Rational, scaledValue: number, scale: number): number {
  return Math.abs(toDouble(value) - scaledValue / scale);
}

export class SnapResult {
  ok = false;
  p = 0;
  q = 1;

  constructor(ok = false, p = 0, q = 1) {
    this.ok = ok;
    this.p = p;
    this.q = q;
  }
}

function roundDivPositive(num: number, den: number): number {
  return Math.trunc((num + Math.trunc(den / 2)) / den);
}

function largestDivisorOf384AtMost(cap: number): number {
  let chosen = 0;
  for (const q of DIVISORS_OF_384) {
    if (q <= cap) chosen = q;
    else break;
  }
  return chosen;
}

export function snapXOverY(x: number, y: number): SnapResult {
  if (y <= 0) return new SnapResult(false, 0, 0);
  if (SNAP_384_MODULUS % y === 0) return new SnapResult(true, x, y);
  if (y > SNAP_384_MODULUS) {
    const p = roundDivPositive(SNAP_384_MODULUS * x, y);
    return new SnapResult(true, p, SNAP_384_MODULUS);
  }
  const chosenQ = largestDivisorOf384AtMost(4 * y);
  if (chosenQ <= 0) return new SnapResult(false, 0, 0);
  const p = roundDivPositive(chosenQ * x, y);
  return new SnapResult(true, p, chosenQ);
}

export class ChartNormalizationOptions {
  startAtNewMeasure = true;
  reduceTo384Grid = true;

  constructor(init?: Partial<ChartNormalizationOptions>) {
    if (init?.startAtNewMeasure !== undefined) this.startAtNewMeasure = init.startAtNewMeasure;
    if (init?.reduceTo384Grid !== undefined) this.reduceTo384Grid = init.reduceTo384Grid;
  }
}

export class ChartNormalizationResult {
  ok = false;
  text = "";
  errorMessage = "";
  changedCount = 0;
  measureLineCount = 0;
}

export class SimaiTimingMetadata {
  wholeTimeSignatureText = "";
  wholeTimeSignatureNumerator = DEFAULT_METER_NUMERATOR;
  wholeTimeSignatureDenominator = DEFAULT_METER_DENOMINATOR;
  wholeTimeSignatureValid = false;
}

export const BoundaryItemKind = {
  STANDALONE_TEXT: 0,
  BPM: 1,
  TIME_SIGNATURE: 2,
} as const;

export type BoundaryItemKind = (typeof BoundaryItemKind)[keyof typeof BoundaryItemKind];

export class BoundaryItem {
  kind: BoundaryItemKind = BoundaryItemKind.STANDALONE_TEXT;
  text = "";

  constructor(kind: BoundaryItemKind = BoundaryItemKind.STANDALONE_TEXT, text = "") {
    this.kind = kind;
    this.text = text;
  }
}

export type MomentGroups = string[][];

export class MeasureMoment {
  positionWhole: Rational;
  groups: MomentGroups;

  constructor(positionWhole: Rational, groups: MomentGroups) {
    this.positionWhole = positionWhole;
    this.groups = groups;
  }
}

export class MeasureBuilder {
  meterNumerator = DEFAULT_METER_NUMERATOR;
  meterDenominator = DEFAULT_METER_DENOMINATOR;
  startPhaseWhole = new Rational();
  leadingItems: BoundaryItem[] = [];
  trailingItems: BoundaryItem[] = [];
  moments: MeasureMoment[] = [];
}

export class RenderMeasure {
  meterNumerator = DEFAULT_METER_NUMERATOR;
  meterDenominator = DEFAULT_METER_DENOMINATOR;
  startPhaseWhole = new Rational();
  lengthWhole = new Rational();
  leadingItems: BoundaryItem[] = [];
  trailingItems: BoundaryItem[] = [];
  moments: MeasureMoment[] = [];
}

export class NormalizationSeed {
  meterNumerator = DEFAULT_METER_NUMERATOR;
  meterDenominator = DEFAULT_METER_DENOMINATOR;
  startPhaseWhole = new Rational();
  currentBeats = DEFAULT_BEATS;
  currentBpm = DEFAULT_BPM;
}

export class TouchTokenParts {
  prefix = "";
  bracketSuffix = "";
  hasHold = false;
  hasBreak = false;
  hasEx = false;
  hasFirework = false;
  valid = false;
}

export class NoteTokenParts {
  lane = "";
  bracketSuffix = "";
  extraModifiers = "";
  hasHold = false;
  hasBreak = false;
  hasEx = false;
  valid = false;
}

export class SlideSegmentParts {
  text = "";
  segmentBreak = false;
}

export class SlideTokenParts {
  lane = "";
  headExtraModifiers = "";
  headBreak = false;
  headEx = false;
  segments: SlideSegmentParts[] = [];
  valid = false;
}

export class DurationNormalizationOptions {
  allowZeroDuration = false;
  omitZeroDurationBracket = false;

  constructor(allowZeroDuration = false, omitZeroDurationBracket = false) {
    this.allowZeroDuration = allowZeroDuration;
    this.omitZeroDurationBracket = omitZeroDurationBracket;
  }
}

function isPySpace(ch: string): boolean {
  return ch !== "" && /^\s$/u.test(ch);
}

function pyStrip(text: string): string {
  return text.trim();
}

function parsePyInt(text: string): number | null {
  const stripped = pyStrip(text);
  if (!/^[+-]?\d+$/.test(stripped)) return null;
  const value = Number(stripped);
  if (!Number.isFinite(value)) return null;
  return value;
}

function parsePyFloat(text: string): number | null {
  const stripped = pyStrip(text);
  if (!stripped) return null;
  const lower = stripped.toLowerCase();
  if (lower === "inf" || lower === "+inf" || lower === "infinity" || lower === "+infinity") {
    return Infinity;
  }
  if (lower === "-inf" || lower === "-infinity") return -Infinity;
  if (lower === "nan" || lower === "+nan" || lower === "-nan") return Number.NaN;
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(stripped)) return null;
  const value = Number(stripped);
  if (!Number.isFinite(value)) return null;
  return value;
}

function charAt(text: string, index: number): string {
  return text[index] ?? "";
}

export function normalizeTimeSignatureText(numerator: number, denominator: number): string {
  return `${Math.max(1, numerator)}/${Math.max(1, denominator)}`;
}

export function parseTimeSignatureText(text: string): [boolean, number, number, string] {
  const match = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(text);
  if (!match) return [false, 0, 0, ""];
  const numerator = Number(match[1]);
  const denominator = Number(match[2]);
  if (numerator <= 0 || denominator <= 0) return [false, 0, 0, ""];
  return [true, numerator, denominator, `${numerator}/${denominator}`];
}

export function parseInlineTimeSignatureComment(
  line: string,
  commentStartIndex: number,
): [boolean, number, number, string] {
  if (commentStartIndex < 0 || commentStartIndex + 1 >= line.length) {
    return [false, 0, 0, ""];
  }
  if (charAt(line, commentStartIndex) !== "|" || charAt(line, commentStartIndex + 1) !== "|") {
    return [false, 0, 0, ""];
  }
  let index = commentStartIndex;
  while (index + 1 < line.length && line.slice(index, index + 2) === "||") {
    index += 2;
    while (index < line.length && isPySpace(charAt(line, index))) index += 1;
    if (index + 1 >= line.length || line.slice(index, index + 2) !== "||") break;
  }
  return parseTimeSignatureText(line.slice(index));
}

export function isDigitLane(ch: string): boolean {
  return ch.length === 1 && ch >= "1" && ch <= "8";
}

export function isSimpleDigitCluster(token: string): boolean {
  if (token.length <= 1) return false;
  for (const ch of token) {
    if (!isDigitLane(ch)) return false;
  }
  return true;
}

export function isSlideOperatorChar(ch: string): boolean {
  return SLIDE_OPS.includes(ch);
}

export function hasSlideOperator(token: string): boolean {
  for (const ch of token) {
    if (isSlideOperatorChar(ch)) return true;
  }
  return false;
}

export function touchPrefixLength(token: string): number {
  if (!token) return 0;
  const head = charAt(token, 0).toUpperCase();
  if (head === "C") {
    if (token.length >= 2 && (charAt(token, 1) === "1" || charAt(token, 1) === "2")) return 2;
    return 1;
  }
  if (token.length >= 2 && (head === "A" || head === "B" || head === "D" || head === "E") && isDigitLane(charAt(token, 1))) {
    return 2;
  }
  return 0;
}

export function sortedModifierText(modifiers: string): string {
  return [...modifiers].sort((a, b) => a.charCodeAt(0) - b.charCodeAt(0)).join("");
}

export function parsePlainDurationSignature(signature: string): [boolean, Rational] {
  if (signature.includes("#")) return [false, new Rational()];
  const colon = signature.indexOf(":");
  if (colon < 0 || signature.indexOf(":", colon + 1) >= 0) return [false, new Rational()];
  const left = pyStrip(signature.slice(0, colon));
  const right = pyStrip(signature.slice(colon + 1));
  const beats = parsePyInt(left);
  const numerator = parsePyInt(right);
  if (beats === null || numerator === null) return [false, new Rational()];
  if (beats <= 0 || numerator < 0) return [false, new Rational()];
  return [true, new Rational(numerator, beats)];
}

export function normalizePlainDurationSignature(
  signature: string,
  _gridBeats: number,
  reduceTo384Grid: boolean,
  options: DurationNormalizationOptions,
): string {
  const [ok] = parsePlainDurationSignature(signature);
  if (!ok) return signature;
  if (!reduceTo384Grid) return signature;
  const colon = signature.indexOf(":");
  const originalBeats = parsePyInt(signature.slice(0, colon));
  const originalNumerator = parsePyInt(signature.slice(colon + 1));
  if (originalBeats === null || originalNumerator === null) return signature;
  if (originalBeats <= 0 || originalNumerator < 0) return signature;
  if (SNAP_384_MODULUS % originalBeats === 0) return signature;
  const snap = snapXOverY(originalNumerator, originalBeats);
  if (!snap.ok) return signature;
  if (snap.p === 0) {
    if (!options.allowZeroDuration) return `${snap.q}:1`;
    if (options.omitZeroDurationBracket) return "";
    return "1:0";
  }
  return `${snap.q}:${snap.p}`;
}

export function normalizeSingleBracketSuffix(
  bracketSuffix: string,
  gridBeats: number,
  reduceTo384Grid: boolean,
  options: DurationNormalizationOptions,
): string {
  if (!bracketSuffix) return "";
  const openBracket = bracketSuffix.indexOf("[");
  const closeBracket = bracketSuffix.lastIndexOf("]");
  if (openBracket < 0 || closeBracket !== bracketSuffix.length - 1) return bracketSuffix;
  const normalizedSignature = normalizePlainDurationSignature(
    bracketSuffix.slice(openBracket + 1, closeBracket),
    gridBeats,
    reduceTo384Grid,
    options,
  );
  if (!normalizedSignature) return "";
  return `[${normalizedSignature}]`;
}

export function parseTouchTokenParts(token: string): TouchTokenParts | null {
  const parts = new TouchTokenParts();
  const prefixLength = touchPrefixLength(token);
  if (prefixLength <= 0 || prefixLength > token.length) return null;
  const suffix = token.slice(prefixLength);
  const openBracket = suffix.indexOf("[");
  const closeBracket = suffix.lastIndexOf("]");
  if ((openBracket < 0) !== (closeBracket < 0)) return null;
  if (openBracket >= 0 && closeBracket !== suffix.length - 1) return null;
  parts.prefix = token.slice(0, prefixLength);
  parts.bracketSuffix = openBracket >= 0 ? suffix.slice(openBracket) : "";
  const modifierPart = openBracket >= 0 ? suffix.slice(0, openBracket) : suffix;
  for (const ch of modifierPart) {
    const lower = ch.toLowerCase();
    if (lower === "b") parts.hasBreak = true;
    else if (lower === "x") parts.hasEx = true;
    else if (lower === "f") parts.hasFirework = true;
    else if (lower === "h") parts.hasHold = true;
    else if (!isPySpace(ch)) return null;
  }
  if (parts.bracketSuffix) {
    if (!parts.hasHold) return null;
  } else if (parts.hasHold) {
    return null;
  }
  parts.valid = true;
  return parts;
}

export function parseNoteTokenParts(token: string): NoteTokenParts | null {
  const parts = new NoteTokenParts();
  if (!token || !isDigitLane(charAt(token, 0)) || hasSlideOperator(token) || isSimpleDigitCluster(token)) {
    return null;
  }
  const openBracket = token.indexOf("[");
  const closeBracket = token.lastIndexOf("]");
  if ((openBracket < 0) !== (closeBracket < 0)) return null;
  if (openBracket >= 0 && closeBracket !== token.length - 1) return null;
  const core = openBracket >= 0 ? token.slice(0, openBracket) : token;
  if (!core || !isDigitLane(charAt(core, 0))) return null;
  parts.lane = charAt(core, 0);
  parts.bracketSuffix = openBracket >= 0 ? token.slice(openBracket) : "";
  const extras: string[] = [];
  for (const ch of core.slice(1)) {
    const lower = ch.toLowerCase();
    if (lower === "b") parts.hasBreak = true;
    else if (lower === "x") parts.hasEx = true;
    else if (lower === "h") parts.hasHold = true;
    else if (!isPySpace(ch)) extras.push(ch);
  }
  parts.extraModifiers = extras.join("");
  if (parts.bracketSuffix && !parts.hasHold) return null;
  if (!parts.bracketSuffix && parts.hasHold) return null;
  parts.valid = true;
  return parts;
}

export function parseSlideTokenParts(token: string): SlideTokenParts | null {
  const parts = new SlideTokenParts();
  if (!token || !isDigitLane(charAt(token, 0)) || !hasSlideOperator(token)) return null;
  parts.lane = charAt(token, 0);
  let prefixLength = 0;
  while (1 + prefixLength < token.length) {
    const ch = charAt(token, 1 + prefixLength);
    const lower = ch.toLowerCase();
    if (lower === "b") {
      parts.headBreak = true;
      prefixLength += 1;
      continue;
    }
    if (lower === "x") {
      parts.headEx = true;
      prefixLength += 1;
      continue;
    }
    if (lower === "h") return null;
    if (ch === "@" || ch === "?" || ch === "!") {
      parts.headExtraModifiers += ch;
      prefixLength += 1;
      continue;
    }
    break;
  }
  const remainder = token.slice(1 + prefixLength);
  if (!remainder) return null;
  for (const raw of remainder.split("*")) {
    const seg = new SlideSegmentParts();
    const chars: string[] = [];
    for (const ch of raw) {
      if (ch.toLowerCase() === "b") {
        seg.segmentBreak = true;
        continue;
      }
      chars.push(ch);
    }
    seg.text = chars.join("");
    parts.segments.push(seg);
  }
  if (parts.segments.length === 0) return null;
  parts.valid = true;
  return parts;
}

export function buildTouchToken(parts: TouchTokenParts): string {
  let token = parts.prefix;
  if (parts.hasBreak) token += "b";
  if (parts.hasEx) token += "x";
  if (parts.hasHold) token += "h";
  if (parts.hasFirework) token += "f";
  token += parts.bracketSuffix;
  return token;
}

export function buildNoteToken(parts: NoteTokenParts): string {
  let token = parts.lane;
  token += sortedModifierText(parts.extraModifiers);
  if (parts.hasBreak) token += "b";
  if (parts.hasEx) token += "x";
  if (parts.hasHold) token += "h";
  token += parts.bracketSuffix;
  return token;
}

export function buildSlideToken(parts: SlideTokenParts): string {
  let token = parts.lane;
  token += sortedModifierText(parts.headExtraModifiers);
  if (parts.headBreak) token += "b";
  if (parts.headEx) token += "x";
  for (let index = 0; index < parts.segments.length; index++) {
    const seg = parts.segments[index]!;
    if (index > 0) token += "*";
    let segText = seg.text;
    if (seg.segmentBreak) {
      const firstBracket = segText.indexOf("[");
      if (firstBracket >= 0) {
        segText = `${segText.slice(0, firstBracket)}b${segText.slice(firstBracket)}`;
      } else {
        segText += "b";
      }
    }
    token += segText;
  }
  return token;
}

export function canonicalizeToken(token: string): string {
  const trimmed = pyStrip(token);
  if (!trimmed) return "";
  const touch = parseTouchTokenParts(trimmed);
  if (touch?.valid) return buildTouchToken(touch);
  const note = parseNoteTokenParts(trimmed);
  if (note?.valid) return buildNoteToken(note);
  const slide = parseSlideTokenParts(trimmed);
  if (slide?.valid) return buildSlideToken(slide);
  return trimmed;
}

export function renderTokenForGrid(token: string, gridBeats: number, reduceTo384Grid: boolean): string {
  const trimmed = pyStrip(token);
  if (!trimmed) return "";
  const touch = parseTouchTokenParts(trimmed);
  if (touch?.valid) {
    touch.bracketSuffix = normalizeSingleBracketSuffix(
      touch.bracketSuffix,
      gridBeats,
      reduceTo384Grid,
      new DurationNormalizationOptions(true, false),
    );
    return buildTouchToken(touch);
  }
  const note = parseNoteTokenParts(trimmed);
  if (note?.valid) {
    note.bracketSuffix = normalizeSingleBracketSuffix(
      note.bracketSuffix,
      gridBeats,
      reduceTo384Grid,
      new DurationNormalizationOptions(true, true),
    );
    return buildNoteToken(note);
  }
  const slide = parseSlideTokenParts(trimmed);
  if (slide?.valid) {
    for (const seg of slide.segments) {
      const openBracket = seg.text.indexOf("[");
      if (openBracket >= 0) {
        const normalizedBracket = normalizeSingleBracketSuffix(
          seg.text.slice(openBracket),
          gridBeats,
          reduceTo384Grid,
          new DurationNormalizationOptions(false, false),
        );
        seg.text = seg.text.slice(0, openBracket) + normalizedBracket;
      }
    }
    return buildSlideToken(slide);
  }
  return trimmed;
}

export function normalizedMomentGroups(groups: MomentGroups): MomentGroups {
  const normalized: MomentGroups = [];
  for (const group of groups) {
    const rendered = group.map((token) => pyStrip(token)).filter((token) => token);
    if (rendered.length > 0) normalized.push(rendered);
  }
  return normalized;
}

export function appendMomentGroups(target: MomentGroups, extra: MomentGroups): void {
  for (const group of extra) {
    if (group.length > 0) target.push(group);
  }
}

export function buildMomentText(groups: MomentGroups, gridBeats: number, reduceTo384Grid: boolean): string {
  const renderedGroups: string[] = [];
  for (const group of groups) {
    const renderedTokens: string[] = [];
    for (const token of group) {
      const rendered = renderTokenForGrid(token, gridBeats, reduceTo384Grid);
      if (rendered) renderedTokens.push(rendered);
    }
    if (renderedTokens.length > 0) renderedGroups.push(renderedTokens.join("/"));
  }
  return renderedGroups.join("`");
}

export function isTerminalMarkerText(text: string): boolean {
  return pyStrip(text).toLowerCase() === "e";
}

export function lineTailIsTerminalMarker(line: string, startIndex: number): boolean {
  if (startIndex < 0 || startIndex >= line.length) return false;
  let tail = line.slice(startIndex);
  const commentIndex = tail.indexOf("||");
  if (commentIndex >= 0) tail = tail.slice(0, commentIndex);
  return isTerminalMarkerText(tail);
}

export function followingTextRedefinesBeatsBeforeUse(remainder: string): boolean {
  for (const ch of remainder) {
    if (ch === "{") return true;
    if (ch === ",") return false;
  }
  return false;
}

export function measureLengthWhole(meterNumerator: number, meterDenominator: number): Rational {
  return new Rational(Math.max(1, meterNumerator), Math.max(1, meterDenominator));
}

export function normalizeMeasurePhaseWhole(
  phaseWhole: Rational,
  meterNumerator: number,
  meterDenominator: number,
): Rational {
  const measureLength = measureLengthWhole(meterNumerator, meterDenominator);
  let normalized = phaseWhole.copy();
  while (ge(normalized, measureLength)) normalized = sub(normalized, measureLength);
  while (lt(normalized, new Rational(0, 1))) normalized = add(normalized, measureLength);
  return normalized;
}

export function appendBoundaryItems(lines: string[], items: BoundaryItem[]): void {
  let index = 0;
  while (index < items.length) {
    const item = items[index]!;
    if (item.kind === BoundaryItemKind.BPM || item.kind === BoundaryItemKind.TIME_SIGNATURE) {
      let bpmText = item.kind === BoundaryItemKind.BPM ? item.text : "";
      let timeSignatureText = item.kind === BoundaryItemKind.TIME_SIGNATURE ? item.text : "";
      let consumed = 1;
      if (index + 1 < items.length) {
        const nxt = items[index + 1]!;
        const complementary =
          (item.kind === BoundaryItemKind.BPM && nxt.kind === BoundaryItemKind.TIME_SIGNATURE) ||
          (item.kind === BoundaryItemKind.TIME_SIGNATURE && nxt.kind === BoundaryItemKind.BPM);
        if (complementary) {
          if (nxt.kind === BoundaryItemKind.BPM) bpmText = nxt.text;
          else timeSignatureText = nxt.text;
          consumed = 2;
        }
      }
      if (bpmText && timeSignatureText) lines.push(`${bpmText} ${timeSignatureText}`);
      else if (bpmText) lines.push(bpmText);
      else if (timeSignatureText) lines.push(timeSignatureText);
      index += consumed;
      continue;
    }
    lines.push(item.text);
    index += 1;
  }
}

export function renderMeasureLineApproximate(measure: RenderMeasure): string {
  const measureGridLength = Math.max(1, qround(toDouble(measure.lengthWhole) * 384.0));
  const startPhaseGrid = Math.max(0, qround(toDouble(measure.startPhaseWhole) * 384.0));
  const endPhaseGrid = startPhaseGrid + measureGridLength;
  const beatGrid = measure.meterDenominator > 0 ? Math.max(1, qround(384.0 / measure.meterDenominator)) : 0;

  const momentAbsoluteGrids = measure.moments.map(
    (moment) =>
      startPhaseGrid + qbound(0, qround(toDouble(moment.positionWhole) * 384.0), measureGridLength),
  );

  let line = "";
  let lastSegmentBeats = 0;
  let segmentStartGrid = startPhaseGrid;
  while (segmentStartGrid < endPhaseGrid) {
    let segmentEndGrid = endPhaseGrid;
    if (beatGrid > 0) {
      const nextBeatIndex = Math.trunc(segmentStartGrid / beatGrid) + 1;
      segmentEndGrid = Math.min(endPhaseGrid, nextBeatIndex * beatGrid);
    }
    const segmentLengthGrid = Math.max(1, segmentEndGrid - segmentStartGrid);

    const segmentMomentPositions: Rational[] = [];
    const segmentMomentIndices: number[] = [];
    for (let index = 0; index < momentAbsoluteGrids.length; index++) {
      const absoluteGrid = momentAbsoluteGrids[index]!;
      if (absoluteGrid < segmentStartGrid || absoluteGrid >= segmentEndGrid) continue;
      segmentMomentPositions.push(new Rational(absoluteGrid - segmentStartGrid, 384));
      segmentMomentIndices.push(index);
    }

    let segmentQ = 0;
    for (const momentIndex of segmentMomentIndices) {
      const moment = measure.moments[momentIndex]!;
      const snap = snapXOverY(Number(moment.positionWhole.numerator), Number(moment.positionWhole.denominator));
      if (!snap.ok || snap.q <= 0) continue;
      segmentQ = segmentQ === 0 ? snap.q : safeLcm(segmentQ, snap.q);
      if (segmentQ <= 0 || segmentQ > SNAP_384_MODULUS) {
        segmentQ = SNAP_384_MODULUS;
        break;
      }
    }
    if (segmentQ === 0) segmentQ = 1;
    if (segmentQ <= 16 && 16 % segmentQ === 0) segmentQ = 16;
    if (measure.meterDenominator > 0) {
      const aligned = safeLcm(segmentQ, measure.meterDenominator);
      if (aligned > 0 && aligned <= SNAP_384_MODULUS && SNAP_384_MODULUS % aligned === 0) {
        segmentQ = aligned;
      } else {
        segmentQ = SNAP_384_MODULUS;
      }
    }
    const beats = segmentQ;

    const slotCount = Math.max(1, qround(toDouble(new Rational(segmentLengthGrid, 384)) * beats));
    const slotGroups: MomentGroups[] = Array.from({ length: slotCount }, () => []);
    for (let localIndex = 0; localIndex < segmentMomentIndices.length; localIndex++) {
      const momentIndex = segmentMomentIndices[localIndex]!;
      const scaled = scaleRationalRounded(segmentMomentPositions[localIndex]!, beats);
      const slotIndex = qbound(0, scaled, slotCount - 1);
      appendMomentGroups(slotGroups[slotIndex]!, measure.moments[momentIndex]!.groups);
    }

    if (!line || beats !== lastSegmentBeats) {
      line += `{${beats}}`;
      lastSegmentBeats = beats;
    }
    for (const slotGroup of slotGroups) {
      line += buildMomentText(slotGroup, beats, true);
      line += ",";
    }
    if (segmentEndGrid < endPhaseGrid && beatGrid > 0 && segmentEndGrid % beatGrid === 0) {
      line += " ";
    }
    segmentStartGrid = segmentEndGrid;
  }

  return line.trim();
}

export function beatBoundaryPositions(measure: RenderMeasure): Rational[] {
  const boundaries: Rational[] = [];
  const beatLength = new Rational(1, Math.max(1, measure.meterDenominator));
  const absoluteStart = measure.startPhaseWhole;
  const absoluteEnd = add(measure.startPhaseWhole, measure.lengthWhole);
  const beatIndex = floorDiv(
    absoluteStart.numerator * beatLength.denominator,
    absoluteStart.denominator * beatLength.numerator,
  );
  let candidate = new Rational((beatIndex + 1n) * beatLength.numerator, beatLength.denominator);
  while (lt(candidate, absoluteEnd)) {
    boundaries.push(sub(candidate, absoluteStart));
    candidate = add(candidate, beatLength);
  }
  return boundaries;
}

export function chooseExactBeatsForRange(measure: RenderMeasure, start: Rational, end: Rational): number {
  let beats = 1;
  const chunkLength = sub(end, start);
  beats = safeLcm(beats, Number(chunkLength.denominator));
  if (beats <= 0) return 0;
  for (const moment of measure.moments) {
    if (lt(moment.positionWhole, start) || ge(moment.positionWhole, end)) continue;
    const relative = sub(moment.positionWhole, start);
    beats = safeLcm(beats, Number(relative.denominator));
    if (beats <= 0 || beats > INT32_MAX) return 0;
  }
  return Math.max(1, beats);
}

export function renderExactChunk(measure: RenderMeasure, start: Rational, end: Rational, beats: number): string {
  const [ok, slotCount64] = scaleRationalExact(sub(end, start), beats);
  if (!ok || slotCount64 <= 0) return "";
  const slotCount = Math.min(slotCount64, INT32_MAX);
  const slotGroups: MomentGroups[] = Array.from({ length: slotCount }, () => []);
  for (const moment of measure.moments) {
    if (lt(moment.positionWhole, start) || ge(moment.positionWhole, end)) continue;
    const [exactOk, scaled] = scaleRationalExact(sub(moment.positionWhole, start), beats);
    if (!exactOk) continue;
    const slotIndex = qbound(0, scaled, slotCount - 1);
    appendMomentGroups(slotGroups[slotIndex]!, moment.groups);
  }
  let text = `{${beats}}`;
  for (const slotGroup of slotGroups) {
    text += buildMomentText(slotGroup, beats, false);
    text += ",";
  }
  return text;
}

export function renderMeasureLineExact(measure: RenderMeasure): string {
  let line = "";
  let lastBeats = 0;
  let cursor = new Rational(0, 1);
  const boundaries = beatBoundaryPositions(measure);
  let boundaryIndex = 0;

  while (lt(cursor, measure.lengthWhole)) {
    let chosenEnd = measure.lengthWhole.copy();
    let chosenEndsAtBeatBoundary = false;
    let chosenBeats = 0;

    const candidates: Array<[Rational, boolean]> = [];
    for (let index = boundaryIndex; index < boundaries.length; index++) {
      if (le(boundaries[index]!, cursor)) continue;
      candidates.push([boundaries[index]!, true]);
    }
    candidates.push([measure.lengthWhole, false]);

    let minimalBeats = INT32_MAX;
    for (const [candidateEnd, endsAtBoundary] of candidates) {
      const candidateBeats = chooseExactBeatsForRange(measure, cursor, candidateEnd);
      if (candidateBeats <= 0) continue;
      if (candidateBeats < minimalBeats) {
        minimalBeats = candidateBeats;
        chosenEnd = candidateEnd;
        chosenEndsAtBeatBoundary = endsAtBoundary;
        chosenBeats = candidateBeats;
      }
    }

    if (chosenBeats <= 0) break;

    const chunkText = renderExactChunk(measure, cursor, chosenEnd, chosenBeats);
    if (!chunkText) break;
    if (!line || chosenBeats !== lastBeats) line += chunkText;
    else line += chunkText.slice(chunkText.indexOf("}") + 1);
    lastBeats = chosenBeats;

    if (chosenEndsAtBeatBoundary && lt(chosenEnd, measure.lengthWhole)) line += " ";
    cursor = chosenEnd;
    while (boundaryIndex < boundaries.length && le(boundaries[boundaryIndex]!, cursor)) {
      boundaryIndex += 1;
    }
  }

  return line.trim();
}

export function renderMeasureLine(measure: RenderMeasure, options: ChartNormalizationOptions): string {
  if (!options.reduceTo384Grid) {
    for (const moment of measure.moments) {
      const denom = Number(moment.positionWhole.denominator);
      if (denom > 0 && MAX_SNAP_SUBDIVISION_BEATS % denom !== 0) {
        return renderMeasureLineExact(measure);
      }
    }
  }
  return renderMeasureLineApproximate(measure);
}

export function seedFromTimingMetadata(timingMetadata: SimaiTimingMetadata | null = null): NormalizationSeed {
  const seed = new NormalizationSeed();
  if (timingMetadata?.wholeTimeSignatureValid) {
    seed.meterNumerator = timingMetadata.wholeTimeSignatureNumerator;
    seed.meterDenominator = timingMetadata.wholeTimeSignatureDenominator;
  }
  return seed;
}

export function scanNormalizationSeed(
  prefix: string,
  timingMetadata: SimaiTimingMetadata | null = null,
): NormalizationSeed {
  const seed = seedFromTimingMetadata(timingMetadata);
  let currentPhase = new Rational();

  const advanceByComma = (): void => {
    currentPhase = add(currentPhase, new Rational(1, Math.max(1, seed.currentBeats)));
    const measureLength = measureLengthWhole(seed.meterNumerator, seed.meterDenominator);
    while (ge(currentPhase, measureLength)) currentPhase = sub(currentPhase, measureLength);
  };

  for (const rawLine of prefix.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (isTerminalMarkerText(line)) break;
    let index = 0;
    while (index < line.length) {
      const ch = charAt(line, index);
      if (ch === "|" && index + 1 < line.length && charAt(line, index + 1) === "|") {
        const [ok, numerator, denominator] = parseInlineTimeSignatureComment(line, index);
        if (ok) {
          seed.meterNumerator = Math.max(1, numerator);
          seed.meterDenominator = Math.max(1, denominator);
          currentPhase = new Rational();
        }
        break;
      }
      if (isPySpace(ch) || ch === "/") {
        index += 1;
        continue;
      }
      if (ch === "(") {
        const close = line.indexOf(")", index + 1);
        if (close < 0) break;
        const bpmText = pyStrip(line.slice(index + 1, close));
        const parsedBpm = parsePyFloat(bpmText);
        if (parsedBpm !== null) {
          seed.currentBpm = parsedBpm;
          currentPhase = new Rational();
        }
        index = close + 1;
        continue;
      }
      if (ch === "{") {
        const close = line.indexOf("}", index + 1);
        if (close < 0) break;
        const beatsText = pyStrip(line.slice(index + 1, close));
        const parsedBeats = parsePyInt(beatsText) ?? 0;
        if (parsedBeats > 0) seed.currentBeats = parsedBeats;
        index = close + 1;
        continue;
      }
      if (ch === "<" && line.slice(index, index + 4) === "<HS*") {
        const close = line.indexOf(">", index + 4);
        if (close < 0) break;
        index = close + 1;
        continue;
      }
      if (ch === "`") {
        index += 1;
        continue;
      }
      if (ch === ",") {
        advanceByComma();
        index += 1;
        continue;
      }
      if ((ch === "E" || ch === "e") && lineTailIsTerminalMarker(line, index)) break;
      index += 1;
    }
  }

  seed.startPhaseWhole = normalizeMeasurePhaseWhole(currentPhase, seed.meterNumerator, seed.meterDenominator);
  return seed;
}

export function normalizeChartFragment(
  inputText: string,
  seed: NormalizationSeed,
  options: ChartNormalizationOptions | null = null,
  flags: {
    appendTerminalMarker?: boolean;
    injectLeadingTimeSignature?: boolean;
    appendTrailingBeatsMarker?: boolean;
  } = {},
): ChartNormalizationResult {
  const opts = options ?? new ChartNormalizationOptions();
  const appendTerminalMarker = flags.appendTerminalMarker ?? true;
  const injectLeadingTimeSignature = flags.injectLeadingTimeSignature ?? false;
  const appendTrailingBeatsMarker = flags.appendTrailingBeatsMarker ?? true;
  const result = new ChartNormalizationResult();

  const renderedMeasures: RenderMeasure[] = [];
  let currentMeasure = new MeasureBuilder();
  currentMeasure.meterNumerator = seed.meterNumerator;
  currentMeasure.meterDenominator = seed.meterDenominator;
  currentMeasure.startPhaseWhole = opts.startAtNewMeasure ? new Rational() : seed.startPhaseWhole.copy();
  if (injectLeadingTimeSignature) {
    currentMeasure.leadingItems.push(
      new BoundaryItem(
        BoundaryItemKind.TIME_SIGNATURE,
        `|| ${normalizeTimeSignatureText(seed.meterNumerator, seed.meterDenominator)}`,
      ),
    );
  }

  let currentPositionWhole = new Rational();
  let currentBeats = Math.max(1, seed.currentBeats);
  let currentBpm = seed.currentBpm;
  let token = "";
  let currentGroupTokens: string[] = [];
  let currentGroups: string[][] = [];

  const flushToken = (): void => {
    if (!token) return;
    const canonical = canonicalizeToken(token);
    if (canonical) currentGroupTokens.push(canonical);
    token = "";
  };

  const finalizeGroup = (): void => {
    if (currentGroupTokens.length > 0) {
      currentGroups.push(currentGroupTokens);
      currentGroupTokens = [];
    }
  };

  const flushMoment = (): void => {
    flushToken();
    finalizeGroup();
    const groups = normalizedMomentGroups(currentGroups);
    if (groups.length > 0) {
      currentMeasure.moments.push(new MeasureMoment(currentPositionWhole.copy(), groups));
    }
    currentGroups = [];
  };

  const appendRenderedMeasure = (lengthWhole: Rational): void => {
    if (
      lengthWhole.isZero() &&
      currentMeasure.leadingItems.length === 0 &&
      currentMeasure.trailingItems.length === 0 &&
      currentMeasure.moments.length === 0
    ) {
      return;
    }
    const rendered = new RenderMeasure();
    rendered.meterNumerator = currentMeasure.meterNumerator;
    rendered.meterDenominator = currentMeasure.meterDenominator;
    rendered.startPhaseWhole = currentMeasure.startPhaseWhole.copy();
    rendered.lengthWhole = lengthWhole.copy();
    rendered.leadingItems = [...currentMeasure.leadingItems];
    rendered.trailingItems = [...currentMeasure.trailingItems];
    rendered.moments = [...currentMeasure.moments];
    renderedMeasures.push(rendered);
  };

  const beginFreshMeasure = (
    meterNumerator: number,
    meterDenominator: number,
    startPhaseWhole: Rational | null = null,
  ): void => {
    const startPhase = startPhaseWhole ?? new Rational();
    currentMeasure = new MeasureBuilder();
    currentMeasure.meterNumerator = Math.max(1, meterNumerator);
    currentMeasure.meterDenominator = Math.max(1, meterDenominator);
    currentMeasure.startPhaseWhole = normalizeMeasurePhaseWhole(
      startPhase,
      Math.max(1, meterNumerator),
      Math.max(1, meterDenominator),
    );
    currentPositionWhole = new Rational();
  };

  const currentRemainingMeasureLength = (): Rational =>
    sub(measureLengthWhole(currentMeasure.meterNumerator, currentMeasure.meterDenominator), currentMeasure.startPhaseWhole);

  const appendBoundaryItem = (item: BoundaryItem): void => {
    flushMoment();
    if (currentMeasure.moments.length > 0 || !currentPositionWhole.isZero()) {
      currentMeasure.trailingItems.push(item);
      return;
    }
    currentMeasure.leadingItems.push(item);
  };

  const restartMeasureAtCurrentPosition = (
    item: BoundaryItem,
    nextMeterNumerator: number,
    nextMeterDenominator: number,
  ): void => {
    flushMoment();
    if (currentMeasure.moments.length > 0 || !currentPositionWhole.isZero()) {
      appendRenderedMeasure(currentPositionWhole.copy());
      beginFreshMeasure(nextMeterNumerator, nextMeterDenominator);
    } else {
      currentMeasure.meterNumerator = Math.max(1, nextMeterNumerator);
      currentMeasure.meterDenominator = Math.max(1, nextMeterDenominator);
      currentMeasure.startPhaseWhole = new Rational();
    }
    currentMeasure.leadingItems.push(item);
  };

  const splitMeasureAtCurrentPosition = (item: BoundaryItem): void => {
    flushMoment();
    if (currentMeasure.moments.length > 0 || !currentPositionWhole.isZero()) {
      const carryNum = currentMeasure.meterNumerator;
      const carryDen = currentMeasure.meterDenominator;
      const nextStart = add(currentMeasure.startPhaseWhole, currentPositionWhole);
      appendRenderedMeasure(currentPositionWhole.copy());
      beginFreshMeasure(carryNum, carryDen, nextStart);
    }
    currentMeasure.leadingItems.push(item);
  };

  const advanceByComma = (): void => {
    flushMoment();
    currentPositionWhole = add(currentPositionWhole, new Rational(1, Math.max(1, currentBeats)));
    while (ge(currentPositionWhole, currentRemainingMeasureLength())) {
      const carryNum = currentMeasure.meterNumerator;
      const carryDen = currentMeasure.meterDenominator;
      const completed = currentRemainingMeasureLength();
      const overflow = sub(currentPositionWhole, completed);
      appendRenderedMeasure(completed);
      beginFreshMeasure(carryNum, carryDen);
      currentPositionWhole = overflow;
    }
  };

  for (const rawLine of inputText.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (isTerminalMarkerText(line)) {
      finalizeGroup();
      continue;
    }

    let terminatedByComment = false;
    let index = 0;
    while (index < line.length) {
      const ch = charAt(line, index);

      if (ch === "|" && index + 1 < line.length && charAt(line, index + 1) === "|") {
        flushToken();
        finalizeGroup();
        const [ok, numerator, denominator, normalizedText] = parseInlineTimeSignatureComment(line, index);
        if (ok) {
          restartMeasureAtCurrentPosition(
            new BoundaryItem(BoundaryItemKind.TIME_SIGNATURE, `|| ${normalizedText}`),
            numerator,
            denominator,
          );
        } else {
          splitMeasureAtCurrentPosition(new BoundaryItem(BoundaryItemKind.STANDALONE_TEXT, pyStrip(line.slice(index))));
        }
        terminatedByComment = true;
        break;
      }

      if (isPySpace(ch)) {
        flushToken();
        index += 1;
        continue;
      }

      if (ch === "(") {
        flushToken();
        finalizeGroup();
        const close = line.indexOf(")", index + 1);
        if (close < 0) break;
        const bpmText = pyStrip(line.slice(index + 1, close));
        const parsedBpm = parsePyFloat(bpmText);
        if (parsedBpm !== null) {
          restartMeasureAtCurrentPosition(
            new BoundaryItem(BoundaryItemKind.BPM, `(${bpmText})`),
            currentMeasure.meterNumerator,
            currentMeasure.meterDenominator,
          );
          currentBpm = parsedBpm;
        }
        index = close + 1;
        continue;
      }

      if (ch === "{") {
        flushToken();
        finalizeGroup();
        const close = line.indexOf("}", index + 1);
        if (close < 0) break;
        const beatsText = pyStrip(line.slice(index + 1, close));
        const parsedBeats = parsePyInt(beatsText) ?? 0;
        if (parsedBeats > 0) currentBeats = parsedBeats;
        index = close + 1;
        continue;
      }

      if (ch === "<" && line.slice(index, index + 4) === "<HS*") {
        flushToken();
        finalizeGroup();
        const close = line.indexOf(">", index + 4);
        if (close < 0) break;
        appendBoundaryItem(new BoundaryItem(BoundaryItemKind.STANDALONE_TEXT, pyStrip(line.slice(index, close + 1))));
        index = close + 1;
        continue;
      }

      if (ch === "/") {
        flushToken();
        index += 1;
        continue;
      }

      if (ch === "`") {
        flushToken();
        finalizeGroup();
        index += 1;
        continue;
      }

      if (ch === ",") {
        advanceByComma();
        index += 1;
        continue;
      }

      if (!token && (ch === "E" || ch === "e") && lineTailIsTerminalMarker(line, index)) {
        flushToken();
        finalizeGroup();
        break;
      }

      token += ch;
      index += 1;
    }

    flushToken();
    if (!terminatedByComment) finalizeGroup();
  }

  flushMoment();
  if (
    currentMeasure.moments.length > 0 ||
    !currentPositionWhole.isZero() ||
    currentMeasure.leadingItems.length > 0 ||
    currentMeasure.trailingItems.length > 0
  ) {
    appendRenderedMeasure(currentPositionWhole.copy());
  }

  const outputLines: string[] = [];
  let emittedMeasureLines = 0;
  let sectionMeasureIndex = 0;
  for (const measure of renderedMeasures) {
    const startsNewSection = measure.leadingItems.some(
      (item) => item.kind === BoundaryItemKind.TIME_SIGNATURE || item.kind === BoundaryItemKind.BPM,
    );
    if (startsNewSection) sectionMeasureIndex = 0;
    appendBoundaryItems(outputLines, measure.leadingItems);
    if (!measure.lengthWhole.isZero() || measure.moments.length > 0) {
      outputLines.push(renderMeasureLine(measure, opts));
      emittedMeasureLines += 1;
      sectionMeasureIndex += 1;
    }
    appendBoundaryItems(outputLines, measure.trailingItems);
    if (sectionMeasureIndex > 0 && sectionMeasureIndex % 4 === 0) outputLines.push("");
  }
  while (outputLines.length > 0 && outputLines[outputLines.length - 1] === "") outputLines.pop();

  if (!appendTerminalMarker && appendTrailingBeatsMarker) {
    const targetBeats = Math.max(1, currentBeats);
    let lastEmittedBeats = -1;
    for (let i = outputLines.length - 1; i >= 0; i--) {
      const line = outputLines[i]!;
      const closeBrace = line.lastIndexOf("}");
      if (closeBrace < 0) continue;
      const openBrace = line.lastIndexOf("{", closeBrace);
      if (openBrace < 0) continue;
      const beats = parsePyInt(line.slice(openBrace + 1, closeBrace));
      if (beats !== null && beats > 0) {
        lastEmittedBeats = beats;
        break;
      }
    }
    if (lastEmittedBeats !== targetBeats) outputLines.push(`{${targetBeats}}`);
  }

  if (appendTerminalMarker) outputLines.push("E");

  result.ok = true;
  result.text = outputLines.join("\n");
  result.measureLineCount = emittedMeasureLines;
  result.changedCount = result.text === inputText ? 0 : Math.max(1, emittedMeasureLines);
  void currentBpm;
  return result;
}

export function normalizeChartText(
  inputText: string,
  timingMetadata: SimaiTimingMetadata | null = null,
  options: ChartNormalizationOptions | null = null,
): ChartNormalizationResult {
  return normalizeChartFragment(inputText, seedFromTimingMetadata(timingMetadata), options ?? new ChartNormalizationOptions(), {
    appendTerminalMarker: true,
    injectLeadingTimeSignature: false,
  });
}

export function normalizeChartSelectionText(
  fullText: string,
  selectionStart: number,
  selectionEnd: number,
  timingMetadata: SimaiTimingMetadata | null = null,
  options: ChartNormalizationOptions | null = null,
): ChartNormalizationResult {
  const opts = options ?? new ChartNormalizationOptions();
  if (selectionStart < 0 || selectionEnd < selectionStart || selectionEnd > fullText.length) {
    const result = new ChartNormalizationResult();
    result.errorMessage = "Invalid selection range.";
    return result;
  }

  const seed = scanNormalizationSeed(fullText.slice(0, selectionStart), timingMetadata);
  const shouldInject = opts.startAtNewMeasure && !seed.startPhaseWhole.isZero();
  if (opts.startAtNewMeasure) seed.startPhaseWhole = new Rational();
  const appendTrailing = !followingTextRedefinesBeatsBeforeUse(fullText.slice(selectionEnd));
  return normalizeChartFragment(fullText.slice(selectionStart, selectionEnd), seed, opts, {
    appendTerminalMarker: false,
    injectLeadingTimeSignature: shouldInject,
    appendTrailingBeatsMarker: appendTrailing,
  });
}
