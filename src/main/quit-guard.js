// Quitting while files are being moved. The app never goes in the middle
// without asking, and every answer leads somewhere: finish and go, stop after
// the item in hand and go, or stay.
//
// Plain functions, so it can be tested without Electron; `index.js` gives it a
// dialog and `app.quit`.

const FINISH = 0
const STOP = 1
const STAY = 2

function question(jobs) {
  const cleaning = jobs.every(job => job.kind === 'clean')
  const undoing = jobs.every(job => job.kind === 'undo')
  const names = jobs.map(job => `“${job.libraryName}”`).join(' and ')
  const [only] = jobs
  const progress = jobs.length === 1 && only.total > 0
    ? ` (${only.current.toLocaleString('en-US')} of ${only.total.toLocaleString('en-US')})`
    : ''
  return {
    type: 'warning',
    buttons: ['Finish, then quit', 'Stop and quit', "Don't quit"],
    defaultId: FINISH,
    cancelId: STAY,
    noLink: true,
    message: `Snail Wrangler is still ${cleaning ? 'deleting system files' : undoing ? 'undoing moves' : 'moving files'} in ${names}${progress}.`,
    detail: cleaning
      ? 'If you stop, the files that have not been deleted yet stay where they are.'
      : undoing
      ? 'If you stop, the item being put back is finished and the rest stay where they are. You can undo them later from Move history.'
      : 'If you stop, the item being moved is finished and the rest stay where they are, still approved. What has moved can be undone from Move history.',
  }
}

// `ask` shows the question and resolves with the button; `quit` quits.
function createQuitGuard({ work, ask, quit }) {
  let asking = false
  let leaving = false

  work.onIdle(() => {
    if (!leaving) return
    leaving = false
    quit()
  })

  function answer(choice) {
    asking = false
    if (choice === STAY) return
    if (choice === STOP) work.stop()
    if (work.busy()) leaving = true
    else quit()
  }

  return {
    // Whether a request to quit has to be held back. Asks, if nobody has yet.
    // Asking again after "Finish, then quit" is how that is changed.
    holds() {
      if (!work.busy()) return false
      if (asking) return true
      asking = true
      leaving = false
      // A question that cannot be shown must not leave an app that never quits.
      Promise.resolve().then(() => ask(question(work.list()))).then(answer, () => answer(FINISH))
      return true
    },
  }
}

module.exports = { createQuitGuard, question, FINISH, STOP, STAY }
