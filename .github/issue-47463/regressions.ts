import { Terminal } from '@xterm/xterm'
import { ImageAddon } from '@xterm/addon-image'
import { buildInlineImageAddonOptions } from '../../src/renderer/src/lib/pane-manager/terminal-rendering/terminal-inline-image-options'
import { repaintTerminalAfterImageAdded } from '../../src/renderer/src/lib/pane-manager/terminal-rendering/terminal-image-added-repaint'

const frame = (): Promise<void> =>
  new Promise<void>((done): void => {
    requestAnimationFrame((): void => done())
  })
const move = (x: number, y: number): string => `\x1b[${y + 1};${x + 1}H`
const kitty = (body: string): string => `\x1b_G${body}\x1b\\`
const grid = 'c=12,r=3,C=1'
const put = kitty(`a=p,i=7,${grid}`)
const file = (name: string, params = grid): string =>
  kitty(`a=T,f=100,i=7,t=f,${params};${btoa(name)}`)
const show = (png: string, params = grid): string => kitty(`a=T,f=100,i=1,${params};${png}`)
const red = '#e02020'
const blue = '#1080ff'

function png(color: string, width = 100, height = 60): string {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) {
    throw new Error('Missing canvas context')
  }
  context.fillStyle = color
  context.fillRect(0, 0, width, height)
  const data = canvas.toDataURL('image/png').split(',')[1]
  canvas.width = canvas.height = 0
  return data
}

