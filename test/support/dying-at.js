// Disk work whose process ends as the nth item is reached, after the one before
// it has landed. The job is the real one, because `list()` is how anything else
// finds out which batch is running.
const dyingAt = (work, nth) => ({
  ...work,
  run: (about, doing) => work.run(about, job => {
    let { current } = job
    Object.defineProperty(job, 'current', {
      enumerable: true,
      get: () => current,
      set(reached) {
        if (reached === nth) throw new Error('died')
        current = reached
      },
    })
    return doing(job)
  }),
})

module.exports = { dyingAt }
