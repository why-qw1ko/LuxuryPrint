import type { JobInput } from "./storage";
import { readReceiptCommands } from "./receipt";

const MAX_WIDTH = 576;
const MAX_HEIGHT = 2048;
const MAX_TEXT_BYTES = 16 * 1024;
const MAX_RAW_BYTES = 160 * 1024;
const ROWS_PER_COMMAND = 128;
const TEST_PAGE = "PRINT AGENT TEST\n------------------------------\n0123456789 ABCDEFG abcdefg\n!@#$%&*+-=?:()[]\n------------------------------\nEnd of test page";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function readBase64(value: unknown, maxBytes: number): Buffer | null {
  if (typeof value !== "string" || value.length === 0 || value.length > Math.ceil(maxBytes / 3) * 4) return null;
  const buffer = Buffer.from(value, "base64");
  if (buffer.length === 0 || buffer.length > maxBytes || buffer.toString("base64") !== value) return null;
  return buffer;
}

function encodeRaster(bitmap: unknown): string | null {
  if (!isRecord(bitmap)) return null;
  const { width, height, data } = bitmap;
  if (typeof width !== "number" || !Number.isInteger(width) || width < 1 || width > MAX_WIDTH ||
      typeof height !== "number" || !Number.isInteger(height) || height < 1 || height > MAX_HEIGHT) return null;

  const bytesPerRow = Math.ceil(width / 8);
  const expectedBytes = bytesPerRow * height;
  const pixels = readBase64(data, expectedBytes);
  if (!pixels || pixels.length !== expectedBytes) return null;

  const paddingBits = bytesPerRow * 8 - width;
  if (paddingBits) {
    const paddingMask = (1 << paddingBits) - 1;
    for (let row = 1; row <= height; row++) {
      if (pixels[row * bytesPerRow - 1] & paddingMask) return null;
    }
  }

  const parts = [Buffer.from([0x1b, 0x40])];
  for (let firstRow = 0; firstRow < height; firstRow += ROWS_PER_COMMAND) {
    const rows = Math.min(ROWS_PER_COMMAND, height - firstRow);
    // GS v 0, normal size. ESC/POS measures the horizontal dimension in whole bytes.
    parts.push(Buffer.from([0x1d, 0x76, 0x30, 0, bytesPerRow & 0xff, bytesPerRow >> 8, rows & 0xff, rows >> 8]));
    parts.push(pixels.subarray(firstRow * bytesPerRow, (firstRow + rows) * bytesPerRow));
  }
  parts.push(Buffer.from([0x0a, 0x0a, 0x0a, 0x0a, 0x1d, 0x56, 1]));
  return Buffer.concat(parts).toString("base64");
}

export function readPrintData(body: Record<string, unknown>, allowRaw: boolean): JobInput | { error: string; status: number } {
  const { content, bitmap, raw_data, receipt, test_page } = body;
  if ([content, bitmap, raw_data, receipt, test_page].filter((value) => value !== undefined).length !== 1) {
    return { error: "请仅提交文字、黑白位图、原始打印数据、结构化小票或试打页中的一种", status: 400 };
  }
  if (receipt !== undefined || test_page !== undefined) {
    if (test_page !== undefined && test_page !== true) return { error: "试打页参数须为 true", status: 400 };
    const commands = readReceiptCommands(test_page === true ? { text: TEST_PAGE } : receipt);
    if (!(commands instanceof Buffer)) return commands;
    if (commands.length > MAX_RAW_BYTES) return { error: "小票数据过大，请减少内容或份数", status: 400 };
    return { kind: "text", content: null, raw_data: commands.toString("base64") };
  }
  if (raw_data !== undefined) {
    if (!allowRaw) return { error: "只有管理员可提交原始打印指令", status: 403 };
    if (!readBase64(raw_data, MAX_RAW_BYTES)) return { error: "原始打印数据无效或过大", status: 400 };
    return { kind: "raw", content: null, raw_data: raw_data as string };
  }
  if (bitmap !== undefined) {
    const raster = encodeRaster(bitmap);
    if (!raster) return { error: "位图格式无效，宽度上限为 576 点，高度上限为 2048 点", status: 400 };
    return { kind: "bitmap", content: null, raw_data: raster };
  }
  if (typeof content !== "string" || !content.trim() || Buffer.byteLength(content) > MAX_TEXT_BYTES ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(content)) {
    return { error: "文字为空、过长或含有无效控制字符", status: 400 };
  }
  return { kind: "text", content, raw_data: null };
}
