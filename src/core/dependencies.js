const fs = require('fs')
const path = require('path')
const https = require('https')
const { execFile } = require('child_process')
const utils = require('./utils')

const GITHUB_API_HEADERS = { 'User-Agent': 'youtube-downloader' }

// yt-dlp's macOS/Windows standalone builds unpack a bundled Python runtime on every
// launch, which can take several seconds even just for `--version` — a short timeout
// here would misreport a perfectly installed binary as unversioned/broken.
const VERSION_CHECK_TIMEOUT = 20000

// No dependency on the `electron` module here (see utils.getUserDataDir) — this file
// needs to work identically from the Electron main process and from the plain-Node MCP
// server, resolving to the same directory so both share one yt-dlp/ffmpeg install.
const getBinDir = () => path.join(utils.getUserDataDir('youtube-downloader'), 'bin')

// On macOS/Windows yt-dlp is the unpacked ("onedir") build: an executable plus its _internal/
// folder, kept together in bin/yt-dlp-dist/. The single-file build unpacks itself on every
// start (~8.5 s on macOS even for --version); the unpacked one starts in ~0.3 s. Linux keeps
// the single file: GNU tar can't extract zips, and the slow start was a macOS problem.
const YTDLP_DIST_DIR = 'yt-dlp-dist'
const ytdlpIsDist = () => !utils.isLinux()

const getBinaryPath = (name) => {
  const ext = utils.isWin() ? '.exe' : ''
  if (name === 'yt-dlp' && ytdlpIsDist()) return path.join(getBinDir(), YTDLP_DIST_DIR, name + ext)
  return path.join(getBinDir(), name + ext)
}

const isInstalled = (name) => fs.existsSync(getBinaryPath(name))

// Fast, version-free check (just a file-existence test) — used to unlock the Download
// button immediately, without waiting on the slow version lookup below.
const getInstalledFlags = () => {
  const flags = {}
  for (const name of ['yt-dlp', 'ffmpeg']) {
    flags[name] = { installed: isInstalled(name), path: getBinaryPath(name) }
  }
  return flags
}

const getInstalledVersion = (name) => {
  return new Promise((resolve) => {
    const flag = name === 'ffmpeg' ? '-version' : '--version'
    execFile(getBinaryPath(name), [flag], { timeout: VERSION_CHECK_TIMEOUT }, (error, stdout) => {
      if (error) {
        resolve(null)
        return
      }
      resolve(name === 'ffmpeg' ? stdout.split('\n')[0].split(' ')[2] : stdout.trim())
    })
  })
}

// yt-dlp versions are their release date (2026.11.20). ffmpeg builds only carry the
// upstream version (9.1-tessus), so its date comes from the matching FFmpeg git tag.
const getReleaseDate = async (name, version) => {
  if (!version) return null
  if (name === 'yt-dlp') {
    const match = version.match(/^(\d{4})\.(\d{2})\.(\d{2})/)
    return match ? `${match[1]}-${match[2]}-${match[3]}` : null
  }
  const upstream = (version.match(/^\d+(\.\d+)+/) || [])[0]
  if (!upstream) return null
  try {
    const commit = await fetchJson(`https://api.github.com/repos/FFmpeg/FFmpeg/commits/n${upstream}`)
    return commit.commit.committer.date.slice(0, 10)
  } catch (error) {
    return null
  }
}

const getStatus = async () => {
  const status = {}
  for (const name of ['yt-dlp', 'ffmpeg']) {
    const installed = isInstalled(name)
    const version = installed ? await getInstalledVersion(name) : null
    status[name] = {
      installed,
      version,
      releaseDate: await getReleaseDate(name, version),
      path: getBinaryPath(name)
    }
  }
  return status
}

// Nightly channel: yt-dlp's README recommends it for regular users, because YouTube
// changes break stable releases faster than they ship.
const YTDLP_NIGHTLY_REPO = 'yt-dlp/yt-dlp-nightly-builds'
const YTDLP_UPDATE_TIMEOUT = 120000

const getYtdlpDownloadUrl = () => {
  const base = `https://github.com/${YTDLP_NIGHTLY_REPO}/releases/latest/download/`
  if (utils.isMac()) return base + 'yt-dlp_macos.zip'
  if (utils.isWin()) return base + (process.arch === 'arm64' ? 'yt-dlp_win_arm64.zip' : process.arch === 'ia32' ? 'yt-dlp_win_x86.zip' : 'yt-dlp_win.zip')
  return base + 'yt-dlp'
}

