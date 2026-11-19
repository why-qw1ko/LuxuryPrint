import { isRecord } from "./print-data";
import type { TemplateInput } from "./workspace-storage";

export const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const MAX_DEVICES = 100;
export const TEMPLATE_BODY_LIMIT = 800 * 1024;
const STANDARD_BODY_LIMIT = 256 * 1024;
const PNG_BASE64_LIMIT = 768 * 1024;
const PNG_DATA_PREFIX = "data:image/png;base64,";
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const decoder = new TextDecoder("utf-8", { fatal: true });

export async function readBody(req: Request, limit = STANDARD_BODY_LIMIT): Promise<Record<string, unknown> | null> {
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return null;
  if (Number(req.headers.get("content-length")) > limit) return null;
  try {
    const bytes = await req.arrayBuffer();
    if (bytes.byteLength > limit) return null;
    const data: unknown = JSON.parse(decoder.decode(bytes));
    return isRecord(data) ? data : null;
  } catch {
    return null;
  }
}

export function boundedLabel(field: unknown, maxLength: number): string | null {
  if (typeof field !== "string") return null;
  const value = field.trim();
  return value.length > maxLength || /[\x00-\x1f\x7f]/.test(value) ? null : value;
}

export function normalizedUsername(value: unknown): string | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{2,31}$/.test(value)) return null;
  return value.toLowerCase();
}

export function validPassword(value: unknown): value is string {
  return typeof value === "string" && value.length >= 12 && value.length <= 128 && value.trim().length > 0;
}

export function readDeviceIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_DEVICES || new Set(value).size !== value.length) return null;
  return value.every(id => typeof id === "string" && UUID.test(id)) ? value : null;
}

function isTemplateImage(data: unknown): data is string {
  if (typeof data !== "string" || !data.startsWith(PNG_DATA_PREFIX)) return false;
  const encoded = data.slice(PNG_DATA_PREFIX.length);
  if (encoded.length === 0 || encoded.length > PNG_BASE64_LIMIT || encoded.length % 4 !== 0) return false;
  const png = Buffer.from(encoded, "base64");
  if (png.length < 45 || !png.subarray(0, 8).equals(PNG_SIGNATURE) || png.toString("base64") !== encoded) return false;
  if (png.readUInt32BE(8) !== 13 || png.toString("ascii", 12, 16) !== "IHDR") return false;
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (width === 0 || width > 576 || height === 0 || height > 2048) return false;

  let hasPixels = false;
  // Verify framing and dimensions without inflating user-supplied image data on the server.
  for (let offset = 33, chunks = 0; offset + 12 <= png.length && chunks < 2048; chunks += 1) {
    const size = png.readUInt32BE(offset);
    const type = png.toString("latin1", offset + 4, offset + 8);
    const end = offset + 12 + size;
    if (end > png.length || !/^[A-Za-z]{4}$/.test(type) || ["IHDR", "acTL", "fcTL", "fdAT"].includes(type)) return false;
    if (type === "IEND") return size === 0 && end === png.length && hasPixels;
    if (type === "IDAT" && size > 0) hasPixels = true;
    offset = end;
  }
  return false;
}

export function readTemplate(body: Record<string, unknown> | null): TemplateInput | null {
  if (!body) return null;
  const { text, width, threshold } = body;
  const name = boundedLabel(body.name, 80);
  const imageData = body.image_data ?? null;
  if (!name || typeof text !== "string" || text.length > 1500 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return null;
  if ((width !== 384 && width !== 576) || typeof threshold !== "number" || !Number.isInteger(threshold) || threshold < 32 || threshold > 224) return null;
  if (imageData !== null && !isTemplateImage(imageData)) return null;
  if (!text.trim() && imageData === null) return null;
  return { name, text, width, threshold, image_data: imageData };
}
