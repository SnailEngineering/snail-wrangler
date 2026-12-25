// The one file that knows the MCP SDK, as `db/index.js` is for SQLite. It is
// loaded on the first connection: an app nobody has connected an agent to never
// pays for it.

const { clean } = require('./shape')

const MAX_MESSAGE = 1024 * 1024

// The SDK's own refusals say back what they were sent, a tool's name for one, at
// whatever length and with whatever is in it.
const tidy = value => {
  if (typeof value === 'string') return clean(value)
  if (Array.isArray(value)) return value.map(tidy)
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, v]) => [clean(key), tidy(v)])) : value
}

function tidied(message) {
  if (message.error) return { ...message, error: tidy(message.error) }
  return message.result?.isError ? { ...message, result: { ...message.result, content: tidy(message.result.content) } } : message
}

// How many calls of one connection are worked on at once, and how many more may wait.
// Most of a call is done in one go, and nothing else in the app gets a turn meanwhile.
const CALLS_AT_ONCE = 4
const MAX_WAITING = 100
// How long calls may go on being begun before everything else has a turn.
const TURN_MS = 20

// The calls that are next, whichever connection they came by: with a queue for each,
// eight agents would have as many turns one straight after the other.
const queue = []
let isDue = false

function begin(call) {
  queue.push(call)
  if (!isDue) setImmediate(take)
  isDue = true
}

function take() {
  const started = performance.now()
  // None of them throws: see `next`.
  do {
    const call = queue.shift()
    call()
  } while (queue.length > 0 && performance.now() - started < TURN_MS)
  isDue = queue.length > 0
  if (isDue) setImmediate(take)
}

function createTurns() {
  let running = 0
  const waiting = []
  let closed = false

  function next() {
    if (running >= CALLS_AT_ONCE || waiting.length === 0) return
    running++
    const { run, resolve, reject } = waiting.shift()
    begin(async () => {
      try {
        if (!closed) resolve(await run())
      } catch (err) {
        reject(err)
      } finally {
        running--
        next()
      }
    })
  }

  return {
    take(run) {
      if (waiting.length >= MAX_WAITING) {
        return { content: [{ type: 'text', text: 'There are too many calls waiting already. Wait for their answers before making more.' }], isError: true }
      }
      return new Promise((resolve, reject) => {
        waiting.push({ run, resolve, reject })
        next()
      })
    },
    // Nobody is left to answer, so what has not been begun never is.
    close() {
      closed = true
    },
  }
}

// What the client calls itself, which it may say anything for. Those since 2026-07-28 say
// it with every request, and the others once.
const CLIENT = 'io.modelcontextprotocol/clientInfo'
function nameOf(server, context) {
  const { title, name } = context?.mcpReq?.envelope?.[CLIENT] ?? server.server.getClientVersion() ?? {}
  return [title, name].find(said => typeof said === 'string' && said.trim())?.slice(0, 200) ?? null
}

// Speaks MCP over a pair of streams, to clients of either kind: those that open
// with `initialize`, and those since 2026-07-28 that do not.
//
// `tools` are `{ name, title, description, inputSchema, annotations, call }`,
// with a plain JSON Schema. `call` gets the arguments and `{ agent }`, what the client calls
// itself. `onClose` is told once, whichever end closed it.
function serve({ info, instructions, tools, input, output, onClose = () => {} }) {
  const { McpServer, fromJsonSchema } = require('@modelcontextprotocol/server')
  const { serveStdio, StdioServerTransport } = require('@modelcontextprotocol/server/stdio')

  const turns = createTurns()
  // Each answer that is not read yet listens for when it is, and there can be this many.
  // More than that would be a leak.
  output.setMaxListeners(CALLS_AT_ONCE + MAX_WAITING + 10)

  function connection() {
    const server = new McpServer(info, { instructions, capabilities: { tools: { listChanged: false } } })
    for (const { name, title, description, inputSchema, annotations, call } of tools) {
      server.registerTool(name, { title, description, inputSchema: fromJsonSchema(inputSchema), annotations }, (args, context) =>
        turns.take(() => call(args, { agent: nameOf(server, context) })))
    }
    return server
  }

  // The SDK keeps the transport's own `onclose` for itself.
  let closed = false
  class Transport extends StdioServerTransport {
    send(message) {
      return super.send(tidied(message))
    }

    async close() {
      turns.close()
      await super.close()
      if (closed) return
      closed = true
      onClose()
    }
  }

  return serveStdio(connection, {
    transport: new Transport(input, output, { maxBufferSize: MAX_MESSAGE }),
    onerror: err => console.error('[mcp]', clean(err.message)),
  })
}

module.exports = { serve }
