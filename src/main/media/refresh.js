// A cache that is only written to, for asking a provider again about what has gone stale.
// `setBySearch` can be told not to take an answer.
const withoutReading = (cache, { takes = () => true } = {}) => ({
  getById: () => null,
  getBySearch: () => null,
  setById: (...given) => cache.setById(...given),
  setBySearch: (title, author, entry, ...rest) => (takes(entry) ? cache.setBySearch(title, author, entry, ...rest) : undefined),
})

module.exports = { withoutReading }
