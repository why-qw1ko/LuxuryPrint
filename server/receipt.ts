import { encodeGb18030 } from "./receipt-encoding";

const TEXT_LIMIT = 16 * 1024;
const LINE_LIMIT = 300;
const VARIABLE_NAME = /^[a-zA-Z_][a-zA-Z0-9_]{0,47}$/;
const TEMPLATE_VARIABLE = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]{0,47})\s*\}\}/g;
const INVALID_TEXT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Surrogate}]/u;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const WIDE_GRAPHEME = /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{16fe0}-\u{18dff}\u{1aff0}-\u{1b2ff}\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}|[\ufe0f\u20e3]/u;
const ZERO_WIDTH = /^[\p{Mark}\p{Format}]+$/u;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

class ReceiptInputError extends Error {}

type ReceiptFailure = { error: string; status: number };

function requireInput(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ReceiptInputError(message);
}

function validText(value: unknown, limit: number): value is string {
  return typeof value === "string" && Buffer.byteLength(value) <= limit && !INVALID_TEXT.test(value);
}

function validInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function readVariables(input: unknown): Map<string, string | number> {
  requireInput(input && typeof input === "object" && !Array.isArray(input), "模板变量必须是 JSON 对象");
  const entries = Object.entries(input);
  requireInput(entries.length <= 50, "模板变量最多 50 项");
  const variables = new Map<string, string | number>();
  for (const [name, variable] of entries) {
    requireInput(VARIABLE_NAME.test(name), "模板变量名只允许英文字母、数字和下划线，且不能以数字开头");
    requireInput(validText(variable, 1024) || (typeof variable === "number" && Number.isFinite(variable)), `模板变量 ${name} 的值无效或过长`);
    variables.set(name, variable);
  }
  return variables;
}

