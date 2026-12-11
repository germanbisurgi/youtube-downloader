#!/usr/bin/env node
// Usage: yarn corpus <url> [--force] [--no-sleep] [--cookies=firefox]
// A CLI next to the GUI/MCP entry points because a whole channel takes many minutes —
// a terminal shows progress live and survives that, where an MCP tool call may time out.
const utils = require('../core/utils')
const corpus = require('../core/corpus')

const args = process.argv.slice(2)
const url = args.find((arg) => !arg.startsWith('--'))
if (!url) {
  console.error('Usage: yarn corpus <video|playlist|channel /videos URL> [--force] [--no-sleep] [--cookies=firefox]')
  process.exit(1)
}

const cookiesArg = args.find((arg) => arg.startsWith('--cookies='))
const config = {
  url,
  force: args.includes('--force'),
  sleepBetweenRequests: !args.includes('--no-sleep'),
  cookiesFromBrowser: cookiesArg ? cookiesArg.split('=')[1] : 'none'
}

corpus.run(config, utils.getOutputDir(), (message) => console.log(message))
  .then((result) => {
    for (const item of result.failed) console.error(`failed ${item.id}: ${item.error}`)
    process.exitCode = result.failed.length ? 1 : 0
  })
  .catch((error) => {
    console.error(error.stderr || error.message)
    process.exit(1)
  })
