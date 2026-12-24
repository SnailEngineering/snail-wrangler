// TMDB's API terms, 1.C, forbid using it or what it answers in connection with an
// AI application, and an agent looking films up is close enough to one. A type
// that says this is never looked up for an agent: `host` is not asked by a process
// that is only for agents, and `why` is what an agent is told.
const NOT_FOR_AGENTS = {
  host: 'api.themoviedb.org',
  why: "TMDB's terms do not allow its data to be used with AI, so nothing is looked up there for an agent.",
}

module.exports = { NOT_FOR_AGENTS }
