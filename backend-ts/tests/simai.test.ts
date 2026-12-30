import { describe, expect, test } from "bun:test";
import {
  ChartNormalizationOptions,
  normalizeChartText,
  snapXOverY,
} from "../src/modules/simai/chartNormalization.ts";
import { formatMaidataBytes, formatMaidataText } from "../src/modules/simai/index.ts";

describe("snapXOverY", () => {
  test("matches MiaCode table", () => {
    const r5 = snapXOverY(1, 5);
    expect(r5.ok && r5.q === 16 && r5.p === 3).toBe(true);
    const r7 = snapXOverY(1, 7);
    expect(r7.ok && r7.q === 24 && r7.p === 3).toBe(true);
    const r28 = snapXOverY(1, 28);
    expect(r28.ok && r28.q === 96 && r28.p === 3).toBe(true);
    const rDiv = snapXOverY(3, 16);
    expect(rDiv.ok && rDiv.q === 16 && rDiv.p === 3).toBe(true);
    const rBig = snapXOverY(1, 2000);
    expect(rBig.ok && rBig.q === 384 && rBig.p === 0).toBe(true);
  });
});

describe("normalizeChartText", () => {
  test("canonicalizes touch hold modifier order", () => {
    const result = normalizeChartText("A1fh[4:1],,,,\nE");
    expect(result.ok).toBe(true);
    expect(result.text).toBe("{16}A1hf[4:1],,,, ,,,, ,,,, ,,,,\nE");
  });

  test("leaves 384-divisor and hash durations", () => {
    const result = normalizeChartText("A1fh[24:6]/1h[8:0]/1-5[24:3]/1-5[120#24:3],,,,\nE");
    expect(result.ok).toBe(true);
    expect(result.text).toBe("{16}A1hf[24:6]/1h[8:0]/1-5[24:3]/1-5[120#24:3],,,, ,,,, ,,,, ,,,,\nE");
  });

  test("collapses zero-length note holds", () => {
    const result = normalizeChartText(
      "{16}2h[2000:1],7h[2000:1],3h[2000:1],6h[2000:1], " +
        "1h[2000:1],5h[2000:1],8h[2000:1],4h[2000:1], " +
        "7h[2000:1]/3h[2000:1],8h[2000:1]/4h[2000:1],5h[2000:1]/1h[2000:1],2h[2000:1]/6h[2000:1], " +
        "3h[2000:1]/7-3[1:3],8h[2000:1]/4h[2000:1],5h[2000:1]/1h[2000:1],6h[2000:1]/2h[2000:1],\nE",
    );
    expect(result.ok).toBe(true);
    expect(result.text).toBe(
      "{16}2h,7h,3h,6h, 1h,5h,8h,4h, 7h/3h,8h/4h,5h/1h,2h/6h, 3h/7-3[1:3],8h/4h,5h/1h,6h/2h,\nE",
    );
  });

  test("snaps non-384 hold and slide durations", () => {
    const hold = normalizeChartText("1h[7:1],,,,\nE");
    expect(hold.ok).toBe(true);
    expect(hold.text).toBe("{16}1h[24:3],,,, ,,,, ,,,, ,,,,\nE");

    const slide = normalizeChartText("1-5[5:1],,,,\nE");
    expect(slide.ok).toBe(true);
    expect(slide.text).toBe("{16}1-5[16:3],,,, ,,,, ,,,, ,,,,\nE");

    const mixed = normalizeChartText("1h[500:1]/1-5[500:1]/1-5[2000:1],,,,\nE");
    expect(mixed.ok).toBe(true);
    expect(mixed.text).toBe("{16}1h[384:1]/1-5[384:1]/1-5[384:1],,,, ,,,, ,,,, ,,,,\nE");
  });

  test("routes non-384 subdivisions", () => {
    expect(normalizeChartText("{7}1,2,3,4,5,6,7,\nE").text.startsWith("{24}")).toBe(true);
    expect(
      normalizeChartText("{28}1,2,3,4,5,6,7,8,1,2,3,4,5,6,7,8,1,2,3,4,5,6,7,8,1,2,3,4,\nE").text.startsWith(
        "{96}",
      ),
    ).toBe(true);
  });

  test("merges BPM and time signature", () => {
    const result = normalizeChartText(",,(180)|| 3 / 4\n,,,\nE");
    expect(result.ok).toBe(true);
    expect(result.text).toBe("{16},,,, ,,,,\n(180) || 3/4\n{16},,,, ,,,, ,,,,\nE");
  });

  test("keeps ordinary comments", () => {
    const result = normalizeChartText("1,2, || hello\n3,4,\nE");
    expect(result.ok).toBe(true);
    expect(result.text).toBe("{16}1,,,, 2,,,,\n|| hello\n{16}3,,,, 4,,,,\nE");
  });

  test("minimizes subdivisions per beat", () => {
    const result = normalizeChartText("{24},1,,,,,{16},,,,,,,,,,,,\nE");
    expect(result.ok).toBe(true);
    expect(result.text).toBe("{24},1,,,,, {16},,,, ,,,, ,,,,\nE");
  });

  test("preserves per-branch slide break", () => {
    const options = new ChartNormalizationOptions({ startAtNewMeasure: true, reduceTo384Grid: false });
    const second = normalizeChartText("1-5[8:1]*-4b[8:1],,,,\nE", null, options);
    expect(second.ok).toBe(true);
    expect(second.text).toBe("{16}1-5[8:1]*-4b[8:1],,,, ,,,, ,,,, ,,,,\nE");

    const first = normalizeChartText("1-5b[8:1]*-4[8:1],,,,\nE", null, options);
    expect(first.ok).toBe(true);
    expect(first.text).toBe("{16}1-5b[8:1]*-4[8:1],,,, ,,,, ,,,, ,,,,\nE");
  });

  test("is idempotent across a time signature change", () => {
    const chart =
      "(126)\n" +
      "{1},|| 3/4\n" +
      "{16}2h[16:3],,,4h[16:3],,,5h[8:1],,6,,47,,\n" +
      "{16}7h[16:3],,,5h[16:3],,,4h[8:1],,3,,52,,";
    const first = normalizeChartText(chart);
    expect(first.ok).toBe(true);
    expect(first.text.includes("|| 3/4")).toBe(true);
    const second = normalizeChartText(first.text);
    expect(second.ok).toBe(true);
    expect(second.text).toBe(first.text);
  });

  test("keeps exact non-384 grid when reduceTo384Grid is false", () => {
    const options = new ChartNormalizationOptions({ reduceTo384Grid: false });
    expect(normalizeChartText("{7}1,2,3,4,5,6,7,\nE", null, options).text).toBe("{7}1,2,3,4,5,6,7,\nE");
  });
});

