// Usage (from the checkout that provides Electron/Playwright): ORCA_BACKGROUND_LAUNCH=1 node run.cjs <root-under-test> <label> [runs] [steps|realtime] [dom|webgl]
const fs = require('node:fs')
const path = require('node:path')
const root = path.resolve(process.argv[2])
const label = process.argv[3]
const runs = Number(process.argv[4] ?? 1)
const mode = process.argv[5] ?? 'steps'
const renderer = process.argv[6] ?? 'dom'
const load = require('node:module').createRequire(path.join(process.cwd(), 'package.json'))
const { _electron } = load('@playwright/test')
const esbuild = load('esbuild')
const here = __dirname
fs.copyFileSync(path.join(root, 'node_modules/@xterm/xterm/css/xterm.css'), path.join(here, `xterm-${label}.css`))
esbuild.buildSync({
  stdin: { contents: fs.readFileSync(path.join(here, 'bench-entry.ts'), 'utf8'), loader: 'ts', resolveDir: root },
  bundle: true,
  alias: { 'seeded-previews': path.join(here, 'seeded-previews.ts'), '@': path.join(root, 'src/renderer/src') },
  define: { 'import.meta': '{"env":{}}' },
  loader: { '.json': 'empty' },
  platform: 'browser',
  logLevel: 'error',
  outfile: path.join(here, `bench-${label}.js`)
})
fs.writeFileSync(
  path.join(here, `bench-${label}.html`),
  `<!doctype html><html><head><link rel="stylesheet" href="xterm-${label}.css"></head>` +
    `<title>${process.env.BENCH_TITLE ?? label}</title>` +
    `<body style="margin:0;background:#0a0a0a;color:#f0f0f0;font:600 15px Menlo,monospace">` +
    `<div style="padding:8px 10px;display:flex;gap:24px"><span id="badge"></span><span id="input" style="color:#ffd166"></span></div>` +
    `<div id="terminal"></div><script src="bench-${label}.js"></script></body></html>`
)
;(async () => {
  for (let r = 0; r < runs; r++) {
    const app = await _electron.launch({
      executablePath: load('electron'),
      args: [path.join(here, 'main.cjs'), '--user-data-dir=' + path.join(here, `profile-${label}`)],
      env: { ...process.env, BENCH_HTML: `bench-${label}.html` },
      timeout: 30000
    })
    try {
      const page = await app.firstWindow()
      page.on('pageerror', (error) => console.error('renderer error', error.message))
      await page.waitForFunction(() => typeof window.runBench === 'function', null, { timeout: 15000 })
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 820, deviceScaleFactor: Number(process.env.BENCH_DPR ?? 1.25), mobile: false })
      if (process.env.THROTTLE) await cdp.send('Emulation.setCPUThrottlingRate', { rate: Number(process.env.THROTTLE) })
      const result = await page.evaluate(([m, r]) => window.runBench(m, r), [mode, renderer])
      console.log(JSON.stringify({ label, run: r + 1, throttle: Number(process.env.THROTTLE ?? 1), platform: process.platform, arch: process.arch, ...result }))
    } finally {
      await app.close()
    }
  }
})().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
