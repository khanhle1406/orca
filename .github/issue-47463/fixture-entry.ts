import { checkFileImages } from './.github/issue-47463/regressions'
import { Terminal } from '@xterm/xterm'
import { ImageAddon } from '@xterm/addon-image'
import { bindWritePtyOutputToXterm } from './src/renderer/src/components/terminal-pane/pty-connection/output/write-pty-output-to-xterm'
import { buildInlineImageAddonOptions } from './src/renderer/src/lib/pane-manager/terminal-rendering/terminal-inline-image-options'
import { repaintTerminalAfterImageAdded } from './src/renderer/src/lib/pane-manager/terminal-rendering/terminal-image-added-repaint'
import { attachTerminalMouseWheelMultiplier } from './src/renderer/src/lib/pane-manager/terminal-input/pane-terminal-mouse-wheel'
window.sample = async (): Promise<object> => {
  await checkFileImages()
  const term = new Terminal({
    allowProposedApi: true,
    rows: 40,
    cols: 104,
    scrollback: 5000,
    fontSize: 14,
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
  const pngs = ['#ec4e37', '#4ab581', '#2785ce'].map((fill: string, i: number): string => {
    const c = document.createElement('canvas')
    c.width = 680
    c.height = 350
    const ctx = c.getContext('2d')
    ctx.fillStyle = fill
    const noise = ctx.createImageData(c.width, c.height)
    let seed = i + 1
    for (let n = 0; n < noise.data.length; n++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      noise.data[n] = n % 4 === 3 ? 255 : seed >>> 24
    }
    ctx.putImageData(noise, 0, 0)
    ctx.fillRect(0, 0, 680, 18)
    ctx.fillStyle = 'white'
    ctx.font = '24px monospace'
    ctx.fillText(`Preview ${i + 1}`, 20, 48)
    for (let j = 0; j < 85; j++) {
      ctx.fillRect(j * 8, 210 - ((j * 13 + 7 * i) % 132), 5, 130)
    }
    return c.toDataURL().split(',')[1]
  })
  const kitty = (s: string): string => `\x1b_G${s}\x1b\\`
  const transmit = (id: number, png: string): string => {
    let result = ''
    for (let n = 0; n < png.length; n += 4096) {
      const header = n === 0 ? `a=T,f=100,t=d,i=${id},q=2,c=60,r=8,C=1,` : ''
      result += kitty(`${header}m=${Number(n + 4096 < png.length)};${png.slice(n, n + 4096)}`)
    }
    return result
  }
  const frame = (step: number, first: boolean): string => {
    let out = '\x1b[?2026h\x1b[?25l'
    for (let i = 0; i < 3; i++) {
      const id = i + 1
      const pos = `\x1b[${2 + step + 10 * i};4H`
      if (!first) {
        out += kitty(`a=d,d=i,i=${id},q=2`)
      }
      out += pos + (first ? transmit(id, pngs[i]) : kitty(`a=p,i=${id},q=2,c=60,r=8,C=1`))
    }
    return `${out}\x1b[40;1H\x1b[?2026l`
  }
  const firstFrame = frame(0, true)
  const startLoad = performance.now()
  await deliver(firstFrame)
  const initialParseMs = performance.now() - startLoad
  const idle: number[] = []
  let previous = await paint()
  for (let i = 0; i < 20; i++) {
    const now = await paint()
    idle.push(now - previous)
    previous = now
  }
  idle.sort((a, b) => a - b)
  const canvas = (): HTMLCanvasElement => document.querySelector('.xterm-image-layer-top')
  const check = (step: number): number => {
    if (!canvas()) {
      return 3
    }
    const ctx = canvas().getContext('2d')
    let missed = 0
    for (let i = 0; i < 3; i++) {
      const row = 1 + step + i * 10
      const y = Math.round(row * height)
      const h = Math.round((row + 8) * height) - y
      const pixels = ctx.getImageData(Math.round(width * 16), y, 1, h).data
      for (let k = 3; k < pixels.length; k += 4) {
        if (pixels[k] !== 255) {
          missed++
          break
        }
      }
    }
    return missed
  }
  const initial = check(0)
  let missing = 0,
    reports = 0,
    up = 0,
    down = 0
  term.onData((s: string) => {
    reports++
    if (s.includes('[<64;')) {
      up++
    }
    if (s.includes('[<65;')) {
      down++
    }
  })
  const times: number[] = []
  const writes: number[] = []
  const warmed = decodes
  for (let k = 1; k <= 72; k++) {
    const dir = (k - 1) % 18 < 9 ? 1 : -1
    const step = 9 - Math.abs((k % 18) - 9)
    const e = new WheelEvent('wheel', {
      deltaMode: 0,
      deltaY: dir * 100,
      clientX: 144,
      clientY: 184,
      bubbles: true,
      cancelable: true
    })
    Object.defineProperty(e, 'wheelDeltaY', { value: -120 * dir })
    term.element.querySelector('.xterm-screen').dispatchEvent(e)
    await Promise.resolve()
    const start = performance.now()
    await deliver(frame(step, false))
    writes.push(performance.now() - start)
    await paint()
    times.push(performance.now() - start)
    missing += check(step)
  }
  times.sort((a, b) => a - b)
  writes.sort((a, b) => a - b)
  return {
    dpr: devicePixelRatio,
    width,
    height,
    pngLengths: pngs.map((p) => p.length),
    initialFrameChars: firstFrame.length,
    initialParseMs,
    initial,
    missing,
    frames: times.length,
    decodesAtStart: warmed,
    decodesDuringScroll: decodes - warmed,
    reports,
    up,
    down,
    idleFrameP50: idle[9],
    idleFrameP95: idle[18],
    writeP50: writes[35],
    writeP95: writes[68],
    writeToNextFrameP50: times[35],
    writeToNextFrameP95: times[68],
    lastSync: term.modes.synchronizedOutputMode
  }
}
