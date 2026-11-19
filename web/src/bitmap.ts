export type PrintWidth = 384 | 576;
export type ReceiptDraft = { text: string; image_data: string | null; width: PrintWidth; threshold: number };
export type ReceiptBitmap = { width: number; height: number; bytes: Uint8Array };

const MAX_HEIGHT = 2048;
const MAX_SOURCE_PIXELS = 32_000_000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_DATA_URL_LENGTH = 700 * 1024;
const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const PRINT_FONT = '24px "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif';
const PADDING = 16;
const LINE_HEIGHT = 34;
const IMAGE_GAP = 16;
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function emptyReceipt(): ReceiptDraft {
  return { text: '', image_data: null, width: 384, threshold: 160 };
}

function context2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('当前浏览器无法绘制预览。');
  return context;
}

function wrapText(context: CanvasRenderingContext2D, text: string, width: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.replaceAll('\t', '    ').split(/\r\n|\r|\n/)) {
    let line = '';
    for (const { segment } of segmenter.segment(paragraph)) {
      if (line && context.measureText(line + segment).width > width) {
        lines.push(line);
        line = segment;
      } else {
        line += segment;
      }
    }
    lines.push(line);
  }
  return lines;
}

function packMonochrome(pixels: Uint8ClampedArray, width: number, height: number, threshold: number): Uint8Array {
  const stride = Math.ceil(width / 8);
  const bytes = new Uint8Array(stride * height);
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const pixel = (row * width + column) * 4;
      const luminance = (pixels[pixel]! * 299 + pixels[pixel + 1]! * 587 + pixels[pixel + 2]! * 114) / 1000;
      const alpha = pixels[pixel + 3]! / 255;
      const shade = luminance * alpha + 255 * (1 - alpha);
      const ink = shade <= threshold ? 0 : 255;
      pixels[pixel] = ink;
      pixels[pixel + 1] = ink;
      pixels[pixel + 2] = ink;
      pixels[pixel + 3] = 255;
      const position = row * stride + Math.floor(column / 8);
      if (ink === 0) bytes[position] = bytes[position]! | (128 >> (column % 8));
    }
  }
  return bytes;
}

export async function prepareReceiptImage(file: File): Promise<string> {
  if (!IMAGE_MIME_TYPES.has(file.type) || file.size === 0 || file.size > MAX_IMAGE_BYTES) {
    throw new Error('请选择不超过 10 MB 的 PNG、JPEG 或 WebP 图片。');
  }

  const image = await createImageBitmap(file).catch(() => {
    throw new Error('无法读取这张图片，请重新选择。');
  });
  try {
    if (image.width * image.height > MAX_SOURCE_PIXELS) throw new Error('图片尺寸过大，请缩小后重试。');
    const canvas = document.createElement('canvas');
    const context = context2d(canvas);
    let scale = Math.min(1, (576 - PADDING * 2) / image.width, (MAX_HEIGHT - PADDING * 2) / image.height);

    // Store grayscale before thresholding so a saved template can be tuned later.
    while (scale > 0) {
      canvas.width = Math.max(1, Math.floor(image.width * scale));
      canvas.height = Math.max(1, Math.floor(image.height * scale));
      context.fillStyle = 'white';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const raster = context.getImageData(0, 0, canvas.width, canvas.height);
      for (let index = 0; index < raster.data.length; index += 4) {
        const gray = Math.round((raster.data[index]! * 299 + raster.data[index + 1]! * 587 + raster.data[index + 2]! * 114) / 1000);
        raster.data[index] = gray;
        raster.data[index + 1] = gray;
        raster.data[index + 2] = gray;
      }
      context.putImageData(raster, 0, 0);
      const encoded = canvas.toDataURL('image/png');
      if (encoded.startsWith('data:image/png;base64,') && encoded.length <= MAX_DATA_URL_LENGTH) return encoded;
      if (canvas.width === 1 && canvas.height === 1) break;
      scale *= 0.75;
    }
    throw new Error('无法生成可保存的图片。');
  } finally {
    image.close();
  }
}

export async function decodeReceiptImage(source: string): Promise<HTMLImageElement> {
  if (!source.startsWith('data:image/png;base64,')) throw new Error('模板图片格式无效。');
  const image = new Image();
  image.src = source;
  await image.decode().catch(() => { throw new Error('无法解码打印图片。'); });
  return image;
}

export function renderReceipt(canvas: HTMLCanvasElement, { text, width, threshold }: ReceiptDraft, image: HTMLImageElement | null): ReceiptBitmap | null {
  if (!text.trim() && !image) return null;

  const context = context2d(canvas);
  context.font = PRINT_FONT;
  const innerWidth = width - PADDING * 2;
  const lines = text.trim() ? wrapText(context, text, innerWidth) : [];
  const textHeight = lines.length * LINE_HEIGHT;
  const gap = image && lines.length ? IMAGE_GAP : 0;
  const imageSpace = MAX_HEIGHT - PADDING * 2 - textHeight - gap;
  if (imageSpace < (image ? 1 : 0)) throw new Error('文案过长，请缩短后再提交。');

  const scale = image ? Math.min(1, innerWidth / image.naturalWidth, imageSpace / image.naturalHeight) : 0;
  const imageWidth = image ? Math.max(1, Math.floor(image.naturalWidth * scale)) : 0;
  const imageHeight = image ? Math.max(1, Math.floor(image.naturalHeight * scale)) : 0;
  const height = PADDING * 2 + textHeight + gap + imageHeight;
  const imageTop = PADDING + textHeight + gap;

  canvas.width = width;
  canvas.height = height;
  context.fillStyle = 'white';
  context.fillRect(0, 0, width, height);
  context.fillStyle = 'black';
  context.font = PRINT_FONT;
  context.textBaseline = 'top';
  lines.forEach((line, index) => context.fillText(line, PADDING, PADDING + index * LINE_HEIGHT, innerWidth));
  if (image) {
    context.drawImage(image, Math.floor((width - imageWidth) / 2), imageTop, imageWidth, imageHeight);
    const raster = context.getImageData(0, imageTop, width, imageHeight);
    packMonochrome(raster.data, width, imageHeight, threshold);
    context.putImageData(raster, 0, imageTop);
  }

  const raster = context.getImageData(0, 0, width, height);
  const bytes = packMonochrome(raster.data, width, height, 160);
  context.putImageData(raster, 0, 0);
  if (!bytes.some(Boolean)) throw new Error('预览为空白。请调整图片阈值或添加可见文字。');
  return { width, height, bytes };
}

export function bitmapPayload({ width, height, bytes }: ReceiptBitmap) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return { width, height, data: btoa(binary) };
}
