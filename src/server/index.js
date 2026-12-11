// One HTTP server for every non-Electron shell: the web UI, a REST API that mirrors the
// Electron IPC channels (so src/frontend runs unchanged), live events over SSE and MCP.
const path = require('path')
const express = require('express')
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js')
const { createMcpServer } = require('../mcp/server')
const commandante = require('../core/commandante')
const utils = require('../core/utils')
const dependencies = require('../core/dependencies')
const download = require('../core/download')

const PORT = process.env.PORT || 3000
const outputDir = utils.getOutputDir()
utils.createFolderIfNotExists(outputDir)

const app = express()
app.use(express.json())
app.use(express.static(path.join(__dirname, '..', 'frontend')))

// Live events (logs, exit, install progress) go to every open browser tab
const clients = new Set()
const emit = (channel, data) => {
  const payload = `event: ${channel}\ndata: ${JSON.stringify(data ?? null)}\n\n`
  for (const res of clients) res.write(payload)
}

app.get('/api/events', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
  res.flushHeaders()
  clients.add(res)
  req.on('close', () => clients.delete(res))
})

// Same channel names as the ipcMain handlers in src/backend/index.js
const channels = {
  explore: () => ({ outputDir }),
  abort: () => commandante.kill(),
  download: (config) => {
    download.run(config, outputDir, {
      onLog: (log) => emit('logs', log),
      onExit: () => emit('exit')
    })
  },
  'dependencies:installed': () => dependencies.getInstalledFlags(),
  'dependencies:status': () => dependencies.getStatus(),
  'dependencies:check-update': ({ name, installedVersion }) => dependencies.checkForUpdate(name, installedVersion),
  'dependencies:install': ({ name }) => dependencies.install(name, (progress) => emit('dependencies:progress', { name, ...progress }))
}

app.post('/api/:channel', async (req, res) => {
  const handler = channels[req.params.channel]
  if (!handler) return res.status(404).json({ error: 'unknown channel' })
  try {
    res.json((await handler(req.body || {})) ?? null)
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// Stateless MCP: a fresh server per request, nothing to clean up between calls
app.post('/mcp', async (req, res) => {
  const server = createMcpServer()
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
  res.on('close', () => {
    transport.close()
    server.close()
  })
  await server.connect(transport)
  await transport.handleRequest(req, res, req.body)
})

app.listen(PORT, () => console.log(`youtube-downloader on http://localhost:${PORT} (MCP at /mcp)`))
