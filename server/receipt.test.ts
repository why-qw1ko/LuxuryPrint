import { expect, test } from "bun:test";
import { readPrintData } from "./print-data";
import { encodeGb18030 } from "./receipt-encoding";
import { readReceiptCommands, readReceiptPreview } from "./receipt";

function receiptBytes(input: Record<string, unknown>): Buffer {
  const commands = readReceiptCommands(input);
  if (!(commands instanceof Buffer)) throw new Error(commands.error);
  return commands;
}

test("fills localised receipt variables without treating inherited names as values", () => {
  expect(readReceiptPreview({
    text: "订单 {{order_no}}\n金额 {{amount}}\n时间 {{time}}\n{{store}} {{cashier}}",
    variables: { order_no: "A-17", amount: 12345.6, time: "2026-01-01T00:00:00Z", store: "社区店", cashier: "小李" },
  })).toEqual({ columns: 32, lines: ["订单 A-17", "金额 12,345.60", "时间 2026-01-01 08:00:00", "社区店 小李"], truncated: false });
  expect(readReceiptPreview({ text: "{{constructor}}" })).toMatchObject({ error: "缺少模板变量 constructor", status: 400 });
  expect(readReceiptPreview({ text: "{{time}}", variables: { time: "2026-01-01T00:00:00" } })).toMatchObject({ status: 400 });
  expect(readReceiptPreview({ text: "{{store}}", variables: { store: "测试店\x1b\x70" } })).toMatchObject({ status: 400 });
});

test("wraps full-width characters and keeps graphemes intact across paper and font sizes", () => {
  const combined = "e\u0301";
  expect(readReceiptPreview({ text: "A".repeat(29) + "中" + combined + "文" })).toMatchObject({
    columns: 32, lines: ["A".repeat(29) + "中" + combined, "文"],
  });
  expect(readReceiptPreview({ text: "汉".repeat(25), paper_width: 80 })).toMatchObject({ columns: 48, lines: ["汉".repeat(24), "汉"] });
  expect(readReceiptPreview({ text: "字".repeat(9), double_size: true })).toMatchObject({ columns: 16, lines: ["字".repeat(8), "字"] });
});

test("rejects overlong receipts by default and truncates only when requested", () => {
  const text = "一\r\n二\r三\n四";
  expect(readReceiptPreview({ text, max_lines: 2 })).toMatchObject({ status: 400 });
  expect(readReceiptPreview({ text, overflow: "truncate", max_lines: 2 })).toEqual({ columns: 32, lines: ["一", "二"], truncated: true });
  expect(readReceiptPreview({ text: "产品\n".repeat(200), overflow: "truncate" })).toMatchObject({ truncated: true });
});

test("writes style, optional feed and cutting instructions for each requested copy", () => {
  const copy = Buffer.concat([
    Buffer.from([0x1b, 0x40, 0x1b, 0x61, 1, 0x1b, 0x45, 1, 0x1d, 0x21, 0x11, 0x1b, 0x2d, 1]),
    Buffer.from("中文\n", "utf8"),
    Buffer.from([0x1b, 0x64, 2, 0x1d, 0x56, 0]),
  ]);
  expect(receiptBytes({ text: "中文", align: "center", bold: true, double_size: true, underline: true, copies: 2, feed_lines: 2, cut: "full" }))
    .toEqual(Buffer.concat([copy, copy]));
  expect(receiptBytes({ text: "A", feed_lines: 0, cut: "none" }).subarray(-2)).toEqual(Buffer.from("A\n"));
  expect(readReceiptCommands({ text: "A", copies: 6 })).toMatchObject({ status: 400 });
});

test("encodes GB18030 text with both two-byte and four-byte characters", () => {
  const sample = "A你好€Ḿ𠀀";
  const gb = encodeGb18030(sample);
  expect(gb.subarray(0, 7)).toEqual(Buffer.from([0x41, 0xc4, 0xe3, 0xba, 0xc3, 0xa2, 0xe3]));
  expect(gb.length).toBe(15);
  expect(new TextDecoder("gb18030", { fatal: true }).decode(gb)).toBe(sample);
  expect(receiptBytes({ text: sample, encoding: "gb18030" }).includes(Buffer.concat([Buffer.from([0x1c, 0x26, 0x1c, 0x21, 0]), gb]))).toBe(true);
  expect(receiptBytes({ text: sample, encoding: "utf-8" }).includes(Buffer.from(sample, "utf8"))).toBe(true);
});

test("emits QR storage and print commands and encodes a literal Code 128 control prefix", () => {
  const qr = "票".repeat(170);
  const receipt = receiptBytes({ text: "", qr_code: qr, barcode: "A{B" });
  expect(receipt.includes(Buffer.from([0x1d, 0x28, 0x6b, 1, 2, 0x31, 0x50, 0x30]))).toBe(true);
  expect(receipt.includes(Buffer.from(qr, "utf8"))).toBe(true);
  expect(receipt.includes(Buffer.from([0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x51, 0x30]))).toBe(true);
  expect(receipt.includes(Buffer.concat([Buffer.from([0x1d, 0x6b, 73, 6]), Buffer.from("{BA{{B")]))).toBe(true);
  expect(readReceiptCommands({ text: "", qr_code: qr + "票" })).toMatchObject({ status: 400 });
  expect(readReceiptCommands({ text: "", barcode: "中文条形码" })).toMatchObject({ status: 400 });
});

test("offers structured and test-page jobs without granting the raw-data permission", () => {
  for (const payload of [{ receipt: { text: "template" } }, { test_page: true }]) {
    const job = readPrintData(payload, false);
    if ("error" in job) throw new Error(job.error);
    expect(job.kind).toBe("text");
    expect(job.content).toBeNull();
    const bytes = Buffer.from(job.raw_data!, "base64");
    expect(bytes.includes("test_page" in payload ? "PRINT AGENT TEST" : "template")).toBe(true);
  }
  expect(readPrintData({ test_page: true, content: "mixed" }, true)).toMatchObject({ status: 400 });
  expect(readPrintData({ test_page: false }, true)).toMatchObject({ status: 400 });
  expect(readPrintData({ raw_data: "G0A=" }, false)).toMatchObject({ status: 403 });
});
