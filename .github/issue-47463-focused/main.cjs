const { app, BrowserWindow } = require('electron')
const path = require('node:path')
if (process.env.ORCA_BACKGROUND_LAUNCH !== '1') throw Error('Background mode required')
if (process.platform === 'darwin') app.setActivationPolicy('prohibited')
app.commandLine.appendSwitch('force-device-scale-factor', '1.25')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.whenReady().then(async () => {
  if (process.platform === 'darwin') app.dock?.hide()
  const win = new BrowserWindow({
    show: false,
    focusable: false,
    skipTaskbar: true,
    width: 1100,
    height: 820,
    useContentSize: true,
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false }
  })
  win.webContents.setFrameRate(60)
  const dir = process.env.BENCH_CAPTURE_DIR
  if (dir) {
    const fs = require('node:fs')
    fs.mkdirSync(dir, { recursive: true })
    let capturing = false
    const frames = []
    win.webContents.on('console-message', (event) => {
      const message = event.message ?? ''
      if (message === 'CAPTURE_START') capturing = true
      if (message === 'CAPTURE_STOP') {
        capturing = false
        fs.writeFileSync(path.join(dir, 'frames.json'), JSON.stringify(frames))
      }
    })
    win.webContents.on('paint', (_event, _dirty, image) => {
      if (!capturing) return
      const name = `f${String(frames.length).padStart(5, '0')}.jpg`
      frames.push({ name, t: performance.now() })
      fs.writeFileSync(path.join(dir, name), image.toJPEG(85))
    })
  }
  await win.loadFile(path.join(__dirname, process.env.BENCH_HTML))
})
