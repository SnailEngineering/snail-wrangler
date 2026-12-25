// The other end of an MCP connection, as plainly as it can be written: a line of
// JSON each way. Not the SDK's own client, which would forgive what it knows of.
const NEWEST = '2026-07-28'
const ENVELOPE = {
  'io.modelcontextprotocol/protocolVersion': NEWEST,
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
}

// `era` is 'handshake' for clients that open with `initialize`, and 'newest' for
// those that say who they are in every request instead.
function connect({ send, receive, era = 'handshake', name = 'test' }) {
  const waiting = new Map()
  const lines = []
  let rest = ''
  let id = 0
  receive.setEncoding('utf8')
  receive.on('data', chunk => {
    const parts = (rest + chunk).split('\n')
    rest = parts.pop()
    for (const line of parts) {
      lines.push(line)
      const message = JSON.parse(line)
      waiting.get(message.id)?.(message)
      waiting.delete(message.id)
    }
  })

  const write = message => send.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  function request(method, params = {}) {
    const answer = new Promise(resolve => waiting.set(++id, resolve))
    write({ id, method, params: era === 'newest' ? { ...params, _meta: ENVELOPE } : params })
    return answer
  }

  async function open() {
    if (era === 'newest') return (await request('server/discover')).result
    const { result } = await request('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '1' },
    })
    write({ method: 'notifications/initialized' })
    return result
  }

  // The whole answer, and what is in it.
  const call = async (name, args = {}) => {
    const message = await request('tools/call', { name, arguments: args })
    return message.result ?? message
  }
  const ask = async (name, args) => {
    const result = await call(name, args)
    if (result.isError || result.error) throw new Error(result.content?.[0].text ?? result.error.message)
    return result.structuredContent
  }
  return { open, request, call, ask, lines, unread: () => rest }
}

module.exports = { connect }
