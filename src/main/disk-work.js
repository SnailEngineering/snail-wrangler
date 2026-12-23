// The moves and undos under way: what is touching a library's files right now.
//
// Quitting asks this before it lets the app go, and a second move or undo in a
// library is refused while the first is still running: each was checked against
// a disk the other is changing.
//
// A stop is only ever asked for. Whoever does the work looks at `stopping`
// between items, so the one in hand is always finished.

function createDiskWork() {
  const jobs = new Set()
  let idle = () => {}

  async function run({ libraryId, libraryName, kind }, work) {
    if ([...jobs].some(job => job.libraryId === libraryId)) {
      throw new Error(`"${libraryName}" is still being changed by another move or undo. Wait for it to finish, then try again.`)
    }
    const job = { libraryId, libraryName, kind, current: 0, total: 0, stopping: false }
    jobs.add(job)
    try {
      return await work(job)
    } finally {
      jobs.delete(job)
      if (jobs.size === 0) idle()
    }
  }

  return {
    run,
    busy: () => jobs.size > 0,
    list: () => [...jobs],
    stop: () => { for (const job of jobs) job.stopping = true },
    onIdle: fn => { idle = fn },
  }
}

module.exports = { createDiskWork }
