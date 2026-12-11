// Browser stand-in for the Electron preload's window.api (src/backend/preload.js), so
// client.js runs unchanged in Electron and in a plain browser served by src/server.
if (!window.api) {
  const events = new EventSource('api/events')
  const post = (channel, data) => fetch('api/' + channel, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data || {})
  }).then((response) => response.json())

  window.api = {
    invoke: post,
    send: (channel, data) => { post(channel, data) },
    on: (channel, func) => events.addEventListener(channel, (event) => func(null, JSON.parse(event.data)))
  }
}
