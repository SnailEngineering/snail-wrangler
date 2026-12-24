// Loaded before any test by `npm test`. Every test makes its folders in the temp
// folder and few of them clean up, so they are all given one folder of their own
// to do it in, which goes when the run ends.
//
// The runner starts a process for each file, and some of those start more. All of
// them inherit the folder, through the environment, and only the one that made it
// removes it.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const MINE = 'SW_TESTS_TEMP'

// Believed only while it is where this process would look anyway, and is there: a
// value left over in somebody's shell must not leave the run with nowhere to go.
const inherited = process.env[MINE]
if (!inherited || inherited !== os.tmpdir() || !fs.existsSync(inherited)) {
  // A short name: a Unix socket's path has room for about a hundred bytes, and a
  // Mac's own temp folder takes up half of that.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-tests-'))
  for (const name of [MINE, 'TMPDIR', 'TEMP', 'TMP']) process.env[name] = dir
  process.on('exit', () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    } catch (err) {
      console.error(`The tests' temp folder could not be removed: ${err.message}`)
    }
  })
}
