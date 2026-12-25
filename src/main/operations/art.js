const session = require('../session')
const scanner = require('../scanner')

// The album art report: started, and then read once it is done. It takes as long as
// reading every file does, so it goes on while its screen is closed, and is kept until
// the app is, or another is asked for.
function artOperations(app) {
  const { db, work, events, typeFor, assertNotWalking } = app

  // By library: { root, done, total, report, error, cancelled }.
  const reports = new Map()

  function libraryNamed(libraryId) {
    const library = session.libraryOr(db, libraryId)
    if (!library) throw new Error('no library to look at')
    const type = typeFor(library)
    if (!type.surveyArt) throw new Error(`There is no artwork report for ${type.label.toLowerCase()}.`)
    return { library, type }
  }

  const running = entry => !!entry && !entry.report && !entry.error && !entry.cancelled

  function getArtReport(libraryId) {
    const { library } = libraryNamed(libraryId)
    const entry = reports.get(library.id)
    if (!entry || entry.root !== library.rootPath) return { running: false, done: 0, total: 0, report: null, error: null }
    return { running: running(entry), done: entry.done, total: entry.total, report: entry.report, error: entry.error }
  }

  async function survey(library, type, entry) {
    const isCancelled = () => entry.cancelled || reports.get(library.id) !== entry
    const { items } = await scanner.scan(library.rootPath, {
      detectItem: type.detectItem, filesIn: type.filesIn, options: library.options ?? {}, isCancelled,
    })
    if (isCancelled()) return
    entry.total = items.length
    const albums = await type.surveyArt(library.rootPath, items, {
      isCancelled,
      onProgress: ({ done, total }) => {
        Object.assign(entry, { done, total })
        if (done % 50 === 0) events.emit('art:progress', { libraryId: library.id, done, total })
      },
    })
    if (albums && !isCancelled()) entry.report = { finishedAt: new Date().toISOString(), albums }
  }

  // Answers at once. `art:done` says when there is something to read.
  function startArtReport(libraryId) {
    const { library, type } = libraryNamed(libraryId)
    work.assertIdle(library)
    assertNotWalking(library, 'looking at its artwork')
    if (!running(reports.get(library.id))) {
      const entry = { root: library.rootPath, done: 0, total: 0, report: null, error: null, cancelled: false }
      reports.set(library.id, entry)
      survey(library, type, entry)
        .catch(err => { entry.error = String(err?.message ?? err) })
        .finally(() => { if (reports.get(library.id) === entry) events.emit('art:done', { libraryId: library.id }) })
    }
    return getArtReport(libraryId)
  }

  function stopArtReport(libraryId) {
    const entry = reports.get(libraryId)
    if (running(entry)) entry.cancelled = true
    return true
  }

  return { getArtReport, startArtReport, stopArtReport }
}

module.exports = { artOperations }
