<script setup lang="ts">
import type { NativeReceiptOptions } from '../native-receipt'

const settings = defineModel<NativeReceiptOptions>({ required: true })
defineProps<{ hasAmount: boolean; hasTime: boolean; barcodeLimit: number }>()
</script>

<template>
  <a-card class="view-card native-settings" :bordered="true">
    <h2>ESC/POS 设置</h2>
    <div class="native-fields">
      <div class="native-group">
        <div class="native-field">
          <label for="receipt-encoding">字符集</label>
          <a-select id="receipt-encoding" v-model="settings.encoding" aria-label="字符集">
            <a-option value="utf-8">UTF-8</a-option>
            <a-option value="gb18030">GB18030</a-option>
          </a-select>
        </div>
        <div class="native-field">
          <label for="receipt-alignment">对齐</label>
          <a-select id="receipt-alignment" v-model="settings.align" aria-label="对齐">
            <a-option value="left">靠左</a-option>
            <a-option value="center">居中</a-option>
            <a-option value="right">靠右</a-option>
          </a-select>
        </div>
      </div>
      <p class="native-hint muted">字符集须与打印机当前设置一致。</p>
      <div class="native-toggles" role="group" aria-label="文字样式">
        <a-checkbox v-model="settings.bold">加粗</a-checkbox>
        <a-checkbox v-model="settings.double_size">放大</a-checkbox>
        <a-checkbox v-model="settings.underline">下划线</a-checkbox>
      </div>
      <div class="native-field">
        <label for="receipt-qr">二维码内容</label>
        <a-input v-model="settings.qr_code" :input-attrs="{ id: 'receipt-qr' }" :max-length="512" placeholder="可选，支持变量" />
      </div>
      <div class="native-field">
        <label for="receipt-barcode">Code 128 条码内容</label>
        <a-input v-model="settings.barcode" :input-attrs="{ id: 'receipt-barcode', 'aria-describedby': 'receipt-barcode-help' }" :max-length="256" placeholder="可选，支持变量" />
        <p id="receipt-barcode-help" class="native-hint muted">渲染后最多 {{ barcodeLimit }} 个 ASCII 可打印字符。</p>
      </div>
      <div v-if="hasAmount || hasTime" class="native-group">
        <div v-if="hasAmount" class="native-field">
          <label for="receipt-currency">货币代码</label>
          <a-input v-model="settings.currency" :input-attrs="{ id: 'receipt-currency', autocapitalize: 'characters' }" :max-length="3" placeholder="可选，如 CNY" />
        </div>
        <div v-if="hasTime" class="native-field">
          <label for="receipt-timezone">打印时区</label>
          <a-input v-model="settings.time_zone" :input-attrs="{ id: 'receipt-timezone' }" :max-length="64" placeholder="默认 Asia/Shanghai" />
        </div>
      </div>
      <details>
        <summary>出纸设置</summary>
        <div class="native-padding native-fields">
          <div class="native-group">
            <div class="native-field">
              <label for="receipt-copies">份数</label>
              <a-input-number id="receipt-copies" v-model="settings.copies" :min="1" :max="5" :precision="0" />
            </div>
            <div class="native-field">
              <label for="receipt-cut">切纸</label>
              <a-select id="receipt-cut" v-model="settings.cut" aria-label="切纸">
                <a-option value="partial">半切</a-option>
                <a-option value="full">全切</a-option>
                <a-option value="none">不切</a-option>
              </a-select>
            </div>
          </div>
          <div class="native-group">
            <div class="native-field">
              <label for="receipt-feed">尾部走纸行数</label>
              <a-input-number id="receipt-feed" v-model="settings.feed_lines" :min="0" :max="10" :precision="0" />
            </div>
            <div class="native-field">
              <label for="receipt-overflow">长文处理</label>
              <a-select id="receipt-overflow" v-model="settings.overflow" aria-label="长文处理">
                <a-option value="wrap">自动换行</a-option>
                <a-option value="truncate">超出行数时截断</a-option>
              </a-select>
            </div>
          </div>
          <div v-if="settings.overflow === 'truncate'" class="native-field">
            <label for="receipt-max-lines">最多打印行数</label>
            <a-input-number id="receipt-max-lines" v-model="settings.max_lines" :min="1" :max="300" :precision="0" />
          </div>
        </div>
      </details>
    </div>
  </a-card>
</template>

<style scoped>
.native-settings h2 { margin: 0 0 16px; font-size: 16px; line-height: 24px; font-weight: 600; }
.native-fields, .native-field, .native-group { display: grid; min-width: 0; }
.native-fields { gap: 12px; }
.native-field, .native-group { gap: 8px; }
.native-group { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.native-field label { color: var(--color-text-1); font-weight: 500; }
.native-toggles { display: flex; flex-wrap: wrap; gap: 8px; }
.native-hint { margin: 0; font-size: 12px; line-height: 16px; }
.native-padding { padding-top: 8px; }
summary { cursor: pointer; width: fit-content; }
@media (max-width: 480px) { .native-group { grid-template-columns: minmax(0, 1fr); } }
</style>
