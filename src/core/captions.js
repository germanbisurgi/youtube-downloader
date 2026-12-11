const fs = require('fs')
const path = require('path')

// A cue's index/timestamp lines are matched by content rather than assumed to always be
// the block's first two lines — some converted .srt files insert stray blank lines that
// shift that position, which used to let a timestamp line slip through as caption text.
const isCueIndexLine = (line) => /^\d+$/.test(line)
const isTimestampLine = (line) => /^\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[,.]\d{3}/.test(line)

const parseTimestamp = (value) => {
  const [hours, minutes, seconds] = value.replace(',', '.').split(':')
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)
}

// YouTube's auto-generated captions "roll up": each cue repeats the previous cue's text
// plus one new line, so naively reading the .srt is full of duplicated lines. Dropping any
// line identical to the last kept one reconstructs the original flowing transcript.
// Each kept line carries its cue's start time (seconds), so callers can group it by time.
const parseSrt = (content) => {
  const lines = []
  let lastText = null
  let start = 0
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (isTimestampLine(line)) {
      start = parseTimestamp(line.split('-->')[0].trim())
      continue
    }
    if (!line || isCueIndexLine(line) || line === lastText) continue
    lines.push({ start, text: line })
    lastText = line
  }
  return lines
}

const writeCleanCaptions = (srtPath, outputPath) => {
  const lines = parseSrt(fs.readFileSync(srtPath, 'utf8'))
  fs.writeFileSync(outputPath, lines.map((line) => line.text).join(' ') + '\n')
}

// yt-dlp can surface more than one English track per video (e.g. a translated "en"
// alongside the original-language "en-orig" auto-caption) — this picks one per video id
// so a video doesn't end up with two near-identical caption files.
// Returns the output path(s) written, so callers (e.g. the MCP download_video tool) can
// hand the caller a real path instead of it having to guess one from the id/title.
const writeCleanCaptionsFromDir = (subsDir, outputDir) => {
  const files = fs.readdirSync(subsDir).filter((file) => file.endsWith('.srt'))
  const byId = {}
  for (const file of files) {
    const id = file.split('.')[0]
    byId[id] = byId[id] || []
    byId[id].push(file)
  }

  const written = []
  for (const [id, candidates] of Object.entries(byId)) {
    const chosen = candidates.find((file) => file === id + '.en.srt') || candidates[0]
    const outputPath = path.join(outputDir, id + '.captions.md')
    writeCleanCaptions(path.join(subsDir, chosen), outputPath)
    written.push(outputPath)
  }
  return written
}

module.exports = { parseSrt, writeCleanCaptionsFromDir }
