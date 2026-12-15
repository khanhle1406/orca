const { app, BrowserWindow } = require('electron')
if (process.env.ORCA_BACKGROUND_LAUNCH !== '1') throw Error('Background mode required')
if (process.platform === 'darwin') app.setActivationPolicy('prohibited')
app.commandLine.appendSwitch('force-device-scale-factor', '1.25')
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
    webPreferences: { backgroundThrottling: false, contextIsolation: true, nodeIntegration: false }
  })
  await win.loadFile(require('node:path').join(__dirname, 'fixture.html'))
})
