const fs = require('fs')
const os = require('os')
const path = require('path')
const { platform } = require('os')

const Utils = function () {}

Utils.prototype.createFolderIfNotExists = function (path) {
  if (!fs.existsSync(path)) {
    fs.mkdirSync(path)
  }
}

Utils.prototype.isLinux = function () {
  return ['aix', 'freebsd', 'linux', 'openbsd', 'android'].includes(platform())
}

Utils.prototype.isMac = function () {
  return ['darwin', 'sunos'].includes(platform())
}

Utils.prototype.isWin = function () {
  return ['win32'].includes(platform())
}

// Reimplements Electron's own `app.getPath('userData')` resolution without depending on
// the `electron` module, so plain-Node processes (e.g. the MCP server) and the Electron
// app agree on the same directory — one shared yt-dlp/ffmpeg install either way.
// DATA_DIR wins, so a container can point it at a mounted volume.
Utils.prototype.getUserDataDir = function (appName) {
  if (process.env.DATA_DIR) return process.env.DATA_DIR
  if (this.isWin()) {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), appName)
  }
  if (this.isMac()) {
    return path.join(os.homedir(), 'Library', 'Application Support', appName)
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), appName)
}

// ~/youtube-downloader — shared by the Electron app, the MCP server and the corpus CLI.
// OUTPUT_DIR wins, so a container can point it at a mounted volume.
Utils.prototype.getOutputDir = function () {
  return process.env.OUTPUT_DIR || path.join(os.homedir(), 'youtube-downloader')
}

// COOKIES_FILE: a cookies.txt of a logged-in YouTube session, for a container without a
// browser to read cookies from. yt-dlp writes refreshed cookies back to the file it gets,
// so it gets a copy and the mounted file can stay read-only.
Utils.prototype.cookieArgs = function (browser) {
  const file = process.env.COOKIES_FILE
  if (file && fs.existsSync(file)) {
    const copy = path.join(os.tmpdir(), 'youtube-downloader-cookies.txt')
    fs.copyFileSync(file, copy)
    return ['--cookies', copy]
  }
  if (browser && browser !== 'none') return ['--cookies-from-browser', browser]
  return []
}

module.exports = new Utils()