describe("formatMaidataText", () => {
  test("rewrites inote bodies and keeps metadata", () => {
    const maidata =
      "&title=Demo\n" +
      "&artist=Artist\n" +
      "&des=Designer\n" +
      "&lv_4=13\n" +
      "&inote_4=A1fh[4:1],,,,\n" +
      "&lv_5=14\n" +
      "&inote_5=1-5[5:1],,,,\n";
    const formatted = formatMaidataText(maidata);
    expect(formatted.includes("&title=Demo")).toBe(true);
    expect(formatted.includes("&des=Designer")).toBe(true);
    expect(formatted.includes("&inote_4=")).toBe(true);
    expect(formatted.includes("{16}A1hf[4:1],,,, ,,,, ,,,, ,,,,")).toBe(true);
    expect(formatted.includes("{16}1-5[16:3],,,, ,,,, ,,,, ,,,,")).toBe(true);
    expect(formatted.trim().endsWith("E") || formatted.includes("E\n")).toBe(true);
  });

  test("formats a multiline inote body and leaves empty charts", () => {
    const formatted = formatMaidataText("&title=X\n&inote_5=\n1,2,3,4,\n&lv_5=12\n");
    expect(formatted).toBe("&title=X\n&inote_5=\n{16}1,,,, 2,,,, 3,,,, 4,,,,\nE\n&lv_5=12\n");

    const empty = formatMaidataText("&inote_1=\n&inote_2=1,,,,\n");
    expect(empty).toBe("&inote_1=\n&inote_2={16}1,,,, ,,,, ,,,, ,,,,\nE\n");
  });

  test("matches inote keys case-insensitively and keeps CRLF metadata", () => {
    expect(formatMaidataText("&INOTE_4=1,,,,\n&DES=keep\n")).toBe(
      "&INOTE_4={16}1,,,, ,,,, ,,,, ,,,,\nE\n&DES=keep\n",
    );
    expect(formatMaidataText("&title=X\r\n&inote_3=1,,,,\r\n")).toBe(
      "&title=X\r\n&inote_3={16}1,,,, ,,,, ,,,, ,,,,\nE\n",
    );
  });
});

describe("formatMaidataBytes", () => {
  test("decodes UTF-8 and UTF-8 BOM then re-encodes as UTF-8", () => {
    const utf8 = new TextEncoder().encode("&title=Demo\n&inote_4=A1fh[4:1],,,,\n");
    expect(new TextDecoder().decode(formatMaidataBytes(utf8))).toBe(
      "&title=Demo\n&inote_4={16}A1hf[4:1],,,, ,,,, ,,,, ,,,,\nE\n",
    );

    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8]);
    expect(new TextDecoder().decode(formatMaidataBytes(bom))).toBe(
      "&title=Demo\n&inote_4={16}A1hf[4:1],,,, ,,,, ,,,, ,,,,\nE\n",
    );
  });

  test("falls back to Shift_JIS then GBK", () => {
    const shiftJis = new Uint8Array([
      ...new TextEncoder().encode("&title="),
      0x82,
      0xa0,
      ...new TextEncoder().encode("\n&inote_4=1,,,,\n"),
    ]);
    expect(new TextDecoder().decode(formatMaidataBytes(shiftJis))).toBe(
      "&title=あ\n&inote_4={16}1,,,, ,,,, ,,,, ,,,,\nE\n",
    );

    const gbkTitle = new Uint8Array([0xc4, 0xe3, 0xba, 0xc3, 0xca, 0xc0, 0xbd, 0xe7]);
    const gbk = new Uint8Array([
      ...new TextEncoder().encode("&title="),
      ...gbkTitle,
      ...new TextEncoder().encode("\n&inote_4=1h[7:1],,,,\n"),
    ]);
    expect(new TextDecoder().decode(formatMaidataBytes(gbk))).toBe(
      "&title=你好世界\n&inote_4={16}1h[24:3],,,, ,,,, ,,,, ,,,,\nE\n",
    );

    // These GBK bytes are also accepted by the WHATWG Shift_JIS decoder.
    const gbkArtist = new Uint8Array([
      ...new TextEncoder().encode("&title=Demo\n&artist="),
      0xd2,
      0xd5,
      0xca,
      0xf5,
      0xbc,
      0xd2,
      ...new TextEncoder().encode("\n&inote_4=1,,,,\n"),
    ]);
    expect(new TextDecoder().decode(formatMaidataBytes(gbkArtist))).toContain("&artist=艺术家\n");
  });
});
