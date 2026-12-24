// The one file that knows the MCP SDK, as `db/index.js` is for SQLite. It is
// loaded on the first connection: an app nobody has connected an agent to never
// pays for it.

const MAX_MESSAGE = 1024 * 1024

// Speaks MCP over a pair of streams, to clients of either kind: those that open
// with `initialize`, and those since 2026-07-28 that do not.
//
// `tools` are `{ name, title, description, inputSchema, annotations, call }`,
// with a plain JSON Schema. `onClose` is told once, whichever end closed it.
function serve({ info, instructions, tools, input, output, onClose = () => {} }) {
  const { McpServer, fromJsonSchema } = require('@modelcontextprotocol/server')
  const { serveStdio, StdioServerTransport } = require('@modelcontextprotocol/server/stdio')

  function connection() {
    const server = new McpServer(info, { instructions, capabilities: { tools: { listChanged: false } } })
    for (const { name, title, description, inputSchema, annotations, call } of tools) {
      server.registerTool(name, { title, description, inputSchema: fromJsonSchema(inputSchema), annotations }, args => call(args))
    }
    return server
  }

  // The SDK keeps the transport's own `onclose` for itself.
  let closed = false
  class Transport extends StdioServerTransport {
    async close() {
      await super.close()
      if (closed) return
      closed = true
      onClose()
    }
  }

  return serveStdio(connection, {
    transport: new Transport(input, output, { maxBufferSize: MAX_MESSAGE }),
    onerror: err => console.error('[mcp]', err.message),
  })
}

module.exports = { serve }
