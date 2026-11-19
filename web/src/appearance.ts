import { reactive, watchEffect } from 'vue'

type Theme = 'system' | 'light' | 'dark'
const storageKey = 'print-agent-appearance'
const defaultAccent = '#165dff'
const prefersDark = matchMedia('(prefers-color-scheme: dark)')

function readAppearance(): { theme: Theme; accent: string } {
  try {
    const data = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    return {
      theme: ['system', 'light', 'dark'].includes(data?.theme) ? data.theme : 'system',
      accent: /^#[\da-f]{6}$/i.test(data?.accent ?? '') ? data.accent : defaultAccent,
    }
  } catch {
    return { theme: 'system', accent: defaultAccent }
  }
}

export const appearance = reactive(readAppearance())

function luminance(rgb: number[]) {
  const [red = 0, green = 0, blue = 0] = rgb.map((value) => {
    const channel = value / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

function mix(rgb: number[], target: number, amount: number) {
  return rgb.map((channel) => Math.round(channel + (target - channel) * amount))
}

function applyAppearance() {
  const dark = appearance.theme === 'dark' || (appearance.theme === 'system' && prefersDark.matches)
  const root = document.documentElement
  root.dataset.theme = dark ? 'dark' : 'light'
  document.body.toggleAttribute('arco-theme', dark)
  if (dark) document.body.setAttribute('arco-theme', 'dark')
  const accent = /^#[\da-f]{6}$/i.test(appearance.accent) ? appearance.accent : defaultAccent
  const rgb = [1, 3, 5].map((offset) => Number.parseInt(accent.slice(offset, offset + 2), 16))
  let primary = rgb
  while (luminance(primary) > 0.179) primary = mix(primary, 0, 0.08)
  let link = rgb
  const background = dark ? 0.025 : 0.93
  for (let step = 0; step < 12; step += 1) {
    const shade = luminance(link)
    if ((Math.max(shade, background) + 0.05) / (Math.min(shade, background) + 0.05) >= 4.5) break
    link = mix(link, dark ? 255 : 0, 0.16)
  }
  const tones = [
    ...[.92, .8, .62, .42].map((amount) => mix(rgb, dark ? 0 : 255, amount)),
    mix(primary, 0, .12), primary, mix(primary, 0, .22),
    ...[.42, .62, .8].map((amount) => mix(rgb, dark ? 255 : 0, amount)),
  ]
  root.style.setProperty('--app-accent', accent)
  root.style.setProperty('--app-link', `rgb(${link.join(',')})`)
  tones.forEach((channels, index) => document.body.style.setProperty(`--arcoblue-${index + 1}`, channels.join(',')))
}

watchEffect(() => {
  applyAppearance()
  try {
    localStorage.setItem(storageKey, JSON.stringify(appearance))
  } catch {
    // The active palette still works with browser storage disabled.
  }
})
prefersDark.addEventListener('change', applyAppearance)

export function resetAccent() {
  appearance.accent = defaultAccent
}
