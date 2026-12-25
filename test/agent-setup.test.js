const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { setupFor, launcherOf, lineOf } = require('../src/main/agent-setup')
const { endpointFile } = require('../src/agent/endpoint')
const { folder } = require('./support/door')

const WINDOWS = process.platform === 'win32'
const LAUNCHER = path.join(__dirname, '../src/agent/launcher.js')

test('setup: from a clone it is node, the launcher and the file, whatever the system', () => {
  const dir = path.join(folder(), 'Snail Wrangler')
  for (const platform of ['darwin', 'linux', 'win32']) {
    assert.deepEqual(launcherOf({ dir, packaged: false, platform }), { command: 'node', args: [LAUNCHER, '--endpoint', endpointFile(dir)], env: {} })
  }
})

test('setup: packaged, it is the app itself, told to be Node', () => {
  const execPath = '/Applications/Snail Wrangler.app/Contents/MacOS/Snail Wrangler'
  const how = { dir: '/Users/a b/data', packaged: true, platform: 'darwin', execPath, launcher: '/x/app.asar/src/agent/launcher.js', environment: {} }
  assert.deepEqual(launcherOf(how), { command: execPath, args: [how.launcher, '--endpoint', endpointFile(how.dir)], env: { ELECTRON_RUN_AS_NODE: '1' } })
  assert.deepEqual(JSON.parse(setupFor(how).json), { mcpServers: { 'snail-wrangler': launcherOf(how) } })
  // One that is only running inside somebody else's AppImage is not one.
  const linux = { ...how, platform: 'linux', execPath: '/opt/Snail Wrangler/snail-wrangler', environment: { APPIMAGE: '/a/Terminal.AppImage', APPDIR: '/tmp/.mount_Term' } }
  assert.equal(launcherOf(linux).command, linux.execPath)
})

test('setup: an AppImage names nothing in the folder it is mounted in, and finds the launcher there', () => {
  const mounted = '/tmp/.mount_Snail1'
  const dir = folder()
  const { command, args, env } = launcherOf({
    dir, packaged: true, platform: 'linux', execPath: `${mounted}/snail-wrangler`, launcher: `${mounted}/resources/app.asar/src/agent/launcher.js`,
    environment: { APPIMAGE: '/home/a/Snail Wrangler.AppImage', APPDIR: mounted },
  })
  assert.equal(command, '/home/a/Snail Wrangler.AppImage')
  assert.deepEqual(env, { ELECTRON_RUN_AS_NODE: '1' })
  assert.ok(!JSON.stringify(args).includes(mounted))
  // Where `unshare` does not work, AppRun puts this in front unless it is there.
  assert.equal(args.at(-1), '--no-sandbox')

  // Mounted somewhere else the next time.
  const next = folder()
  const at = path.join(next, 'resources', 'app.asar', 'src', 'agent')
  fs.mkdirSync(at, { recursive: true })
  fs.writeFileSync(path.join(at, 'launcher.js'), 'console.log(JSON.stringify(process.argv.slice(2)))')
  const there = `Object.defineProperty(process, 'execPath', { value: ${JSON.stringify(path.join(next, 'snail-wrangler'))} }); `
  const out = execFileSync(process.execPath, args.map(arg => (arg === args[1] ? there + arg : arg)), { encoding: 'utf8' })
  assert.deepEqual(JSON.parse(out), ['--endpoint', endpointFile(dir)])
})

test('setup: a shell takes the line apart into what was meant', () => {
  const awkward = WINDOWS ? ['a b', 'c&d', "e'f", '(g) h', 'plain'] : ['a b', "it's", '$HOME', '`x`', '"q"', 'a\\b', '*', 'é ü', 'x=y', 'plain']
  const script = path.join(folder(), 'say it.js')
  fs.writeFileSync(script, 'console.log(JSON.stringify([process.argv.slice(2), process.env.SAID_SO]))')
  const { execSync } = require('node:child_process')
  const said = env => JSON.parse(execSync(lineOf({ command: process.execPath, args: [script, ...awkward], env }), { encoding: 'utf8' }))
  assert.deepEqual(said({}), [awkward, null])
  if (!WINDOWS) assert.deepEqual(said({ SAID_SO: '1' }), [awkward, '1'])
})

test('setup: the lines, as they are read by a person', () => {
  const env = { ELECTRON_RUN_AS_NODE: '1' }
  const mac = { command: '/Applications/Snail Wrangler.app/x', args: ['/plain/launcher.js', '--endpoint', "/Users/o'b/f.json"], env }
  assert.equal(lineOf(mac, 'darwin'), "env ELECTRON_RUN_AS_NODE=1 '/Applications/Snail Wrangler.app/x' /plain/launcher.js --endpoint '/Users/o'\\''b/f.json'")
  const windows = { command: 'node', args: ['C:\\app\\launcher.js', '--endpoint', 'C:\\Users\\a b\\f.json'], env: {} }
  assert.equal(lineOf(windows, 'win32'), 'node C:\\app\\launcher.js --endpoint "C:\\Users\\a b\\f.json"')
})

test('setup: where no one line starts it, there is only the JSON', () => {
  const how = { dir: 'C:\\Users\\a b\\data', packaged: true, platform: 'win32', execPath: 'C:\\Programs\\Snail Wrangler.exe', launcher: 'C:\\Programs\\resources\\app.asar\\src\\agent\\launcher.js', environment: {} }
  const { command, json } = setupFor(how)
  assert.equal(command, null)
  assert.deepEqual(JSON.parse(json).mcpServers['snail-wrangler'], launcherOf(how))
  assert.equal(setupFor({ ...how, packaged: false, dir: 'C:\\100%\\data' }).command, null, 'a shell would put something in its place')
  // `env` would take the program for one more thing to set.
  const mac = { ...how, platform: 'darwin', dir: '/d=1', execPath: '/Apps/a=b/Snail Wrangler' }
  assert.equal(setupFor(mac).command, null)
  assert.ok(setupFor({ ...mac, execPath: '/Apps/Snail Wrangler' }).command, 'after the program it does no harm')
  assert.deepEqual([setupFor(mac).needsNode, setupFor({ ...mac, packaged: false }).needsNode], [false, true])
})
