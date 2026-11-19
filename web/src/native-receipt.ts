export interface NativeReceiptOptions {
  encoding: 'utf-8' | 'gb18030'
  align: 'left' | 'center' | 'right'
  bold: boolean
  double_size: boolean
  underline: boolean
  qr_code: string
  barcode: string
  currency: string
  time_zone: string
  copies: number
  cut: 'none' | 'full' | 'partial'
  feed_lines: number
  overflow: 'wrap' | 'truncate'
  max_lines: number
}

export interface NativeReceiptPreview {
  columns: number
  lines: string[]
  truncated: boolean
}

export function defaultReceiptOptions(): NativeReceiptOptions {
  return {
    encoding: 'utf-8', align: 'left', bold: false, double_size: false, underline: false,
    qr_code: '', barcode: '', currency: '', time_zone: '',
    copies: 1, cut: 'partial', feed_lines: 4, overflow: 'wrap', max_lines: 200,
  }
}

export function receiptVariableNames(...values: string[]): string[] {
  const names = new Set<string>();
  for (const value of values) {
    for (const match of value.matchAll(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]{0,47})\s*\}\}/g)) {
      if (match[1]) names.add(match[1]);
    }
  }
  return [...names];
}
