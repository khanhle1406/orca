// Codex-like inline image scrolling: each 60 Hz frame is a DEC 2026 block that deletes and re-places cropped Kitty images.
const zlib = require('node:zlib')
const out = process.stdout
const rows = out.rows
const cols = out.columns
const frames = Number(process.env.KITTY_FRAMES ?? 240)
const tile = 10
const columns = Math.max(20, Math.min(58, cols - 10))
const W = 1080
const H = 450
const makePng = (i) => {
  let seed = 1234 + i
  const rand = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32
  const base = [[245, 150, 80], [80, 210, 170], [120, 150, 250]][i]
  const raw = Buffer.alloc((W * 3 + 1) * H)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = y * (W * 3 + 1) + 1 + x * 3
      const edge = x < 3 || y < 3 || x >= W - 3 || y >= H - 3
      const shade = (Math.floor(y / 45) % 2 ? 0.55 : 0.85) * (0.5 + (0.5 * x) / W)
      for (let k = 0; k < 3; k++) raw[p + k] = edge ? 255 : Math.max(0, Math.min(255, Math.round(base[k] * shade + (rand() - 0.5) * 40)))
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(zlib.crc32(body) >>> 0)
    return Buffer.concat([len, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(W, 0)
  ihdr.writeUInt32BE(H, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]).toString('base64')
}
const pngs = [0, 1, 2].map(makePng)
const tops = [rows + 2, rows + 16, rows + 30]
const lines = new Map()
for (let n = 0; n < rows + 60; n++) lines.set(n, `  Seeded output line ${n}`)
tops.forEach((top, i) => {
  lines.set(top - 1, `  0${i + 1}    preview-0${i + 1}.png    1080 x 450`)
  for (let r = top; r < top + tile; r++) lines.set(r, '')
})
const stepCount = tops[2] + tile - rows + 2
const kitty = (params) => `\x1b_G${params}\x1b\\`
const at = (row, col = 1) => `\x1b[${row + 1};${col}H`
const loaded = new Set()
let active = new Set()
const place = (v) => {
  const id = v.i + 1
  const options = `i=${id},q=2,C=1,c=${columns},r=${v.count},x=0,y=${45 * v.skip},w=${W},h=${45 * v.count}`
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
const visibleAt = (offset) =>
  tops.flatMap((top, i) => {
    const row = Math.max(0, top - offset)
    const skip = Math.max(0, offset - top)
    const count = Math.min(tile - skip, rows - row)
    return count > 0 ? [{ i, row, skip, count }] : []
  })
const frame = (offset, label, extra = '') => {
  const visible = visibleAt(offset)
  let s = '\x1b[?2026h\x1b[?25l'
  for (const id of active) s += kitty(`a=d,d=i,i=${id},q=2`)
  active = new Set(visible.map((v) => v.i + 1))
  for (let row = 0; row < rows; row++) s += `${at(row)}\x1b[2K${lines.get(offset + row) ?? ''}`
  for (const v of visible) s += place(v)
  return `${s}${extra}${at(rows - 1, cols - 5)}${label}\x1b[?2026l`
}
out.write('\x1b[?1049h\x1b[?25l')
const start = Date.now()
let n = 0
const finish = () => {
  const holdOffset = tops[0] - 4
  out.write(frame(holdOffset, '#END', `${at(0)}\x1b[2K  KITTY-REPLAY-HOLD frames=${frames} writeMs=${Date.now() - start} sentAt=${Date.now()}`))
  process.stdin.setRawMode?.(true)
  process.stdin.resume()
  process.stdin.on('data', (data) => {
    if (!String(data).includes('q')) return
    out.write(`${kitty('a=d,d=A,q=2')}\x1b[?1049l\x1b[?25h`)
    out.write('KITTY-REPLAY-DONE\r\n')
    process.exit(0)
  })
}
const tick = () => {
  n++
  const offset = stepCount - Math.abs((n % (2 * stepCount)) - stepCount)
  out.write(frame(offset, `#${String(n).padStart(3, '0')}`))
  if (n >= frames) return finish()
  setTimeout(tick, Math.max(0, start + (n * 1000) / 60 - Date.now()))
}
tick()
