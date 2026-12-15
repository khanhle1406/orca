const fs = require('node:fs')
const path = require('node:path')
const root = process.cwd()
const load = require('node:module').createRequire(path.join(root, 'package.json'))
const { _electron } = load('@playwright/test')
const esbuild = load('esbuild')
fs.copyFileSync('node_modules/@xterm/xterm/css/xterm.css', path.join(__dirname, 'xterm.css'))
esbuild.buildSync({
  stdin: {
    contents: fs.readFileSync(path.join(__dirname, 'fixture-entry.ts'), 'utf8'),
    loader: 'ts',
    resolveDir: root
  },
  bundle: true,
  platform: 'browser',
  outfile: path.join(__dirname, 'fixture.js')
})
;(async () => {
  const app = await _electron.launch({
    executablePath: load('electron'),
    args: [
      path.join(__dirname, 'hidden.cjs'),
      '--user-data-dir=' + path.join(__dirname, 'profile')
    ],
    timeout: 25000
  })
  try {
    const page = await app.firstWindow()
    page.on('pageerror', (error) => console.error('renderer', error.message))
    await page.waitForFunction(() => typeof window.sample === 'function', null, { timeout: 12000 })
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1100,
      height: 820,
      deviceScaleFactor: 1.25,
      mobile: false
    })
    const result = await page.evaluate(() => window.sample())
    console.log(result)
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(path.join(__dirname, 'proof.png'), Buffer.from(image.data, 'base64'))
    if (
      result.frames !== 72 ||
      result.up !== 36 ||
      result.down !== 36 ||
      result.decodesAtStart !== 3 ||
      result.initial ||
      result.missing ||
      result.decodesDuringScroll ||
      result.lastSync ||
      !result.up ||
      !result.down
    )
      process.exitCode = 1
  } finally {
    await app.close()
  }
})().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