// yt-dlp's own updater verifies the release checksums; a fresh download is the fallback.
const selfUpdateYtdlp = () => {
  return new Promise((resolve, reject) => {
    execFile(getBinaryPath('yt-dlp'), ['--update-to', 'nightly'], { timeout: YTDLP_UPDATE_TIMEOUT }, (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

// evermeet.cx removed its /getrelease redirect endpoint (HTTP 410), so the direct zip
// URL is read from its still-working /info endpoint instead.
const getFfmpegDownloadUrl = async () => {
  if (utils.isWin()) return 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip'
  if (utils.isMac()) return (await fetchJson('https://evermeet.cx/ffmpeg/info/ffmpeg/release')).download.zip.url
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  return `https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-${arch}-static.tar.xz`
}

const getDownloadUrl = async (name) => (name === 'ffmpeg' ? getFfmpegDownloadUrl() : getYtdlpDownloadUrl())

// yt-dlp: a zip (unpacked build) on macOS/Windows, a plain executable on Linux. ffmpeg's
// archive format is fixed per platform (not always inferrable from the URL, e.g. evermeet.cx's old redirect URL had no
// file extension at all).
const getArchiveKind = (name) => {
  if (name === 'yt-dlp') return ytdlpIsDist() ? 'zip' : null
  return utils.isLinux() ? 'tar.xz' : 'zip'
}

// The zip holds one executable (yt-dlp_macos, yt-dlp_linux, ...) next to _internal/. The
// whole folder becomes bin/yt-dlp-dist/ with the executable renamed to yt-dlp(.exe), so
// getBinaryPath stays platform-independent; the old single-file bin/yt-dlp is removed.
const installYtdlpDist = (extractDir) => {
  const executable = fs.readdirSync(extractDir, { withFileTypes: true })
    .find((entry) => entry.isFile() && entry.name.startsWith('yt-dlp'))
  if (!executable) throw new Error('Could not locate the yt-dlp executable inside the downloaded archive')

  const destPath = getBinaryPath('yt-dlp')
  const distDir = path.dirname(destPath)
  fs.rmSync(distDir, { recursive: true, force: true })
  fs.renameSync(extractDir, distDir)
  fs.renameSync(path.join(distDir, executable.name), destPath)
  if (!utils.isWin()) fs.chmodSync(destPath, 0o755)
  fs.rmSync(path.join(getBinDir(), 'yt-dlp' + (utils.isWin() ? '.exe' : '')), { force: true })
}

const downloadFile = (url, destPath, onProgress, redirects = 0) => {
  return new Promise((resolve, reject) => {
    if (redirects > 5) {
      reject(new Error('Too many redirects while downloading ' + url))
      return
    }

    https.get(url, { headers: GITHUB_API_HEADERS }, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume()
        downloadFile(response.headers.location, destPath, onProgress, redirects + 1).then(resolve, reject)
        return
      }

      if (response.statusCode !== 200) {
        reject(new Error(`Download failed with status ${response.statusCode} for ${url}`))
        return
      }

      const total = parseInt(response.headers['content-length'], 10) || null
      let received = 0
      const file = fs.createWriteStream(destPath)

      response.on('data', (chunk) => {
        received += chunk.length
        onProgress(total ? Math.round((received / total) * 100) : null)
      })

      response.pipe(file)
      file.on('finish', () => file.close(() => resolve()))
      file.on('error', reject)
      response.on('error', reject)
    }).on('error', reject)
  })
}

const findFileRecursive = (dir, fileName) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const found = findFileRecursive(entryPath, fileName)
      if (found) return found
    } else if (entry.name === fileName) {
      return entryPath
    }
  }
  return null
}

