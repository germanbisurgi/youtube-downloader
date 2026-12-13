const utils = require('./utils')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFile } = require('child_process')
const dependencies = require('./dependencies')
const captions = require('./captions')
const { BOT_CHECK_MARKER, RATE_LIMIT_PATTERN, RATE_LIMIT_WAITS_MS } = require('./download')

// Turns every video behind a URL (single video, playlist, or channel /videos tab) into one
// RAG-ready markdown file: frontmatter + title + description + transcript in timed sections.
// The cost funnel is the point: listing is one request, metadata one per video, and the
// caption download only happens when YouTube actually has captions. "No captions" is used
// as a free "nobody speaks" signal (YouTube only generates auto-captions when it detects
// speech), so silent videos get a metadata-only document instead of an expensive transcription.

const YTDLP_TIMEOUT = 120000
const SECTION_SECONDS = 180
const SLEEP_BETWEEN_VIDEOS_MS = 3000
// Videos processed at once; small on purpose, YouTube rate-limits per IP.
const CONCURRENCY = 3
const VIDEO_ID = /^[\w-]{11}$/
// Music-only clips still get auto-captions, made of sound tags ([Music], [Musik], [musique],
// [Applause]) plus a few misheard words. The tags are dropped, and a transcript that is
// still this short afterwards is treated like no captions at all.
const NOISE_TAG = /\[[^\]]*\]/g
const MIN_TRANSCRIPT_WORDS = 30

const stripNoise = (lines) => lines
  .map((line) => ({ ...line, text: line.text.replace(NOISE_TAG, ' ').replace(/\s+/g, ' ').trim() }))
  .filter((line) => line.text)

const countWords = (lines) => lines.reduce((total, line) => total + line.text.split(' ').length, 0)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const runYtdlp = (ytdlpPath, args) => new Promise((resolve, reject) => {
  execFile(ytdlpPath, args, { timeout: YTDLP_TIMEOUT, maxBuffer: 1024 * 1024 * 50 }, (error, stdout, stderr) => {
    if (error) {
      error.stderr = String(stderr || '')
      reject(error)
    } else {
      resolve(stdout)
    }
  })
})

const errorSummary = (error) => {
  const line = (error.stderr || '').split('\n').find((text) => text.startsWith('ERROR:'))
  return (line || error.message).trim()
}

// Prefers a human-made track in the video's own language, then YouTube's original-language
// speech recognition ("<lang>-orig"), never a machine translation of it. Dubbed videos list
// one "-orig" track per audio language, so the track must match the video's language
// ("en-US" matches "en-US-orig" or "en-orig").
const pickCaption = (info) => {
  const manual = info.subtitles || {}
  const auto = info.automatic_captions || {}
  const lang = info.language
  const langs = lang ? [lang, lang.split('-')[0]] : []
  const manualMatch = langs.find((key) => manual[key])
  if (manualMatch) return { lang: manualMatch, kind: 'manual' }
  const origMatch = langs.map((key) => key + '-orig').find((key) => auto[key])
  if (origMatch) return { lang: origMatch, kind: 'auto' }
  const autoMatch = langs.find((key) => auto[key])
  if (autoMatch) return { lang: autoMatch, kind: 'auto' }
  const origs = Object.keys(auto).filter((key) => key.endsWith('-orig'))
  const autoOrig = origs.length === 1 ? origs[0] : origs.find((key) => key === 'en-orig')
  if (autoOrig) return { lang: autoOrig, kind: 'auto' }
  const manualLang = Object.keys(manual).find((key) => key !== 'live_chat')
  if (manualLang) return { lang: manualLang, kind: 'manual' }
  return null
}

