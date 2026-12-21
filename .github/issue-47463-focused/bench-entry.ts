import { Terminal } from '@xterm/xterm'
import { ImageAddon } from '@xterm/addon-image'
import { WebglAddon } from '@xterm/addon-webgl'
import { buildInlineImageAddonOptions } from './src/renderer/src/lib/pane-manager/terminal-rendering/terminal-inline-image-options'
import { repaintTerminalAfterImageAdded } from './src/renderer/src/lib/pane-manager/terminal-rendering/terminal-image-added-repaint'
import { lines, names, swatches, tops, makeImage } from 'seeded-previews'

declare global {
  interface Window {
    runBench: (mode?: string, renderer?: string) => Promise<object>
  }
}

const pct = (values: number[], p: number): number => {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return Math.round(sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] * 10) / 10
}

window.runBench = async (mode = 'steps', renderer = 'dom'): Promise<object> => {
  const term = new Terminal({
    allowProposedApi: true,
    rows: 20,
    cols: 64,
    scrollback: 5000,
    fontSize: 15,
    fontFamily: 'Menlo, monospace',
    theme: { background: '#0a0a0a', foreground: '#f0f0f0' },
    lineHeight: 1.1
  })
  term.open(document.getElementById('terminal') as HTMLElement)
  let webglActive = false
  if (renderer === 'webgl') {
    const webgl = new WebglAddon()
    term.loadAddon(webgl)
    webglActive = !!document.querySelector('.xterm-screen canvas')
    if (!webglActive) throw new Error('WebGL renderer did not attach')
  }
  const addon = new ImageAddon(buildInlineImageAddonOptions())
  term.loadAddon(addon)
  repaintTerminalAfterImageAdded(term as never, addon as never)
  const send = (text: string): Promise<void> => new Promise((resolve) => term.write(text, resolve))
  const paint = (): Promise<number> => new Promise((resolve) => requestAnimationFrame(resolve))
  const native = window.createImageBitmap.bind(window)
  let decodes = 0
  window.createImageBitmap = ((...args: Parameters<typeof createImageBitmap>) => {
    decodes++
    return native(...args)
  }) as typeof createImageBitmap
  await send(Array.from({ length: 2500 }, (_, i) => `Seeded terminal message ${i}\r\n`).join(''))
  await send('\x1b[?1049h\x1b[?25l')
  await paint()

  const { width, height } = (term as unknown as { dimensions: { css: { cell: { width: number; height: number } } } }).dimensions.css.cell
  const rows = term.rows
  const tile = 10
  const columns = 58
  const stepCount = 60
  const pngs = names.map((_, i) => makeImage(i))
  const kitty = (params: string): string => `\x1b_G${params}\x1b\\`
  const loaded = new Set<number>()
  let active = new Set<number>()
  const at = (row: number, col = 1): string => `\x1b[${row + 1};${col}H`
  type Placement = { i: number; row: number; skip: number; count: number }
  const place = (v: Placement): string => {
    const id = v.i + 1
    const options = `i=${id},q=2,C=1,c=${columns},r=${v.count},x=0,y=${45 * v.skip},w=1080,h=${45 * v.count}`
    let result = at(v.row, 4)
    if (loaded.has(id)) return result + kitty(`a=p,${options}`)
    loaded.add(id)
    const png = pngs[v.i]
    for (let offset = 0; offset < png.length; offset += 4096) {
      const header = offset === 0 ? `a=T,f=100,t=d,${options},` : ''
      result += kitty(`${header}m=${Number(offset + 4096 < png.length)};${png.slice(offset, offset + 4096)}`)
    }
    return result
  }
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
    for (let row = 0; row < rows; row++) out += `${at(row)}\x1b[2K${lines.get(offset + row) ?? ''}`
    for (const v of visible) out += place(v)
    return `${out + at(rows - 1)}\x1b[?2026l`
  }
  const inspect = (visible: Placement[]): { gaps: number; stale: number; wrong: number } => {
    const canvas = document.querySelector<HTMLCanvasElement>('.xterm-image-layer-top')
    const screen = Math.round(rows * height)
    const expected = new Int8Array(screen).fill(-1)
    for (const v of visible) expected.fill(v.i, Math.round(v.row * height), Math.round((v.row + v.count) * height))
    let gaps = 0
    let stale = 0
    let wrong = 0
    for (const col of [3.8, 24, 54]) {
      const pixels = canvas?.getContext('2d')?.getImageData(Math.round(col * width), 0, 1, screen).data
      for (let y = 0; y < screen; y++) {
        const color = expected[y]
        const alpha = pixels?.[4 * y + 3] ?? 0
        if (color < 0) {
          if (alpha > 0) stale++
        } else if (alpha !== 255) {
          gaps++
        } else if (col === 3.8 && pixels && swatches[color].some((c, k) => Math.abs(c - pixels[4 * y + k]) > 8)) {
          wrong++
        }
      }
    }
    return { gaps, stale, wrong }
  }
  await send(makeFrame(0, []))
  for (let i = 0; i < 8; i++) await paint()

  const cycle = 2 * stepCount
  if (mode === 'realtime') {
    let parsedStep = 0
    let sentStep = 0
    const lags: number[] = []
    const shown = new Set<number>()
    let lastChangeAt = performance.now()
    let lastShown = -1
    let longestGap = 0
    let running = true
    let renderedStep = 0
    const renderLags: number[] = []
    let longestNoRender = 0
    const renderedSteps = new Set<number>()
    const renderTimes: number[] = []
    term.onRender(() => {
      renderTimes.push(performance.now())
      renderedStep = parsedStep
      renderedSteps.add(parsedStep)
    })
    const tick = (): void => {
      lags.push(sentStep - parsedStep)
      if (sentStep > 0) renderLags.push(sentStep - renderedStep)
      shown.add(parsedStep)
      const now = performance.now()
      if (parsedStep !== lastShown) {
        longestGap = Math.max(longestGap, now - lastChangeAt)
        lastChangeAt = now
        lastShown = parsedStep
      }
      if (running) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
    const badge = document.getElementById('badge')
    const input = document.getElementById('input')
    if (badge) badge.textContent = document.title
    console.log('CAPTURE_START')
    const start = performance.now()
    for (let n = 1; n <= 240; n++) {
      const due = start + ((n - 1) * 1000) / 60
      while (performance.now() < due) await new Promise((r) => setTimeout(r, Math.max(0, due - performance.now())))
      const offset = stepCount - Math.abs((n % cycle) - stepCount)
      sentStep = n
      if (input) input.textContent = `wheel input step ${String(n).padStart(3, ' ')}`
      const label = `\x1b[${rows};${columns + 1}H\x1b[30;47m ${String(n).padStart(3, ' ')} \x1b[0m`
      term.write(makeFrame(offset, visibleAt(offset)).replace(/\x1b\[\?2026l$/, `${label}\x1b[?2026l`), () => {
        parsedStep = n
      })
    }
    const sentAll = performance.now()
    while (parsedStep < 240) await paint()
    const drainMs = performance.now() - sentAll
    const settleStart = performance.now()
    while (renderedStep < 240 && performance.now() - settleStart < 3000) await paint()
    const end = performance.now()
    const points = [start, ...renderTimes.filter((t) => t > start && t <= end), end]
    for (let i = 1; i < points.length; i++) longestNoRender = Math.max(longestNoRender, points[i] - points[i - 1])
    await paint()
    for (let i = 0; i < 20; i++) await paint()
    console.log('CAPTURE_STOP')
    running = false
    return {
      mode,
      renderer,
      totalDecodes: decodes,
      sendMs: Math.round(sentAll - start),
      drainMs: Math.round(drainMs),
      distinctStepsShown: shown.size - 1,
      lagStepsP50: pct(lags, 50),
      lagStepsP95: pct(lags, 95),
      lagStepsMax: pct(lags, 100),
      longestNoUpdateMs: Math.round(longestGap),
      renderedDistinct: renderedSteps.size,
      renderLagP50: pct(renderLags, 50),
      renderLagP95: pct(renderLags, 95),
      renderLagMax: pct(renderLags, 100),
      longestNoRenderMs: Math.round(longestNoRender)
    }
  }
  const steps: { n: number; parsed: number; frame: number; decodes: number; gaps: number; stale: number; wrong: number; visible: number }[] = []
  for (let n = 1; n <= 240; n++) {
    const offset = stepCount - Math.abs((n % cycle) - stepCount)
    const visible = visibleAt(offset)
    const frame = makeFrame(offset, visible)
    const startDecodes = decodes
    const start = performance.now()
    await send(frame)
    const parsed = performance.now() - start
    await paint()
    const frameMs = performance.now() - start
    const check = visible.length ? inspect(visible) : { gaps: 0, stale: 0, wrong: 0 }
    steps.push({ n, parsed, frame: frameMs, decodes: decodes - startDecodes, visible: visible.length, ...check })
  }
  const first = steps.filter((s) => s.n <= stepCount && s.visible)
  const repeat = steps.filter((s) => s.n > stepCount && s.visible)
  const summarize = (list: typeof steps): object => ({
    samples: list.length,
    parsedP50: pct(list.map((s) => s.parsed), 50),
    parsedP95: pct(list.map((s) => s.parsed), 95),
    frameP50: pct(list.map((s) => s.frame), 50),
    frameP95: pct(list.map((s) => s.frame), 95),
    frameMax: pct(list.map((s) => s.frame), 100),
    decodes: list.reduce((a, s) => a + s.decodes, 0),
    incomplete: list.filter((s) => s.gaps > 0).length,
    stale: list.filter((s) => s.stale > 0).length,
    wrong: list.filter((s) => s.wrong > 0).length
  })
  return {
    mode,
    renderer,
    dpr: devicePixelRatio,
    cell: { width, height },
    pngKB: pngs.map((p) => Math.round((p.length * 3) / 4 / 1024)),
    totalDecodes: decodes,
    firstPass: summarize(first),
    repeatPasses: summarize(repeat),
    all: summarize(steps.filter((s) => s.visible))
  }
}
