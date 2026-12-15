import { Terminal } from '@xterm/xterm'
import { ImageAddon } from '@xterm/addon-image'
import { bindWritePtyOutputToXterm } from './src/renderer/src/components/terminal-pane/pty-connection/output/write-pty-output-to-xterm'
import { buildInlineImageAddonOptions } from './src/renderer/src/lib/pane-manager/terminal-rendering/terminal-inline-image-options'
import { repaintTerminalAfterImageAdded } from './src/renderer/src/lib/pane-manager/terminal-rendering/terminal-image-added-repaint'
import { attachTerminalMouseWheelMultiplier } from './src/renderer/src/lib/pane-manager/terminal-input/pane-terminal-mouse-wheel'
import { lines, names, swatches, tops, makeImage } from 'seeded-previews'

import { driveRealtime } from 'realtime'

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
        throw new Error('Image backlog dropped')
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
        () => reject(new Error(`Parsed ${written} of ${text.length} chars`)),
        5000
      )
      const subscription = term.onWriteParsed(() => {
        if (written !== text.length || term.modes.synchronizedOutputMode) {
          return
        }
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
  await send(Array.from({ length: 2500 }, (_, i) => `Seeded terminal message ${i}\r\n`).join(''))
  await send('\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[?25l')
  await paint()

  const { width, height } = term.dimensions.css.cell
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
    const { i, row, skip, count } = v
    const id = i + 1
    const options = `i=${id},q=2,C=1,c=${columns},r=${count},x=0,y=${45 * skip},w=1080,h=${45 * count}`
    let result = at(row, 4)
    if (loaded.has(id)) {
      return result + kitty(`a=p,${options}`)
    }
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
  const visibleAt = (offset: number): Placement[] =>
    tops.flatMap((top, i) => {
      const row = Math.max(0, top - offset)
      const skip = Math.max(0, offset - top)
      const count = Math.min(tile - skip, rows - row)
      return count > 0 ? [{ i, row, skip, count }] : []
    })
  const makeFrame = (offset: number, visible: Placement[], serial = 0): string => {
    let out = '\x1b[?2026h\x1b[?25l'
    for (const id of active) {
      out += kitty(`a=d,d=i,i=${id},q=2`)
    }
    active = new Set(visible.map((v) => v.i + 1))
    for (let row = 0; row < rows; row++) {
      out += `${at(row)}\x1b[2K${lines.get(offset + row) ?? ''}`
      // A binary counter in the unused last column identifies the committed terminal redraw.
      if (row < 9 && serial & (1 << row)) {
        out += `${at(row, term.cols)}\x1b[107m \x1b[0m`
      }
    }
    for (const v of visible) {
      out += place(v)
    }
    return `${out + at(rows - 1)}\x1b[?2026l`
  }
  let up = 0,
    down = 0
  term.onData((s: string): void => {
    if (s.includes('[<64;')) {
      up++
    }
    if (s.includes('[<65;')) {
      down++
    }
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
    if ((dir > 0 ? down : up) !== prev + 1) {
      throw new Error(JSON.stringify({ dir, prev, up, down }))
    }
    session.lastTerminalInputAt = performance.now()
  }
  const inspect = (visible: Placement[]): { gaps: number; stale: number; wrong: number } => {
    const canvas = document.querySelector<HTMLCanvasElement>('.xterm-image-layer-top')
    const screen = Math.round(rows * height)
    const expected = new Int8Array(screen).fill(-1)
    for (const v of visible) {
      expected.fill(v.i, Math.round(v.row * height), Math.round((v.row + v.count) * height))
    }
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
          if (alpha > 0) {
            stale++
          }
        } else if (alpha !== 255) {
          gaps++
        } else if (
          col === 3.8 &&
          swatches[color].some((c, k) => Math.abs(c - pixels[4 * y + k]) > 8)
        ) {
          wrong++
        }
      }
    }
    return { gaps, stale, wrong }
  }
  let position = 0
  let previous: Placement[] = []
  const cycle = 2 * stepCount
  session.lastTerminalInputAt = performance.now()
  await deliver(makeFrame(0, []))
  for (let i = 0; i < 8; i++) {
    await paint()
  }
  window.realtime = async (): Promise<object> => {
    const rect = term.element.querySelector('.xterm-screen').getBoundingClientRect()
    let chars = 0
    written = 0
    const trace = await driveRealtime(
      stepCount,
      async (n: number, offset: number): Promise<number> => {
        await wheel(offset - position)
        position = offset
        const frame = makeFrame(offset, visibleAt(offset), n)
        chars += frame.length
        for (let i = 0; i < frame.length; i += 65536) {
          session.writePtyOutputToXterm(frame.slice(i, i + 65536), true)
        }

        return decodes
      },
      async (): Promise<void> => {
        while (chars !== written) {
          await paint()
        }
        await send('\x1b[0m')
      }
    )
    if (chars !== written || term.modes.synchronizedOutputMode || up !== 180 || down !== 180) {
      throw new Error(
        JSON.stringify({ chars, written, up, down, sync: term.modes.synchronizedOutputMode })
      )
    }
    return {
      ...trace,
      chars,
      decodes,
      up,
      down,
      lastColumnX: (rect.left + (term.cols - 0.5) * width) * devicePixelRatio,
      topY: rect.top * devicePixelRatio,
      rowHeight: height * devicePixelRatio
    }
  }
  window.step = async (n: number): Promise<object> => {
    const offset = stepCount - Math.abs((n % cycle) - stepCount)
    const dir = offset - position
    if (Math.abs(dir) !== 1) {
      throw new Error('Expected adjacent scroll positions')
    }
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
