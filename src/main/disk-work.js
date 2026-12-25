// The moves, undos and clean-ups under way: what is touching a library's files right now.
//
// Quitting asks this before it lets the app go, and a second move or undo in a
// library is refused while the first is still running: each was checked against
// a disk the other is changing. So is a scan of it, which would be a picture of
// no moment there ever was.
//
// A stop is only ever asked for. Whoever does the work looks at `stopping`
// between items, so the one in hand is always finished.

function createDiskWork() {
  const jobs = new Set()
  let idle = () => {}
  let begun = 0

  // Refuses while a library's files are being moved.
  function assertIdle({ id, name }) {
    const busy = [...jobs].find(job => job.libraryId === id)
    if (busy) {
      throw new Error(`"${name}" is still being changed by ${busy.kind === 'clean' ? 'a clean-up' : 'a move or an undo'}. Wait for it to finish, then try again.`)
    }
  }

  async function run({ libraryId, libraryName, kind }, work) {
    assertIdle({ id: libraryId, name: libraryName })
    const job = { libraryId, libraryName, kind, current: 0, total: 0, stopping: false }
    jobs.add(job)
    begun++
    try {
      return await work(job)
    } finally {
      jobs.delete(job)
      if (jobs.size === 0) idle()
    }
  }

  return {
    run,
    assertIdle,
    busy: () => jobs.size > 0,
    list: () => [...jobs],
    // How many there have ever been. Unchanged, and idle to begin with, means
    // that nothing in this app has moved a file in between.
    begun: () => begun,
    stop: () => { for (const job of jobs) job.stopping = true },
    onIdle: fn => { idle = fn },
  }
}

module.exports = { createDiskWork }