const formatTime = (seconds) => {
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const mm = String(Math.floor((total % 3600) / 60)).padStart(2, '0')
  const ss = String(total % 60).padStart(2, '0')
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

// Both RAG chunkers split on markdown headings, so the transcript gets one "##" per chapter
// (when the uploader defined chapters) or per fixed time window — otherwise it would be a
// single wall of text cut only by size, with no breadcrumb telling where a chunk came from.
const buildSections = (lines, chapters) => {
  const sections = []
  for (const line of lines) {
    let heading
    if (chapters && chapters.length) {
      const chapter = chapters.filter((item) => item.start_time <= line.start).pop() || chapters[0]
      heading = `${chapter.title} (${formatTime(chapter.start_time)})`
    } else {
      heading = formatTime(Math.floor(line.start / SECTION_SECONDS) * SECTION_SECONDS)
    }
    const last = sections[sections.length - 1]
    if (last && last.heading === heading) last.texts.push(line.text)
    else sections.push({ heading, texts: [line.text] })
  }
  return sections
}

// rag-service parses frontmatter line by line ("key: value", no quote stripping) while
// za7-raggaman parses real YAML — plain one-line values without YAML-special characters
// are the only form both read the same way.
const frontmatterValue = (value) => String(value == null ? '' : value)
  .replace(/\s+/g, ' ')
  .replace(/: /g, ' - ')
  .replace(/ #/g, ' ')
  .replace(/^[-?:,[\]{}#&*!|>'"%@`\s]+/, '')
  .trim()

// A description line like "# Foo" would otherwise become a heading and split the chunks.
const escapeHeadings = (text) => text.replace(/^(#{1,6})(\s|$)/gm, '\\$1$2')

const formatDate = (value) => (/^\d{8}$/.test(value || '') ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}` : '')

// Deliberately deterministic (no "generated at" stamp): an unchanged video must produce
// byte-identical output, or za7-raggaman's hash check would import it again as a duplicate.
const renderDocument = (info, caption, lines) => {
  const frontmatter = {
    url: `https://www.youtube.com/watch?v=${info.id}`,
    domain: 'www.youtube.com',
    path: '/watch',
    title: info.title,
    video_id: info.id,
    channel: info.channel,
    upload_date: formatDate(info.upload_date),
    duration: info.duration,
    language: caption ? caption.lang.replace(/-orig$/, '') : (info.language || ''),
    transcript: caption ? caption.kind : 'none'
  }

  const parts = ['---']
  for (const [key, value] of Object.entries(frontmatter)) {
    const clean = frontmatterValue(value)
    if (clean) parts.push(`${key}: ${clean}`)
  }
  parts.push('---', '', `# ${frontmatterValue(info.title)}`, '')

  const description = (info.description || '').trim()
  if (description) parts.push('## Description', '', escapeHeadings(description), '')

  for (const section of buildSections(lines, info.chapters)) {
    parts.push(`## ${section.heading}`, '', section.texts.join(' '), '')
  }

  return parts.join('\n')
}

const buildCorpus = async (config, corpusDir, { ytdlpPath, ffmpegPath }, onLog) => {
  fs.mkdirSync(corpusDir, { recursive: true })
  // Adaptive pacing: full speed until YouTube answers 429, then wait, retry that video and
  // keep pausing between videos for the rest of the run (see the worker pool below).
  let pace = false
  const waits = [...RATE_LIMIT_WAITS_MS]
  let cookies = config.cookiesFromBrowser && config.cookiesFromBrowser !== 'none' ? config.cookiesFromBrowser : null

  // Same bot-check fallback as download.run, but switched on for the rest of the run
  // instead of per call, since a channel run would otherwise hit it again on every video.
  const ytdlp = async (args) => {
    const withCookies = () => [...utils.cookieArgs(cookies), ...args]
    try {
      return await runYtdlp(ytdlpPath, withCookies())
    } catch (error) {
      if (cookies || !error.stderr.includes(BOT_CHECK_MARKER)) throw error
      cookies = 'firefox'
      onLog('YouTube requested bot verification - using Firefox cookies for the rest of this run.')
      return runYtdlp(ytdlpPath, withCookies())
    }
  }

  onLog(`Listing videos for ${config.url} ...`)
  const listed = (await ytdlp(['--flat-playlist', '--no-warnings', '--print', 'id', config.url])).split('\n').map((id) => id.trim()).filter(Boolean)
  const ids = [...new Set(listed.filter((id) => VIDEO_ID.test(id)))]
  if (ids.length < listed.length) {
    onLog(`Ignored ${listed.length - ids.length} non-video entries (for a channel, use its /videos URL).`)
  }
  onLog(`Found ${ids.length} videos. Output: ${corpusDir}`)

  const result = { corpusDir, transcripts: [], metadataOnly: [], skipped: [], failed: [] }

  const buildDocument = async (url, outputPath, prefix) => {
    let tmpDir = null
    try {
      const info = JSON.parse(await ytdlp(['--skip-download', '--no-warnings', '--no-playlist', '-j', url]))
      let caption = pickCaption(info)
      let lines = []
      let noiseOnly = false

      if (caption) {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'youtube-downloader-corpus-'))
        const args = ['--skip-download', '--no-warnings', '--no-playlist', '--ffmpeg-location', ffmpegPath,
          caption.kind === 'manual' ? '--write-subs' : '--write-auto-subs',
          '--sub-langs', `^${caption.lang}$`, '--convert-subs', 'srt',
          '--output', `subtitle:${tmpDir}/%(id)s.%(ext)s`]
        if (pace) args.push('--sleep-subtitles', '3')
        await ytdlp([...args, url])
        const srt = fs.readdirSync(tmpDir).find((file) => file.endsWith('.srt'))
        if (!srt) throw new Error(`caption track ${caption.lang} was not downloaded`)
        lines = stripNoise(captions.parseSrt(fs.readFileSync(path.join(tmpDir, srt), 'utf8')))
        if (countWords(lines) < MIN_TRANSCRIPT_WORDS) {
          caption = null
          lines = []
          noiseOnly = true
        }
      }

      fs.writeFileSync(outputPath, renderDocument(info, caption, lines))
      const id = info.id
      if (caption) {
        result.transcripts.push(id)
        onLog(`${prefix} transcript (${caption.kind}, ${caption.lang}): ${info.title}`)
      } else {
        result.metadataOnly.push(id)
        onLog(`${prefix} ${noiseOnly ? 'captions are only music/noise' : 'no captions'}, metadata only: ${info.title}`)
      }
    } finally {
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }

  // Worker pool: CONCURRENCY videos at once. The first 429 drops it to one worker with
  // pacing; workers that hit a 429 during the shared cooldown wait for it and retry.
  let workers = CONCURRENCY
  let next = 0
  let cooldown = null

  const handleRateLimit = (prefix) => {
    if (cooldown) return cooldown
    const wait = waits.shift()
    if (wait === undefined) return null
    pace = true
    workers = 1
    onLog(`${prefix} YouTube is rate-limiting (HTTP 429) - waiting ${wait / 1000}s, then continuing one video at a time, slower...`)
    cooldown = sleep(wait).then(() => { cooldown = null })
    return cooldown
  }

  const processVideo = async (index, id) => {
    const prefix = `[${index + 1}/${ids.length}] ${id}`
    const outputPath = path.join(corpusDir, `${id}.md`)
    if (!config.force && fs.existsSync(outputPath)) {
      result.skipped.push(id)
      return
    }
    if (pace) await sleep(SLEEP_BETWEEN_VIDEOS_MS)

    const url = `https://www.youtube.com/watch?v=${id}`
    while (true) {
      try {
        await buildDocument(url, outputPath, prefix)
        return
      } catch (error) {
        const pending = RATE_LIMIT_PATTERN.test(`${error.stderr || ''} ${error.message}`) && handleRateLimit(prefix)
        if (pending) {
          await pending
          continue
        }
        // No file is written on failure (e.g. a caption 429), so the next run retries this video.
        result.failed.push({ id, error: errorSummary(error) })
        onLog(`${prefix} FAILED: ${errorSummary(error)}`)
        return
      }
    }
  }

  const worker = async (slot) => {
    while (slot < workers && next < ids.length) {
      if (cooldown) await cooldown
      if (slot >= workers) return
      const index = next++
      await processVideo(index, ids[index])
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, (_, slot) => worker(slot)))

  onLog(`Done: ${result.transcripts.length} transcripts, ${result.metadataOnly.length} metadata-only, ${result.skipped.length} skipped (already exist), ${result.failed.length} failed.`)
  return result
}

const run = async (config, outputDir, onLog) => {
  if (!dependencies.isInstalled('yt-dlp') || !dependencies.isInstalled('ffmpeg')) {
    throw new Error('yt-dlp/ffmpeg not installed. Install them from the Dependencies panel first.')
  }
  const binaries = { ytdlpPath: dependencies.getBinaryPath('yt-dlp'), ffmpegPath: dependencies.getBinaryPath('ffmpeg') }
  return buildCorpus(config, path.join(outputDir, 'corpus'), binaries, onLog)
}

module.exports = { run }
