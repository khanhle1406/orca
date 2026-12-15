const { app, BrowserWindow } = require('electron')
if (process.env.ORCA_BACKGROUND_LAUNCH !== '1') throw Error('Background mode required')
if (process.platform === 'darwin') app.setActivationPolicy('prohibited')
app.commandLine.appendSwitch('force-device-scale-factor', '1.25')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
let win
app.whenReady().then(async () => {
  if (process.platform === 'darwin') await app.dock.hide()
  win = new BrowserWindow({
    show: false,
    focusable: false,
    skipTaskbar: true,
    width: 1100,
    height: 820,
    useContentSize: true,
    webPreferences: {
      offscreen: true,
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  win.webContents.setFrameRate(60)
  await win.loadFile(require('node:path').join(__dirname, 'fixture.html'))
})
