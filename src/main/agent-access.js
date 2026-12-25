const settingsRepo = require('./db/repo/settings')
const { operationsForAgents } = require('./operations/agent')
const { setupFor } = require('./agent-setup')

// Whether agents may connect, and what lets them in while they may.
//
// Not among the global settings, which are only written down: this one has to start
// and stop something as well.
const SETTING = 'agent_access'

// `dir` is the app's own folder, and null where there is none to let anybody in by.
function createAgentAccess({ db, operations, events, host, dir = null, packaged = false }) {
  // What is letting agents in, from when it is asked to until it is shut.
  let current = null
  // Why it could not start, in words for the owner.
  let failure = null

  const isOn = () => settingsRepo.get(db, SETTING, false) === true
  const setup = () => (dir ? setupFor({ dir, packaged }) : null)

  const status = () => ({
    on: isOn(),
    running: !!current?.running,
    connected: current?.listener.connected() ?? 0,
    error: failure,
    setup: setup(),
  })

  function open() {
    if (!dir) throw new Error('This copy of the app has no folder of its own.')
    // Not loaded by an app that lets nobody in. The SDK is not before somebody connects.
    const { createAgentServer } = require('../agent/server')
    const { createListener } = require('../agent/listener')
    const seen = operationsForAgents({ db, operations, events })
    const server = createAgentServer({ operations: seen.operations, events: seen.events })
    const listener = createListener({ dir, onConnection: server.connect })
    return {
      listener,
      running: false,
      close() {
        // First, so that nothing that is under way begins anything more.
        seen.close()
        listener.stop()
        server.close()
      },
    }
  }

  // Never rejects: an app that cannot let agents in is otherwise as good as ever.
  async function start() {
    if (current) return current.started
    failure = null
    try {
      const run = open()
      current = run
      run.started = run.listener.start().then(running => { run.running = running }, err => {
        // Turned off meanwhile, and nobody is waiting for it any more.
        if (current !== run) return
        stop()
        failed(err)
      })
      await run.started
    } catch (err) {
      stop()
      failed(err)
    }
  }

  function failed(err) {
    failure = String(err?.message ?? err)
    console.error('[agent] nobody can connect:', failure)
  }

  // Everything is shut by the time this returns.
  function stop() {
    const run = current
    current = null
    failure = null
    run?.close()
  }

  return {
    status,
    // As it was left. Nothing that goes wrong here is a reason not to start the app.
    async resume() {
      try {
        if (isOn()) await start()
      } catch (err) {
        failed(err)
      }
    },
    async set(on) {
      if (typeof on !== 'boolean') throw new Error('Agent access is either on or off.')
      // Off before it is written down, should that fail.
      if (!on) stop()
      settingsRepo.set(db, SETTING, on)
      if (on) await start()
      return status()
    },
    // What is copied is made here, so that a page cannot put anything else there.
    copySetup(which) {
      const text = setup()?.[which === 'json' ? 'json' : 'command']
      if (!text) return false
      host.copyText(text)
      return true
    },
    stop,
  }
}

module.exports = { createAgentAccess }