export async function checkFileImages(): Promise<void> {
  const seeded = { red: png(red), blue: png(blue) }
  for (const name of [
    'delete-I',
    'delete-A',
    'old-first',
    'new-first',
    'same-row',
    'same-column',
    'changed-crop',
    'changed-layer',
    'same-box',
    'zoom',
    'storage'
  ]) {
    const mount = document.createElement('div')
    document.body.appendChild(mount)
    const term = new Terminal({
      cols: 60,
      rows: 16,
      fontSize: 14,
      fontFamily: 'Consolas, Menlo, monospace',
      allowProposedApi: true
    })
    term.open(mount)
    const replies: string[] = []
    term.onData((text: string): void => {
      replies.push(text)
    })
    const reads = new Map<string, (value: Uint8Array) => void>()
    const options = {
      ...buildInlineImageAddonOptions(),
      readKittyFile: ({ path }: { path: string }): Promise<Uint8Array> =>
        new Promise<Uint8Array>((resolve): void => {
          reads.set(path, resolve)
        })
    }
    const addon = new ImageAddon(options)
    term.loadAddon(addon)
    const repaint = repaintTerminalAfterImageAdded(term, addon)
    const write = (s: string): Promise<void> =>
      new Promise<void>((resolve): void => term.write(s, resolve))
    const paint = async (): Promise<void> => {
      term.refresh(0, term.rows - 1)
      await frame()
      await frame()
    }
    const check = (pass: boolean, reason: string): void => {
      if (!pass) {
        throw new Error(`${name} ${reason} ${JSON.stringify(replies)}`)
      }
    }
    const waitFor = async (predicate: () => boolean): Promise<void> => {
      for (let i = 0; i < 240; i++) {
        if (predicate()) {
          return
        }
        await frame()
      }
      check(false, 'did not settle')
    }
    const finish = async (path: string, data: string): Promise<void> => {
      const resolve = reads.get(path)
      if (!resolve) {
        throw new Error(`${name} missing ${path}`)
      }
      reads.delete(path)
      resolve(Uint8Array.from(atob(data), (char: string): number => char.charCodeAt(0)))
      await paint()
    }
    const pixel = (col: number, row: number, layer = 'top'): number[] => {
      const cell = term.dimensions.css.cell
      const canvas = mount.querySelector<HTMLCanvasElement>(`.xterm-image-layer-${layer}`)
      const ctx = canvas?.getContext('2d')
      return ctx
        ? Array.from(
            ctx.getImageData(
              Math.floor((col + 0.5) * cell.width),
              Math.floor((row + 0.5) * cell.height),
              1,
              1
            ).data
          )
        : [0, 0, 0, 0]
    }
    try {
      await write('\x1b[?1049h')
      await paint()
      const { width, height } = term.dimensions.css.cell
      check(width > 0 && height > 0, 'missing metrics')
      if (name.startsWith('delete')) {
        await write(file('old') + kitty(name === 'delete-I' ? 'a=d,d=I,i=7' : 'a=d,d=A'))
        await finish('old', seeded.red)
        await write(put)
        await paint()
        check(
          replies.at(-1)?.includes('ENOENT') === true &&
            !addon.extractTileAtBufferCell(0, 0) &&
            !pixel(0, 0)[3],
          'late image returned'
        )
      } else if (name.endsWith('first')) {
        await write(file('old') + file('new'))
        for (const path of name === 'old-first' ? ['old', 'new'] : ['new', 'old']) {
          await finish(path, path === 'old' ? seeded.red : seeded.blue)
        }
        await waitFor((): boolean => replies.length >= 2)
        await write(move(2, 8) + put)
        await waitFor((): boolean => replies.length >= 3)
        await paint()
        check(
          replies.length === 3 &&
            replies.every((v: string): boolean => v.includes(';OK')) &&
            pixel(2, 8)[2] === 255,
          'latest file was not reused'
        )
      } else if (name === 'zoom') {
        await write(show(png(red, Math.floor(1.85 * width), Math.floor(height)), 'C=1'))
        await waitFor((): boolean => replies.length > 0)
        const before = addon.extractTileAtBufferCell(1, 0)?.width
        term.options.fontSize = 32
        await paint()
        const after = addon.extractTileAtBufferCell(1, 0)?.width
        check(
          Boolean(before && after && after > before) && pixel(1, 0)[0] === 224,
          'missing edge tile'
        )
      } else if (name === 'storage') {
        const rows = Math.ceil(5000000 / (200 * width * height))
        const box = `c=200,r=${rows},C=1`
        await write(show(png(red, 2000, 2500), box))
        await waitFor((): boolean => replies.length > 0)
        const initial = addon.storageUsage
        await write(kitty('a=d,d=i,i=1') + file('new', box))
        const pending = addon.storageUsage
        console.log(
          'Image storage MB',
          JSON.stringify({ initial, pending, limit: addon.storageLimit })
        )
        check(initial === 20 && pending > 12 && pending <= 32, 'overcommitted fallback')
        await finish('new', seeded.blue)
        await waitFor((): boolean => replies.length >= 2)
        check(Boolean(addon.extractTileAtBufferCell(0, 0)), 'lost pending reservation')
      } else {
        const x = name === 'same-row' ? 2 : 32
        const y = name === 'same-column' ? 8 : 2
        const params =
          name === 'changed-crop'
            ? `${grid},x=15,w=50`
            : name === 'changed-layer'
              ? `${grid},z=-1`
              : grid
        await write(move(32, 2) + show(seeded.red))
        await waitFor((): boolean => replies.length > 0)
        await paint()
        check(pixel(32, 2)[0] === 224, 'initial red missing')
        await write(kitty('a=d,d=i,i=1') + move(x, y) + file('new', params))
        await paint()
        if (name === 'same-box') {
          check(pixel(x, y)[0] === 224, 'valid fallback disappeared')
        } else {
          check(
            !pixel(32, 2)[3] && !pixel(x, y)[3] && !pixel(x, y, 'bottom')[3],
            'unrelated pixels survived'
          )
        }
        await finish('new', seeded.blue)
        await waitFor((): boolean => replies.length >= 2)
        await paint()
        check(
          pixel(x, y, name === 'changed-layer' ? 'bottom' : 'top')[2] === 255,
          'replacement missing'
        )
      }
      console.log('Kitty image PASS', name)
    } finally {
      repaint?.dispose()
      term.dispose()
      mount.remove()
    }
  }
}
