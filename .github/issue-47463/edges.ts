import { Terminal } from '@xterm/xterm'
import { ImageAddon } from '@xterm/addon-image'
import { bindWritePtyOutputToXterm } from './src/renderer/src/components/terminal-pane/pty-connection/output/write-pty-output-to-xterm'
import { buildInlineImageAddonOptions } from './src/renderer/src/lib/pane-manager/terminal-rendering/terminal-inline-image-options'
import { repaintTerminalAfterImageAdded } from './src/renderer/src/lib/pane-manager/terminal-rendering/terminal-image-added-repaint'
import { attachTerminalMouseWheelMultiplier } from './src/renderer/src/lib/pane-manager/terminal-input/pane-terminal-mouse-wheel'
window.prepare = async (): Promise<object> => {
  const term = new Terminal({
    allowProposedApi: true,
    rows: 20,
    cols: 64,
    scrollback: 5000,
    fontSize: 15,
    fontFamily: 'Consolas, Menlo, monospace',
    theme: { background: '#0a0a0a', foreground: '#f0f0f0' },
    lineHeight: 1.1
  })
  term.open(document.getElementById('terminal'))
  const addon = new ImageAddon(buildInlineImageAddonOptions())
  term.loadAddon(addon)
  repaintTerminalAfterImageAdded(term, addon)
  attachTerminalMouseWheelMultiplier(term)
  const send = (text: string): Promise<void> => new Promise((resolve) => term.write(text, resolve))
  let written = 0
  const session = {
    pane: { terminal: term },
    transport: { getPtyId: () => 'fixture' },
    transportStreamGeneration: 1,
    idleCursorReset: { processOutput: (data: string) => data },
    kittyKeyboardModes: { scan: () => {} },
    inputEchoDelay: { pendingInputAt: null, samples: [] },
    resetHiddenOutputRestoreIfPtyChanged: () => {},
    shouldProtectNativeWindowsSynchronizedOutput: true,
    synchronizedForegroundOutputActive: false,
    synchronizedForegroundMarkerTail: '',
    synchronizedForegroundFrameInteractive: false,
    synchronizedForegroundInteractivePresentPending: false,
    synchronizedForegroundFrameTogglesCursor: false,
    lastTerminalInputAt: Number.NEGATIVE_INFINITY,
    scheduleForegroundGridDriftCheck: () => {},
    shouldForceForegroundRenderRefresh: () => ({ refresh: false, inPlaceRewrite: false }),
    shouldRefreshForegroundSynchronously: () => false,
    isLatencySensitiveForegroundOutput: () => false,
    streamPosition: {
      invalidate: (): never => {
        throw Error('Image backlog dropped')
      }
    },
    beforeTerminalOutputWrite: (chunk: string): void => {
      written += chunk.length
    }
  }
  bindWritePtyOutputToXterm(session)
  const deliver = (text: string): Promise<void> =>
    new Promise((resolve, reject) => {
      written = 0
      const deadline = setTimeout(
        () => reject(Error(`Parsed ${written} of ${text.length} chars`)),
        5000
      )
      const subscription = term.onWriteParsed(() => {
        if (written !== text.length || term.modes.synchronizedOutputMode) return
        clearTimeout(deadline)
        subscription.dispose()
        resolve()
      })
      for (let offset = 0; offset < text.length; offset += 65536) {
        session.writePtyOutputToXterm(text.slice(offset, offset + 65536), true)
      }
    })
  const paint = (): Promise<number> => new Promise((resolve) => requestAnimationFrame(resolve))
  const native = window.createImageBitmap.bind(window)
  let decodes = 0
  window.createImageBitmap = (...args: unknown[]): Promise<ImageBitmap> => {
    decodes++
    return native(...args)
  }
  await send(
    Array.from({ length: 2500 }, (_, i) => 'Seeded terminal message ' + i + '\r\n').join('')
  )
  await send('\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[?25l')
  await paint()

  const { width, height } = term.dimensions.css.cell
  const rows = term.rows
  const tile = 10
  const tops = [21, 35, 49]
  const swatches = [
    [252, 161, 92],
    [86, 215, 191],
    [130, 174, 246]
  ]
  const names = ['Harmonics', 'Frequency sweep', 'Pulse train']
  const columns = 58
  const stepCount = 60
  const makeImage = (i: number): string => {
    const c = document.createElement('canvas')
    c.width = 1080
    c.height = 450
    const ctx = c.getContext('2d')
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
  const pngs = names.map((_, i) => makeImage(i))
  const kitty = (params: string): string => `\x1b_G${params}\x1b\\`
  const loaded = new Set<number>()
  let active = new Set<number>()
  const at = (row: number, col = 1): string => `\x1b[${row + 1};${col}H`
  type Placement = { i: number; row: number; skip: number; count: number }
  const place = (v: Placement): string => {
    const { i, row, skip, count } = v
    const id = i + 1
    const options = `i=${id},q=2,C=1,c=${columns},r=${count},x=0,y=${45 * skip},w=1080,h=${45 * count}`
    let result = at(row, 4)
    if (loaded.has(id)) return result + kitty(`a=p,${options}`)
    loaded.add(id)
    const png = pngs[i]
    for (let offset = 0; offset < png.length; offset += 4096) {
      const header = offset === 0 ? `a=T,f=100,t=d,${options},` : ''
      result += kitty(
        `${header}m=${Number(offset + 4096 < png.length)};${png.slice(offset, offset + 4096)}`
      )
    }
    return result
  }
  const lines = new Map<number, string>()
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
    lines.set(tops[i] - 3, '  ' + notes[i])
    lines.set(tops[i] - 1, dim(`  0${i + 1}    trace-0${i + 1}.png     1080 × 450`))
  }
  for (let i = 0; i < 3; i++) lines.set(10 + i, dim(`  ✓  Channel 0${i + 1}     ${names[i]}`))
  lines.set(14, '  Here are the results, in order.')
  lines.set(60, '  All three traces use the same time scale.')
  lines.set(62, dim('  ✓  Saved 3 PNG previews'))
  lines.set(64, '› Summarize the differences.')
  lines.set(66, '  The first trace has a repeating shape. The second')
  lines.set(67, '  speeds up, while the third switches sharply.')
  const visibleAt = (offset: number): Placement[] =>
    tops.flatMap((top, i) => {
      const row = Math.max(0, top - offset)
      const skip = Math.max(0, offset - top)
      const count = Math.min(tile - skip, rows - row)
      return count > 0 ? [{ i, row, skip, count }] : []
    })
  const makeFrame = (offset: number, visible: Placement[]): string => {
    let out = '\x1b[?2026h\x1b[?25l'
    for (const id of active) out += kitty(`a=d,d=i,i=${id},q=2`)
    active = new Set(visible.map((v) => v.i + 1))
    for (let row = 0; row < rows; row++) {
      out += at(row) + '\x1b[2K' + (lines.get(offset + row) ?? '')
    }
    for (const v of visible) out += place(v)
    return out + at(rows - 1) + '\x1b[?2026l'
  }
  let up = 0,
    down = 0
  term.onData((s: string): void => {
    if (s.includes('[<64;')) up++
    if (s.includes('[<65;')) down++
  })
  const wheel = async (dir: number): Promise<void> => {
    const prev = dir > 0 ? down : up
    const e = new WheelEvent('wheel', {
      deltaMode: 0,
      deltaY: dir * height,
      clientX: 132,
      clientY: 160,
      bubbles: true,
      cancelable: true
    })
    Object.defineProperty(e, 'wheelDeltaY', { value: -Math.round(height) * dir })
    term.element.querySelector('.xterm-screen').dispatchEvent(e)
    await Promise.resolve()
    if ((dir > 0 ? down : up) !== prev + 1) throw Error(JSON.stringify({ dir, prev, up, down }))
    session.lastTerminalInputAt = performance.now()
  }
  const inspect = (visible: Placement[]): { gaps: number; stale: number; wrong: number } => {
    const canvas = document.querySelector<HTMLCanvasElement>('.xterm-image-layer-top')
    const screen = Math.round(rows * height)
    const expected = new Int8Array(screen).fill(-1)
    for (const v of visible)
      expected.fill(v.i, Math.round(v.row * height), Math.round((v.row + v.count) * height))
    let gaps = 0,
      stale = 0,
      wrong = 0
    for (const col of [3.8, 24, 54]) {
      const pixels = canvas
        ?.getContext('2d')
        ?.getImageData(Math.round(col * width), 0, 1, screen).data
      for (let y = 0; y < screen; y++) {
        const color = expected[y]
        const alpha = pixels?.[4 * y + 3] ?? 0
        if (color < 0) {
          if (alpha > 0) stale++
        } else if (alpha !== 255) gaps++
        else if (col === 3.8 && swatches[color].some((c, k) => Math.abs(c - pixels[4 * y + k]) > 8))
          wrong++
      }
    }
    return { gaps, stale, wrong }
  }
  let position = 0
  let previous: Placement[] = []
  const cycle = 2 * stepCount
  session.lastTerminalInputAt = performance.now()
  await deliver(makeFrame(0, []))
  for (let i = 0; i < 8; i++) await paint()
  window.step = async (n: number): Promise<object> => {
    const offset = stepCount - Math.abs((n % cycle) - stepCount)
    const dir = offset - position
    if (Math.abs(dir) !== 1) throw Error('Expected adjacent scroll positions')
    const visible = visibleAt(offset)
    const entries = visible.filter((v) => !previous.some((p) => p.i === v.i))
    const exits = previous.filter((p) => !visible.some((v) => v.i === p.i))
    const cold = entries.some((v) => !loaded.has(v.i + 1))
    const frame = makeFrame(offset, visible)
    const startDecodes = decodes
    await wheel(dir)
    const start = performance.now()
    await deliver(frame)
    const parsed = performance.now() - start
    await paint()
    const time = performance.now() - start
    const check = inspect(visible)
    previous = visible
    position = offset
    return {
      n,
      dir,
      offset,
      start,
      cold,
      entry: entries.length,
      exit: exits.length,
      clipped: visible.some((v) => v.count < tile),
      visible: visible.length,
      time,
      parsed,
      decodes: decodes - startDecodes,
      total: decodes,
      up,
      down,
      chars: frame.length,
      sync: term.modes.synchronizedOutputMode,
      ...check
    }
  }
  return {
    cycle,
    pngLengths: pngs.map((p) => p.length),
    width,
    height,
    dpr: devicePixelRatio,
    renderer: navigator.userAgent
  }
}
