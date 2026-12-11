const fs = require('fs')
const path = require('path')
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js')
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js')
const { z } = require('zod')
const utils = require('../core/utils')
const dependencies = require('../core/dependencies')
const download = require('../core/download')
const corpus = require('../core/corpus')

// Same output folder the Electron app uses (app.getPath('home') === os.homedir()), and the
// same yt-dlp/ffmpeg install (see utils.getUserDataDir) — the GUI and this server share both.
const outputDir = utils.getOutputDir()
utils.createFolderIfNotExists(outputDir)

// yt-dlp's own progress/status lines can run to thousands of lines on a large playlist —
// cap what gets sent back so one tool call can't blow up the calling model's context.
const MAX_LOG_CHARS = 20000

// Pulls the final media file path(s) out of yt-dlp's log instead of re-deriving yt-dlp's own
// output-template logic here — yt-dlp already prints exactly which file it produced, and this
// saves the caller from having to grep the log or list outputDir to find what to pass to a
// downstream tool (e.g. mcp-whisper's transcribe). Checked in most-final-stage-first order:
// audio extraction and merging both post-process an initial `[download] Destination:` file,
// so when either ran, the pre-processed path they consumed is not the one to return.
const extractMediaPaths = (log) => {
  const matchAll = (pattern) => Array.from(log.matchAll(pattern), (match) => match[1].trim())
  const extracted = matchAll(/\[ExtractAudio\] Destination: (.+)$/gm)
  if (extracted.length) return extracted
  const merged = matchAll(/\[Merger\] Merging formats into "(.+)"$/gm)
  if (merged.length) return merged
  return matchAll(/\[download\] Destination: (.+)$/gm)
}

