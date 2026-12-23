const http = require('node:http')
const https = require('node:https')

// Stands a local server in for every provider: `https.get` is pointed at it for
// the length of `fn`, so the real client runs and nothing leaves the machine.
// The handler reads which host was asked for from `req.headers['x-host']`.
async function withProvider(handler, fn) {
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const real = https.get
  https.get = (url, options, onResponse) => {
    const { hostname, pathname, search } = new URL(url)
    return http.get({
      host: '127.0.0.1', port: server.address().port, path: pathname + search,
      headers: { ...options.headers, 'x-host': hostname },
    }, onResponse)
  }
  try {
    return await fn()
  } finally {
    https.get = real
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

module.exports = { withProvider }