function formatters(currency: unknown, timeZone: unknown) {
  requireInput(currency === undefined || (typeof currency === "string" && /^[A-Z]{3}$/.test(currency)), "币种应为三个大写字母，例如 CNY");
  requireInput(typeof timeZone === "string" && timeZone.length <= 64, "时区无效，请使用例如 Asia/Shanghai 的时区名称");
  const money = new Intl.NumberFormat("zh-CN", {
    ...(currency === undefined ? {} : { style: "currency", currency }),
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  try {
    const date = new Intl.DateTimeFormat("sv-SE", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    });
    return { money, date };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new ReceiptInputError("时区无效，请使用例如 Asia/Shanghai 的时区名称");
  }
}

function substitute(
  template: string,
  variables: Map<string, string | number>,
  formats: ReturnType<typeof formatters>,
  limit: { bytes: number; error: string },
): string {
  let valueBytes = 0;
  const rendered = template.replace(TEMPLATE_VARIABLE, (_, name: string) => {
    const value = variables.get(name);
    requireInput(value !== undefined, `缺少模板变量 ${name}`);
    let result = String(value);
    if (name === "amount" && typeof value === "number") result = formats.money.format(value);
    if (name === "time") {
      requireInput(typeof value === "string" && TIMESTAMP.test(value) && Number.isFinite(Date.parse(value)) &&
        new Date(value.slice(0, 10)).getUTCDate() === Number(value.slice(8, 10)), "时间应为有效且带时区的 ISO 8601 时间，例如 2026-01-01T00:00:00Z");
      result = formats.date.format(new Date(value));
    }
    valueBytes += Buffer.byteLength(result);
    requireInput(valueBytes <= limit.bytes, limit.error);
    return result;
  });
  requireInput(Buffer.byteLength(rendered) <= limit.bytes, limit.error);
  return rendered;
}

function wrapText(text: string, columns: number): string[] {
  if (!text.trim()) return [];
  const lines: string[] = [];
  for (const paragraph of text.replaceAll("\t", "    ").split(/\r\n|\r|\n/)) {
    let line = "";
    let usedColumns = 0;
    for (const { segment } of graphemes.segment(paragraph)) {
      const width = ZERO_WIDTH.test(segment) ? 0 : WIDE_GRAPHEME.test(segment) ? 2 : 1;
      if (usedColumns + width > columns) {
        lines.push(line);
        line = "";
        usedColumns = 0;
      }
      line += segment;
      usedColumns += width;
    }
    lines.push(line);
  }
  return lines;
}

function parseReceipt(input: unknown) {
  requireInput(input && typeof input === "object" && !Array.isArray(input), "小票格式无效");
  const {
    text, variables: values = {}, currency, time_zone = "Asia/Shanghai", paper_width = 58, encoding = "utf-8", align = "left",
    bold = false, double_size = false, underline = false, qr_code = "", barcode = "", copies = 1, cut = "partial",
    feed_lines = 4, overflow = "wrap", max_lines = overflow === "truncate" ? 200 : LINE_LIMIT,
  } = input as Record<string, unknown>;

  requireInput(validText(text, TEXT_LIMIT), "小票文字过长或含有无效控制字符");
  requireInput(paper_width === 58 || paper_width === 80, "纸宽只能选择 58 mm 或 80 mm");
  requireInput(encoding === "utf-8" || encoding === "gb18030", "字符集只能选择 UTF-8 或 GB18030");
  requireInput(align === "left" || align === "center" || align === "right", "小票对齐方式无效");
  requireInput(typeof bold === "boolean" && typeof double_size === "boolean" && typeof underline === "boolean", "小票文字样式无效");
  requireInput(validInteger(copies, 1, 5) && validInteger(feed_lines, 0, 10), "份数为 1–5，额外走纸行数为 0–10");
  requireInput(cut === "none" || cut === "full" || cut === "partial", "切纸方式无效");
  requireInput((overflow === "wrap" || overflow === "truncate") && validInteger(max_lines, 1, LINE_LIMIT), "超长处理方式无效，行数上限为 1–300");
  requireInput(validText(qr_code, 512) && validText(barcode, 512), "二维码或条码内容无效");

  const vars = readVariables(values);
  const formats = formatters(currency, time_zone);
  const renderedText = substitute(text, vars, formats, { bytes: TEXT_LIMIT, error: "渲染后的小票文字超过 16 KiB" });
  const qr = substitute(qr_code, vars, formats, { bytes: 512, error: "渲染后的二维码内容超过 512 字节" });
  const barcodeLimit = paper_width === 58 ? 12 : 20;
  const barcodeError = `Code 128 条码仅支持最多 ${barcodeLimit} 个可打印 ASCII 字符`;
  const code = substitute(barcode, vars, formats, { bytes: barcodeLimit, error: barcodeError });
  requireInput(!/[\x00-\x1f\x7f]/.test(qr), "二维码内容须为单行且不能含控制字符");
  requireInput(!/[^\x20-\x7e]/.test(code), barcodeError);

  const columns = (paper_width === 58 ? 32 : 48) / (double_size ? 2 : 1);
  const wrapped = wrapText(renderedText, columns);
  const truncated = wrapped.length > max_lines;
  requireInput(!truncated || overflow === "truncate", `文字换行后超过 ${max_lines} 行，请缩短内容或选用截断`);
  const lines = wrapped.slice(0, max_lines);
  requireInput(lines.some(line => line.trim()) || qr.trim() || code.trim(), "可打印范围内没有内容，请检查小票内容和截断行数");
  return {
    columns, lines, truncated, paper_width, encoding, align,
    bold, double_size, underline, qr, code, copies, cut, feed_lines,
  } as const;
}

function readReceipt(input: unknown): ReturnType<typeof parseReceipt> | ReceiptFailure {
  try {
    return parseReceipt(input);
  } catch (error) {
    if (!(error instanceof ReceiptInputError)) throw error;
    return { error: error.message, status: 400 };
  }
}

export function readReceiptPreview(input: unknown) {
  const receipt = readReceipt(input);
  if ("error" in receipt) return receipt;
  const { columns, lines, truncated } = receipt;
  return { columns, lines, truncated };
}

function qrCommands(value: string, moduleSize: number): Buffer[] {
  const data = Buffer.from(value, "utf8");
  const payloadLength = data.length + 3;
  return [
    Buffer.from([0x1d, 0x28, 0x6b, 4, 0, 0x31, 0x41, 0x32, 0]), // Model 2
    Buffer.from([0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x43, moduleSize]),
    Buffer.from([0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x45, 0x30]), // Error correction level L keeps the largest allowed code within the paper width.
    Buffer.from([0x1d, 0x28, 0x6b, payloadLength & 0xff, payloadLength >> 8, 0x31, 0x50, 0x30]),
    data,
    Buffer.from([0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x51, 0x30, 0x0a]),
  ];
}

function barcodeCommands(value: string): Buffer[] {
  // GS k 73, Code 128 subset B. An opening brace is escaped by doubling it.
  const data = Buffer.from("{B" + value.replaceAll("{", "{{"), "ascii");
  return [
    Buffer.from([0x1d, 0x48, 2, 0x1d, 0x77, 2, 0x1d, 0x68, 64, 0x1d, 0x6b, 73, data.length]),
    data,
    Buffer.from([0x0a]),
  ];
}

export function readReceiptCommands(input: unknown): Buffer | ReceiptFailure {
  const receipt = readReceipt(input);
  if ("error" in receipt) return receipt;
  const align = { left: 0, center: 1, right: 2 }[receipt.align];
  const size = receipt.double_size ? 0x11 : 0;
  const chinese = receipt.encoding === "gb18030";
  const parts = [Buffer.from([0x1b, 0x40, 0x1b, 0x61, align])];
  if (receipt.lines.length) {
    parts.push(Buffer.from([0x1b, 0x45, Number(receipt.bold), 0x1d, 0x21, size, 0x1b, 0x2d, Number(receipt.underline)]));
    if (chinese) {
      const modes = (receipt.double_size ? 0x0c : 0) | (receipt.underline ? 0x80 : 0);
      parts.push(Buffer.from([0x1c, 0x26, 0x1c, 0x21, modes]));
    }
    const text = receipt.lines.join("\n") + "\n";
    parts.push(chinese ? encodeGb18030(text) : Buffer.from(text, "utf8"));
    if (chinese) parts.push(Buffer.from([0x1c, 0x2e]));
    if (receipt.qr || receipt.code) parts.push(Buffer.from([0x1b, 0x45, 0, 0x1d, 0x21, 0, 0x1b, 0x2d, 0]));
  }
  if (receipt.qr) parts.push(...qrCommands(receipt.qr, receipt.paper_width === 58 ? 4 : 5));
  if (receipt.code) parts.push(...barcodeCommands(receipt.code));
  if (receipt.feed_lines) parts.push(Buffer.from([0x1b, 0x64, receipt.feed_lines]));
  if (receipt.cut !== "none") parts.push(Buffer.from([0x1d, 0x56, receipt.cut === "full" ? 0 : 1]));
  const copy = Buffer.concat(parts);
  return Buffer.concat(Array<Buffer>(receipt.copies).fill(copy));
}