// One factory for both transports: stdio (below, for Claude Code) and HTTP (src/server).
const createMcpServer = () => {
  const server = new McpServer({ name: 'youtube-downloader', version: '1.0.0' })

  server.registerTool(
    'check_setup',
    {
      title: 'Check yt-dlp/ffmpeg status',
      description: 'Reports whether yt-dlp and ffmpeg are installed and where. download_video refuses to run until both are — this tool does not install them (use the app\'s Dependencies panel for that).'
    },
    async () => {
      const flags = dependencies.getInstalledFlags()
      return { content: [{ type: 'text', text: JSON.stringify(flags, null, 2) }] }
    }
  )

  server.registerTool(
    'download_video',
    {
      title: 'Download a YouTube video/playlist',
      description: 'Downloads video or extracts MP3 audio from a YouTube URL via yt-dlp, saving into ~/youtube-downloader. Requires yt-dlp and ffmpeg to already be installed (see check_setup). Blocks until the download finishes and returns JSON with outputDir and the yt-dlp log, plus mediaPaths (the downloaded file(s), ready to pass to another tool), captions (path + the transcript text itself), and/or commentPaths - each only present when that part of the request actually produced something, so e.g. a captions-only call does not come back cluttered with empty mediaPaths/commentPaths arrays. If YouTube demands bot verification, automatically retries once with Firefox cookies before giving up.',
      inputSchema: {
        url: z.string().describe('YouTube video or playlist URL'),
        media: z.enum(['none', 'video', 'audio']).default('none').describe('"video" downloads the video, "audio" extracts MP3, "none" skips the media file (useful with includeCaptions/includeComments only)'),
        includeCaptions: z.boolean().default(false).describe('Also save an English transcript as markdown'),
        includeComments: z.boolean().default(false).describe('Also save top comments as JSON'),
        minLikes: z.number().int().min(0).default(0).describe('Minimum like count for a comment to be kept (only applies when includeComments is true)'),
        minTextLength: z.number().int().min(0).default(0).describe('Minimum character length for a comment to be kept (only applies when includeComments is true)'),
        cookiesFromBrowser: z.enum(['none', 'firefox', 'chrome', 'safari', 'edge', 'brave']).default('none').describe('Reuse cookies from a locally logged-in browser, to work around YouTube\'s "Sign in to confirm you\'re not a bot" check'),
        sleepBetweenRequests: z.boolean().default(true).describe('Pace requests with --sleep-requests/--sleep-subtitles to avoid YouTube 429s; set false for faster downloads at higher rate-limit risk')
      }
    },
    async (config) => {
      const logs = []
      const { captionPaths, commentPaths } = await new Promise((resolve) => {
        download.run(config, outputDir, {
          onLog: (log) => logs.push(log.message),
          onExit: resolve
        })
      })

      const fullLog = logs.join('')
      const mediaPaths = extractMediaPaths(fullLog)

      let log = fullLog
      if (log.length > MAX_LOG_CHARS) {
        log = '...[truncated]...\n' + log.slice(-MAX_LOG_CHARS)
      }

      // Captions are already a small, clean transcript (see captions.js) — inline the text
      // directly so the caller doesn't need a second tool call just to read it back, and
      // doesn't have to guess the path (it's not derivable from yt-dlp's own log lines).
      const captions = captionPaths.map((captionPath) => {
        let text = null
        try {
          text = fs.readFileSync(captionPath, 'utf8')
          if (text.length > MAX_LOG_CHARS) text = text.slice(0, MAX_LOG_CHARS) + '...[truncated]'
        } catch (error) {
          text = null
        }
        return { path: captionPath, text }
      })

      // Only include each of these when it's actually relevant to what was requested - an
      // agent otherwise has to visually filter out empty mediaPaths/commentPaths arrays on
      // every captions-only call just to find the one field (captions) it actually wanted.
      const responseBody = { outputDir, log: log || '(no output)' }
      if (mediaPaths.length) responseBody.mediaPaths = mediaPaths
      if (captions.length) responseBody.captions = captions
      if (commentPaths.length) responseBody.commentPaths = commentPaths

      return { content: [{ type: 'text', text: JSON.stringify(responseBody, null, 2) }] }
    }
  )

  server.registerTool(
    'get_transcript',
    {
      title: 'Build a RAG corpus from YouTube',
      description: 'Writes one RAG-ready markdown file per video (frontmatter, title, description, transcript in timed "##" sections) into ~/youtube-downloader/corpus/<videoId>.md, for a single video, playlist or channel /videos URL. Uses YouTube captions only (no audio transcription); videos without captions get a metadata-only file. Videos that already have a file are skipped unless force is true, so re-runs only process new or previously failed videos. For a single video the response includes the markdown of the file (also when it was skipped), so the transcript can be read directly. Can take many minutes for a channel; for large channels prefer the CLI (yarn corpus <url>). Returns JSON with counts, failed ids and the log.',
      inputSchema: {
        url: z.string().describe('YouTube video, playlist, or channel /videos URL'),
        force: z.boolean().default(false).describe('Rebuild files that already exist'),
        cookiesFromBrowser: z.enum(['none', 'firefox', 'chrome', 'safari', 'edge', 'brave']).default('none').describe('Reuse cookies from a locally logged-in browser'),
        sleepBetweenRequests: z.boolean().default(true).describe('Pause between videos to avoid YouTube 429s')
      }
    },
    async (config) => {
      const logs = []
      let body
      try {
        const result = await corpus.run(config, outputDir, (message) => logs.push(message))
        body = {
          corpusDir: result.corpusDir,
          transcripts: result.transcripts.length,
          metadataOnly: result.metadataOnly.length,
          skipped: result.skipped.length,
          failed: result.failed
        }
        const ids = [...result.transcripts, ...result.metadataOnly, ...result.skipped]
        if (ids.length === 1) {
          const file = path.join(result.corpusDir, `${ids[0]}.md`)
          if (fs.existsSync(file)) body.markdown = fs.readFileSync(file, 'utf8')
        }
      } catch (error) {
        body = { error: error.message }
      }
      let log = logs.join('\n')
      if (log.length > MAX_LOG_CHARS) log = '...[truncated]...\n' + log.slice(-MAX_LOG_CHARS)
      body.log = log
      return { content: [{ type: 'text', text: JSON.stringify(body, null, 2) }] }
    }
  )

  return server
}

module.exports = { createMcpServer }

if (require.main === module) {
  createMcpServer().connect(new StdioServerTransport())
}
