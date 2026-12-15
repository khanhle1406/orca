export const tops = [21, 35, 49]
export const swatches = [
  [252, 161, 92],
  [86, 215, 191],
  [130, 174, 246]
]
export const names = ['Harmonics', 'Frequency sweep', 'Pulse train']
export const makeImage = (i: number): string => {
  const c = document.createElement('canvas')
  c.width = 1080
  c.height = 450
  const ctx = c.getContext('2d')
  if (!ctx) {
    throw new Error('No 2D canvas')
  }
  const rgb = swatches[i]
  const ink = `rgb(${rgb.join(',')})`
  const field = ctx.createImageData(c.width, c.height)
  let seed = i + 1
  const next = (): number => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return seed >>> 28
  }
  for (let y = 0; y < c.height; ++y) {
    for (let x = 0; x < c.width; ++x) {
      const strength = 0.12 + 0.4 * Math.exp(-((x - 850) ** 2 + (y - 310) ** 2) / 96000)
      const pos = (y * c.width + x) * 4
      for (let channel = 0; channel < 3; channel++) {
        field.data[pos + channel] = Math.round(7 + rgb[channel] * strength + next())
      }
      field.data[pos + 3] = 255
    }
  }
  ctx.putImageData(field, 0, 0)
  ctx.fillStyle = ink
  ctx.fillRect(0, 0, 32, c.height)
  ctx.strokeStyle = 'rgba(255,255,255,0.19)'
  ctx.lineWidth = 1
  ctx.beginPath()
  for (let n = 0; n <= 10; n++) {
    ctx.moveTo(78 + n * 96, 112)
    ctx.lineTo(78 + n * 96, 382)
  }
  for (let n = 0; n <= 5; n++) {
    ctx.moveTo(78, 112 + n * 54)
    ctx.lineTo(1038, 112 + n * 54)
  }
  ctx.stroke()
  ctx.fillStyle = 'white'
  ctx.font = '600 42px sans-serif'
  ctx.fillText(names[i], 76, 72)
  ctx.font = '25px monospace'
  ctx.fillStyle = ink
  ctx.fillText(`TRACE   0${i + 1} / 03`, 816, 69)
  ctx.fillStyle = 'rgba(255,255,255,0.8)'
  ctx.fillText('0 ms', 78, 425)
  ctx.fillText('500 ms', 500, 425)
  ctx.fillText('1000 ms', 928, 425)
  for (let k = 0; k < 6; k++) {
    ctx.globalAlpha = k === 5 ? 1 : 0.2
    ctx.strokeStyle = ink
    ctx.lineWidth = k === 5 ? 6 : 3
    ctx.beginPath()
    for (let x = 0; x <= 960; x++) {
      const t = x / 960
      const p = 2 * Math.PI * t
      const v =
        i === 0
          ? 68 * Math.sin(3 * p) + 35 * Math.sin(7 * p + 0.5)
          : i === 1
            ? (40 + 74 * t) * Math.sin(2 * p + 7 * p * t)
            : 85 * Math.tanh(Math.sin(4 * p) * 4) + 14 * Math.sin(13 * p)
      ctx.lineTo(78 + x, 247 - v * (0.6 + k * 0.08))
    }
    ctx.stroke()
  }
  return c.toDataURL('image/png').split(',')[1]
}
export const lines = new Map<number, string>()
const dim = (s: string): string => `\x1b[38;2;172;172;172m${s}\x1b[0m`
lines.set(0, '› Plot the three signals on a shared time scale.')
lines.set(2, '  I’ll use one second of data for each trace.')
lines.set(4, dim('  Sample rate     1,000 Hz'))
lines.set(5, dim('  Input           3 channels'))
lines.set(6, dim('  Range           0 to 1,000 ms'))
lines.set(8, '  The samples are ready. Rendering the previews.')
const notes = [
  'Two frequencies combine in the first trace.',
  'The oscillations get faster from left to right.',
  'The final trace alternates between two levels.'
]
for (let i = 0; i < 3; i++) {
  lines.set(tops[i] - 3, `  ${notes[i]}`)
  lines.set(tops[i] - 1, dim(`  0${i + 1}    trace-0${i + 1}.png     1080 × 450`))
}
for (let i = 0; i < 3; i++) {
  lines.set(10 + i, dim(`  ✓  Channel 0${i + 1}     ${names[i]}`))
}
lines.set(14, '  Here are the results, in order.')
lines.set(60, '  All three traces use the same time scale.')
lines.set(62, dim('  ✓  Saved 3 PNG previews'))
lines.set(64, '› Summarize the differences.')
lines.set(66, '  The first trace has a repeating shape. The second')
lines.set(67, '  speeds up, while the third switches sharply.')
