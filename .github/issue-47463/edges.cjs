const fs = require('node:fs')
const path = require('node:path')
const root = process.cwd()
const load = require('node:module').createRequire(path.join(root, 'package.json'))
const { _electron } = load('@playwright/test')
const esbuild = load('esbuild')
const [baseArg, outArg, captureArg] = process.argv.slice(2)
const baseline = path.resolve(baseArg)
const out = path.resolve(outArg)
const grab = captureArg === 'capture'
const viewport = { width: 608, height: 480, deviceScaleFactor: 1.25, mobile: false }
const round = (value) => Math.round(value * 10) / 10
function summarize(records) {
  const duration = (set, key = 'time') => {
    const sorted = set.map((r) => r[key]).sort((a, b) => a - b)
    const p = (q) => round(sorted[Math.ceil(q * sorted.length) - 1])
    return { n: sorted.length, p50: p(0.5), p95: p(0.95), max: p(1) }
  }
  const sum = (key) => records.reduce((total, r) => total + r[key], 0)
  const count = (key) => records.filter((r) => r[key]).length
  const cold = records.filter((r) => r.cold)
  const warm = records.filter((r) => r.entry && !r.cold)
  const warmPasses = records.filter((r) => r.n > 60)
  const firstVisibleMs = cold.map((entry) => {
    const visible = records.find((r) => r.n >= entry.n && r.n < entry.n + 10 && !r.gaps && !r.wrong)
    return visible ? round(visible.start + visible.time - entry.start) : null
  })
  const last = records.at(-1)
  return {
    steps: records.length,
    up: last.up,
    down: last.down,
    entries: sum('entry'),
    exits: sum('exit'),
    clipped: count('clipped'),
    gapFrames: count('gaps'),
    staleFrames: count('stale'),
    wrongFrames: count('wrong'),
    openSync: count('sync'),
    decodes: last.total,
    decodesAfterFirstPass: records.filter((r) => r.n > 60).reduce((a, r) => a + r.decodes, 0),
    firstWriteToFrameMs: cold.map((r) => round(r.time)),
    firstVisibleMs,
    repeatEntryMs: duration(warm),
    gapSteps: records.filter((r) => r.gaps).map((r) => r.n),
    warmGapFrames: warmPasses.filter((r) => r.gaps).length,
    writeToFrameMs: duration(records),
    parseMs: duration(records, 'parsed')
  }
}
async function exercise(label, dir) {
  const dest = path.join(out, label)
  const scratch = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'orca-edges-'))
  fs.mkdirSync(dest, { recursive: true })
  fs.copyFileSync(
    path.join(dir, 'node_modules/@xterm/xterm/css/xterm.css'),
    path.join(scratch, 'xterm.css')
  )
  fs.writeFileSync(
    path.join(scratch, 'hidden.cjs'),
    fs
      .readFileSync(path.join(__dirname, 'hidden.cjs'), 'utf8')
      .replace('width: 1100', 'width: 608')
      .replace('height: 820', 'height: 480')
  )
  fs.writeFileSync(
    path.join(scratch, 'fixture.html'),
    fs
      .readFileSync(path.join(__dirname, 'fixture.html'), 'utf8')
      .replace(
        '</head>',
        '<style>body{margin:0;background:#0a0a0a;height:100vh;display:grid;place-items:center}#terminal{width:fit-content}</style></head>'
      )
  )
  esbuild.buildSync({
    absWorkingDir: dir,
    stdin: {
      contents: fs.readFileSync(path.join(__dirname, 'edges.ts'), 'utf8'),
      loader: 'ts',
      resolveDir: dir
    },
    bundle: true,
    nodePaths: [path.join(root, 'node_modules')],
    alias: {
      '@/lib/workspace/creation/new-workspace': path.join(__dirname, 'platform.ts'),
      '@/store/index': path.join(__dirname, 'platform.ts')
    },
    define: { 'import.meta': '{"env":{}}' },
    loader: { '.json': 'empty' },
    platform: 'browser',
    outfile: path.join(scratch, 'fixture.js')
  })
  const app = await _electron.launch({
    executablePath: load('electron'),
    args: [path.join(scratch, 'hidden.cjs'), '--user-data-dir=' + path.join(scratch, 'profile')],
    timeout: 25000
  })
  try {
    const page = await app.firstWindow()
    const errors = []
    page.on('pageerror', (error) => {
      errors.push(error.message)
      console.error('renderer', error.message)
    })
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Emulation.setDeviceMetricsOverride', viewport)
    await page.waitForFunction(() => typeof window.prepare === 'function', null, { timeout: 12000 })
    const config = await page.evaluate(() => window.prepare())
    console.log(label, config)
    const save = async (n) => {
      let timer
      const image = await Promise.race([
        cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 95, fromSurface: true }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error('CDP screenshot timed out at step ' + n)), 6500)
        })
      ]).finally(() => clearTimeout(timer))
      fs.writeFileSync(
        path.join(dest, String(n).padStart(3, '0') + '.jpg'),
        Buffer.from(image.data, 'base64')
      )
    }
    const records = []
    if (grab) {
      await save(0)
      for (let n = 1; n <= config.cycle; n++) {
        const item = await page.evaluate((step) => window.step(step), n)
        records.push(item)
        await save(n)
      }
    } else {
      records.push(
        ...(await page.evaluate(async (size) => {
          const items = []
          for (let n = 1; n <= size; n++) items.push(await window.step(n))
          return items
        }, config.cycle * 2))
      )
    }
    const result = summarize(records)
    console.log(label, JSON.stringify(result))
    fs.writeFileSync(
      path.join(dest, grab ? 'capture.json' : 'metrics.json'),
      JSON.stringify({ config, result, records }, null, 2)
    )
    if (errors.length) throw Error(errors.join('\n'))
    if (
      config.dpr !== 1.25 ||
      result.steps !== (grab ? 120 : 240) ||
      result.up !== result.steps / 2 ||
      result.down !== result.up ||
      result.entries !== (grab ? 6 : 12) ||
      result.exits !== result.entries ||
      result.firstVisibleMs.length !== 3 ||
      result.openSync
    )
      throw Error('Invalid replay')
    if (
      label === 'after' &&
      (result.firstVisibleMs.includes(null) ||
        result.warmGapFrames ||
        result.staleFrames ||
        result.wrongFrames ||
        result.decodesAfterFirstPass)
    )
      throw Error('Missing preview, stale pixels or repeated decoding after first pass')
    if (result.gapFrames)
      console.warn(label, 'Incomplete image samples on first pass', result.gapSteps)
  } finally {
    await app.close()
  }
}
async function main() {
  if (process.env.ORCA_BACKGROUND_LAUNCH !== '1') throw Error('Background mode required')
  await exercise('before', baseline)
  await exercise('after', root)
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
