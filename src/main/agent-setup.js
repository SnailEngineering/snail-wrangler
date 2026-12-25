const path = require('path')
const { endpointFile } = require('../agent/endpoint')

// What an agent has to start to reach the app: the launcher, by something that can run
// it, and where the app says how it is reached. An agent keeps this for good, so none
// of it may be good for one run of the app only.

const LAUNCHER = path.join(__dirname, '../agent/launcher.js')

// An AppImage is mounted somewhere new each time it is started, so the launcher is
// found from inside, next to what is running it. It adds `--no-sandbox` in front of
// everything where the system needs that, which is no option of Node's, unless it is
// already there. So it is given last, and taken off again.
const FROM_INSIDE = "process.argv.length = 4; require('module').createRequire(process.execPath)('./resources/app.asar/src/agent/launcher.js')"

// `{ command, args, env }`, as a program is started.
function launcherOf({ dir, packaged, platform = process.platform, execPath = process.execPath, launcher = LAUNCHER, environment = process.env }) {
  const endpoint = ['--endpoint', endpointFile(dir)]
  if (!packaged) return { command: 'node', args: [launcher, ...endpoint], env: {} }
  // The app has no Node beside it, and is one itself when it is told to be.
  const env = { ELECTRON_RUN_AS_NODE: '1' }
  const { APPIMAGE, APPDIR } = environment
  // They can also be those of an AppImage that this was started from.
  if (platform === 'linux' && APPIMAGE && APPDIR && execPath.startsWith(`${APPDIR}/`)) {
    return { command: APPIMAGE, args: ['-e', FROM_INSIDE, 'launcher', ...endpoint, '--no-sandbox'], env }
  }
  return { command: execPath, args: [launcher, ...endpoint], env }
}

const forShell = text => (/^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`)
// No path on Windows has a quote in it.
const forWindows = text => (/^[\w+=:,./\\-]+$/.test(text) ? text : `"${text}"`)

// The same as one line that starts one program, for agents that are given that, or null
// where there is none that is right whatever reads it.
function lineOf({ command, args, env }, platform = process.platform) {
  const settings = Object.entries(env)
  if (platform === 'win32') {
    // Only a shell's own commands set anything there, and each shell has others. Each
    // has its own idea of these inside quotes, too.
    const line = [command, ...args]
    return settings.length > 0 || line.some(text => /[%$`]/.test(text)) ? null : line.map(forWindows).join(' ')
  }
  // `env` would take a program with this in its path for one more thing to set.
  if (settings.length > 0 && command.includes('=')) return null
  const set = settings.length > 0 ? ['env', ...settings.map(([name, value]) => `${name}=${value}`)] : []
  return [...set, command, ...args].map(forShell).join(' ')
}

// And as many agents have it in a file of their own.
const jsonOf = ({ command, args, env }) => JSON.stringify({
  mcpServers: { 'snail-wrangler': { command, args, ...(Object.keys(env).length > 0 ? { env } : {}) } },
}, null, 2)

function setupFor(how) {
  const launcher = launcherOf(how)
  // `needsNode` is a clone's, which has no program of its own for this.
  return { command: lineOf(launcher, how.platform), json: jsonOf(launcher), needsNode: !how.packaged }
}

module.exports = { setupFor, launcherOf, lineOf }
