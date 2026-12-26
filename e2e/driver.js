// Starts the app for a test and drives its window by what a person can see:
// the words on the page and the buttons that carry them.
//
// Every wait here ends. One that runs out says what it was waiting for and what
// was on the screen instead.
const { spawn } = require('node:child_process')
const path = require('node:path')

const START_MS = 30000
const WAIT_MS = 10000

const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

function within(ms, promise, what) {
  let timer
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what()} (waited ${ms / 1000} s)`)), ms) })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

// Runs in the page. Answers the one thing to click, or says why there is none.
const CLICK = `(label, scope) => {
  const wanted = label.exact ?? new RegExp(label.pattern)
  const matches = b => [b.textContent.replace(/\\s+/g, ' ').trim(), b.getAttribute('aria-label')]
    .some(t => t != null && (label.exact ? t === wanted : wanted.test(t)))
  const roots = [...document.querySelectorAll(scope.selector)].filter(e => !scope.text || e.textContent.includes(scope.text))
  if (roots.length !== 1) return roots.length + ' places match ' + JSON.stringify(scope)
  const found = [...roots[0].querySelectorAll('button')].filter(matches)
  if (found.length !== 1) return found.length + ' buttons match'
  if (found[0].disabled) return 'it is disabled'
  // After the answer has gone: a click can be what ends the app.
  setTimeout(() => found[0].click())
  return null
}`

// `fixture` is what fixtures.js made: the app gets that folder and no other.
async function launch(fixture, { quitAt = [] } = {}) {
  const env = { ...process.env, SW_E2E: JSON.stringify({ dir: fixture.dir, quitAt }) }
  // Either would make Electron something other than the app.
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS
  const child = spawn(require('electron'), [path.join(__dirname, 'app.js')], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })

  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', d => { output = (output + d).slice(-4000) })
  const problems = []
  const dialogs = []
  const waiting = new Map()
  let ready
  const started = new Promise(resolve => { ready = resolve })
  child.on('message', m => {
    if (m.problem) problems.push(m.problem)
    if (m.dialog) dialogs.push(m.dialog)
    if (m.ready) ready()
    if (m.id == null) return
    const { resolve, reject } = waiting.get(m.id)
    waiting.delete(m.id)
    if (m.error) reject(new Error(m.error))
    else resolve(m.value)
  })
  const details = () => `${problems.map(p => `\n  problem: ${p}`).join('')}\n  output: ${output.trim() || 'none'}`

  let over = false
  // `close`, not `exit`: by then everything it said has arrived.
  const gone = new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code, signal) => { over = true; resolve({ code, signal }) })
  })
  const ended = gone.then(({ code, signal }) => { throw new Error(`the app ended (${signal ?? code})${details()}`) })
  ended.catch(() => {})
  fixture.atEnd(async () => {
    if (over) return
    child.kill('SIGKILL')
    await within(START_MS, gone, () => 'the app did not die').catch(() => {})
  })

  let calls = 0
  function ask(method, ...args) {
    const id = ++calls
    const reply = new Promise((resolve, reject) => waiting.set(id, { resolve, reject }))
    child.send({ id, method, args }, () => {})
    return within(WAIT_MS, Promise.race([reply, ended]), () => `the app did not answer ${method}${details()}`)
  }

  await within(START_MS, Promise.race([started, ended]), () => `the app did not start${details()}`)

  const run = code => ask('run', code)
  const text = () => run(`document.body.innerText.replace(/\\s+/g, ' ')`)

  // Asks until `check` answers something other than false, null or undefined.
  async function until(check, what) {
    const end = Date.now() + WAIT_MS
    for (;;) {
      const value = await check()
      if (value != null && value !== false) return value
      if (Date.now() > end) throw new Error(`${what()}\n  on screen: ${await text()}${details()}`)
      await pause(50)
    }
  }

  // Every way a test can end the app goes through here, so none can overlook
  // something that went wrong on the way.
  async function ends() {
    const { code, signal } = await within(START_MS, gone, () => `the app did not quit${details()}`)
    if (code !== 0 || problems.length > 0) throw new Error(`the app ended (${signal ?? code})${details()}`)
  }

  return {
    dialogs,
    run,
    ends,
    answer: (kind, value) => ask('answer', kind, value),
    // What a provider has at an address, which is not asked.
    provide: (address, body) => ask('provide', address, body),
    menu: label => ask('menu', label),
    // What the app has put on the clipboard, which is not the real one.
    copied: () => ask('copied'),
    mouse: (type, x, y, clickCount = 1) => ask('mouse', type, Math.round(x), Math.round(y), clickCount),
    // One at a time, by Electron's name for it: 'j', 'Space', 'Enter', 'Tab'.
    key: keyCode => ask('key', keyCode),
    size: (width, height) => ask('size', width, height),
    // What a test can hold up, or keep from the window: see app.js.
    holdWalks: on => ask('holdWalks', on),
    holdAnswers: channel => ask('holdAnswers', channel),
    letAnswerGo: (channel, n) => ask('letAnswerGo', channel, n),
    answersHeld: (channel, n) => until(async () => await ask('answersHeld', channel) >= n, () => `never had ${n} of ${channel} to answer`),
    howManyHeld: channel => ask('answersHeld', channel),
    mute: (channel, on) => ask('mute', channel, on),
    // As a crash would end it.
    async kill() {
      child.kill('SIGKILL')
      await within(START_MS, gone, () => 'the app did not die')
    },
    see: pattern => until(async () => pattern.exec(await text()), () => `never saw ${pattern}`),
    until: (code, what) => until(() => run(code), () => `never: ${what}`),
    // `label` is the button's whole text, or a pattern. `scope` narrows it to
    // the one place that matches `selector` and holds `text`.
    async click(label, scope = {}) {
      const wanted = label instanceof RegExp ? { pattern: label.source } : { exact: label }
      let why
      await until(async () => {
        why = await run(`(${CLICK})(${JSON.stringify(wanted)}, ${JSON.stringify({ selector: 'body', ...scope })})`)
        return why === null
      }, () => `could not click ${label}: ${why}`)
    },
    async close() {
      await ask('quit')
      await ends()
    },
  }
}

module.exports = { launch }
