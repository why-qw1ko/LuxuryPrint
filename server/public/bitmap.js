export const MAX_HEIGHT = 2048;
const PRINT_FONT = '24px "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif';
const PADDING = 16;
const LINE_HEIGHT = 34;
const IMAGE_GAP = 16;
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function wrapText(context, text, width) {
  const lines = [];
  for (const paragraph of text.replaceAll("\t", "    ").split(/\r\n|\r|\n/)) {
    let line = "";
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

export function packMonochrome(pixels, width, height, threshold) {
  const stride = Math.ceil(width / 8);
  const bytes = new Uint8Array(stride * height);
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const pixel = (row * width + column) * 4;
      const luminance = (pixels[pixel] * 299 + pixels[pixel + 1] * 587 + pixels[pixel + 2] * 114) / 1000;
      const alpha = pixels[pixel + 3] / 255;
      const shade = luminance * alpha + 255 * (1 - alpha);
      const ink = shade <= threshold ? 0 : 255;
      pixels[pixel] = ink;
      pixels[pixel + 1] = ink;
      pixels[pixel + 2] = ink;
      pixels[pixel + 3] = 255;
      if (ink === 0) bytes[row * stride + Math.floor(column / 8)] |= 128 >> (column % 8);
    }
  }
  return bytes;
}

export function renderReceipt(canvas, { text, image, width, threshold }) {
  if (!text.trim() && !image) return null;

  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.font = PRINT_FONT;
  const innerWidth = width - PADDING * 2;
  const lines = text.trim() ? wrapText(context, text, innerWidth) : [];
  const textHeight = lines.length * LINE_HEIGHT;
  const gap = image && lines.length ? IMAGE_GAP : 0;
  const imageSpace = MAX_HEIGHT - PADDING * 2 - textHeight - gap;
  if (imageSpace < (image ? 1 : 0)) throw new Error("文案过长，请缩短后再提交。");

  const scale = image ? Math.min(1, innerWidth / image.width, imageSpace / image.height) : 0;
  const imageWidth = image ? Math.max(1, Math.floor(image.width * scale)) : 0;
  const imageHeight = image ? Math.max(1, Math.floor(image.height * scale)) : 0;
  const height = PADDING * 2 + textHeight + gap + imageHeight;
  const imageTop = PADDING + textHeight + gap;

  canvas.width = width;
  canvas.height = height;
  context.fillStyle = "white";
  context.fillRect(0, 0, width, height);
  context.fillStyle = "black";
  context.font = PRINT_FONT;
  context.textBaseline = "top";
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
  if (!bytes.some(Boolean)) throw new Error("预览为空白。请调整图片阈值或添加可见文字。");
  return { width, height, bytes };
}

export function bitmapPayload({ width, height, bytes }) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return { width, height, data: btoa(binary) };
}