// Extraction is delegated to the system `tar` for both zip and tar.xz archives (modern
// tar/bsdtar on macOS, Linux, and Windows 10+ auto-detects the format from content) rather
// than an npm zip library — `extract-zip` was tried first and found to hang indefinitely
// on real-world archives (files were fully written to disk, but its promise never settled).
const extractArchive = (archivePath, destDir) => {
  return new Promise((resolve, reject) => {
    execFile('tar', ['-xf', archivePath, '-C', destDir], (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

const install = async (name, onProgress = () => {}) => {
  if (name === 'yt-dlp' && isInstalled(name)) {
    onProgress({ phase: 'updating', percent: null })
    try {
      await selfUpdateYtdlp()
      return { version: await getInstalledVersion(name) }
    } catch (error) {
      // fall through to a fresh download
    }
  }

  const binDir = getBinDir()
  const tmpDir = path.join(binDir, '.tmp')
  fs.mkdirSync(binDir, { recursive: true })
  fs.rmSync(tmpDir, { recursive: true, force: true })
  fs.mkdirSync(tmpDir, { recursive: true })

  try {
    const url = await getDownloadUrl(name)
    const kind = getArchiveKind(name)

    if (!kind) {
      const destPath = getBinaryPath(name)
      const tmpPath = path.join(tmpDir, path.basename(destPath))
      await downloadFile(url, tmpPath, (percent) => onProgress({ phase: 'downloading', percent }))
      fs.renameSync(tmpPath, destPath)
      if (!utils.isWin()) fs.chmodSync(destPath, 0o755)
      onProgress({ phase: 'installing', percent: 100 })
      return { version: await getInstalledVersion(name) }
    }

    const archivePath = path.join(tmpDir, 'archive.' + (kind === 'zip' ? 'zip' : 'tar.xz'))
    await downloadFile(url, archivePath, (percent) => onProgress({ phase: 'downloading', percent }))

    onProgress({ phase: 'extracting', percent: null })
    const extractDir = path.join(tmpDir, 'extracted')
    fs.mkdirSync(extractDir, { recursive: true })
    await extractArchive(archivePath, extractDir)

    if (name === 'yt-dlp') {
      installYtdlpDist(extractDir)
      onProgress({ phase: 'installing', percent: 100 })
      return { version: await getInstalledVersion(name) }
    }

    const binaryName = path.basename(getBinaryPath(name))
    const extractedBinary = findFileRecursive(extractDir, binaryName)
    if (!extractedBinary) {
      throw new Error(`Could not locate ${binaryName} inside the downloaded archive`)
    }

    const destPath = getBinaryPath(name)
    fs.copyFileSync(extractedBinary, destPath)
    if (!utils.isWin()) fs.chmodSync(destPath, 0o755)

    onProgress({ phase: 'installing', percent: 100 })
    return { version: await getInstalledVersion(name) }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

const fetchJson = (url) => {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: GITHUB_API_HEADERS }, (response) => {
      if (response.statusCode !== 200) {
        reject(new Error(`Request failed with status ${response.statusCode} for ${url}`))
        return
      }
      let body = ''
      response.on('data', (chunk) => { body += chunk })
      response.on('end', () => {
        try {
          resolve(JSON.parse(body))
        } catch (error) {
          reject(error)
        }
      })
      response.on('error', reject)
    }).on('error', reject)
  })
}

const fetchText = (url) => {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: GITHUB_API_HEADERS }, (response) => {
      if (response.statusCode !== 200) {
        reject(new Error(`Request failed with status ${response.statusCode} for ${url}`))
        return
      }
      let body = ''
      response.on('data', (chunk) => { body += chunk })
      response.on('end', () => resolve(body))
      response.on('error', reject)
    }).on('error', reject)
  })
}

// installedVersion is passed in (rather than re-derived here) because getInstalledVersion
// is what makes these checks slow — the caller already paid that cost once for getStatus().
const checkYtdlpUpdate = async (installedVersion) => {
  const release = await fetchJson(`https://api.github.com/repos/${YTDLP_NIGHTLY_REPO}/releases/latest`)
  const latestVersion = release.tag_name
  const updateAvailable = !!latestVersion && !!installedVersion && latestVersion !== installedVersion
  return { updateAvailable, latestVersion }
}

// ffmpeg's own `-version` output embeds extra build metadata (e.g. "6.1-full_build-www.gyan.dev")
// that never matches a plain upstream version string exactly, so this uses a substring check and
// only ever reports "no update" (never a false positive) when either side can't be determined.
const checkFfmpegUpdate = async (installedVersion) => {
  try {
    let latestVersion = null

    if (utils.isMac()) {
      const info = await fetchJson('https://evermeet.cx/ffmpeg/info/ffmpeg/release')
      latestVersion = info.version
    } else if (utils.isWin()) {
      latestVersion = (await fetchText('https://www.gyan.dev/ffmpeg/builds/release-version')).trim()
    } else {
      return { updateAvailable: false, latestVersion: null }
    }

    const updateAvailable = !!latestVersion && !!installedVersion && !installedVersion.includes(latestVersion)
    return { updateAvailable, latestVersion }
  } catch (error) {
    return { updateAvailable: false, latestVersion: null }
  }
}

const checkForUpdate = (name, installedVersion) => (name === 'ffmpeg' ? checkFfmpegUpdate(installedVersion) : checkYtdlpUpdate(installedVersion))

module.exports = {
  getBinDir,
  getBinaryPath,
  isInstalled,
  getInstalledFlags,
  getInstalledVersion,
  getStatus,
  getDownloadUrl,
  install,
  checkForUpdate
}
