const path = require('path')
const tmdb = require('./tmdb')
const { NOT_FOR_AGENTS } = require('../tmdb-terms')
const detect = require('./detect')
const classifier = require('./classifier')
const { names, parseMovieFolder } = require('./folder-name')
const { computeIssues, isCalled } = require('./issues')
const { areApart, keepingIds, folderIdOf } = require('./ids')
const { FILTERS, NOT_BULK } = require('./filters')
const { TOKENS, TEMPLATES } = require('./layout')
const { diffLocation } = require('../../structure')
const { sameTitle } = require('../../match')
const { versionsIn } = require('./versions')
const { editOf } = require('../edit')

// The movie media type. Everything TMDB-shaped lives in this directory; the
// core asks through this object and never reaches past it.

const movies = {
  id: 'movies',
  label: 'Movies',
  kind: 'Plex · Jellyfin',
  service: 'TMDB metadata',
  status: 'ready',
  unit: 'Movies',
  metric: { id: 'cachedLookups', label: 'Cached lookups' },
  provider: 'tmdb',
  notForAgents: NOT_FOR_AGENTS,
  idLabel: 'TMDB ID',
  idField: 'tmdbId',
  icon: '<path d="M9 12h30v25H9zM9 20h30M17 12l-3 8m11-8-3 8m11-8-3 8"/>',

  // TMDB answers nothing without a key, which is what makes a movie library
  // render as "not configured" until one is filled in.
  settings: [
    {
      id: 'tmdbApiKey',
      label: 'TMDB API key',
      type: 'password',
      credential: true,
      // One TMDB account answers for films and television alike.
      shared: 'tmdb',
      help: 'TMDB answers nothing without one. A key is free from themoviedb.org.',
      link: { href: 'https://www.themoviedb.org/settings/api', label: 'Get a TMDB API key' },
    },
    {
      id: 'foldFlatFiles',
      label: 'File loose films into folders of their own',
      type: 'checkbox',
      default: false,
      help: 'Off, a film sitting loose in the library is reported and left alone. On, it is offered a folder named after it — the one thing here that moves files rather than folders, subtitles and artwork included.',
    },
    {
      id: 'renameFiles',
      label: 'Rename film files to match their folders',
      type: 'checkbox',
      default: false,
      help: 'Heat (1995)/heat.1080p.mkv becomes Heat (1995)/Heat (1995).mkv, with its subtitles and artwork. Where it is not clear which file is which, the names are left alone. Your media server may treat a renamed film as new and lose its watch history. Takes effect with the next scan.',
    },
    {
      id: 'cutsTogether',
      label: 'Keep every cut of a film in one folder',
      type: 'checkbox',
      default: false,
      needs: 'renameFiles',
      help: 'Heat (1995) holds both Heat (1995).mkv and Heat (1995) - Extended.mkv, which Jellyfin shows as one film with a choice of versions. Use it with the "Title (Year) - Edition" layout.',
    },
  ],

  // One role: a film belongs directly under the library root. Anything above
  // it is a shelf, which the diff reports as a location it cannot name.
  roles: [
    { id: 'movie', label: 'movie folder' },
  ],
  names,

  card: {
    placeholder: '🎬',
    pill: 'year',
    byline: 'directors.0',
  },

  // `known` is where the scan has a field nothing else says: read off the name.
  editFields: [
    { id: 'title', label: 'Title', required: true, known: 'nameTitle' },
    {
      id: 'year', label: 'Year', placeholder: '(none)', known: 'year',
      pattern: '^\\d{4}$', patternHelp: 'Four digits, e.g. 2010',
    },
    // The folder's own, which no record can supply: TMDB has one for every cut.
    { id: 'edition', label: 'Edition', ofItem: true, known: 'edition', placeholder: "(none) e.g. Director's Cut" },
    {
      // A search result leaves it out, whether or not there is one.
      id: 'imdbId', label: 'IMDb ID', placeholder: '(none)', known: 'imdbId', sparse: true, kept: 'folderImdbId', recordLabel: 'Matched film',
      pattern: '^tt\\d{6,10}$', patternHelp: 'Looks like tt1375666',
    },
    {
      id: 'tmdbId', label: 'TMDB ID', placeholder: '(none)', known: 'tmdbId', kept: 'folderTmdbId', recordLabel: 'Matched film',
      pattern: '^\\d+$', patternHelp: 'Numbers only, e.g. 27205',
    },
  ],
  // What a picked record is known by, and what comes with it beside the form.
  record: { id: 'tmdbId', facts: ['originalTitle', 'directors', 'coverUrl', 'releaseDate'] },
  searchFrom: 'title',
  searchWith: 'year',

  // Title *and* year: a title alone would call a remake a duplicate of its
  // original.
  dupeFields: ['title', 'year'],
  // TMDB has one id for a film however many cuts of it there are, and two cuts
  // are two folders.
  dupeSplit: ['edition'],
  // Two folders with ids of their own are two films, though one was found for both.
  dupeOwn({ name, metadata, edited }) {
    const { tmdbId, imdbId } = parseMovieFolder(name)
    const own = folderIdOf(keepingIds({ tmdbId, imdbId, edited }, metadata))
    return { ownId: own ?? (tmdbId || imdbId ? metadata?.tmdbId ?? null : null), swapped: !!own }
  },
  searchFields: ['title', 'year', 'directors'],
  // What the search box says it looks through, in the words of the card.
  searchHint: 'title, year, director',

  capabilities: {
    // A movie library is mostly folders, but a film can also be a loose file
    // with its subtitles beside it, and filing that means moving files.
    moves: 'folder',
    // Enforced in preflight and again in the executor. Declaring it is what
    // makes `foldFlatFiles` below possible at all.
    renamesFiles: true,
  },

  // Approvable one at a time, never swept up by a bulk action.
  neverBulk: ['different_film'],
  notBulk: NOT_BULK,

  filters: FILTERS,
  templates: TEMPLATES,
  tokens: TOKENS,

  // --- behaviour ----------------------------------------------------------

  detectItem: detect.detectItem,
  looksLikeItemFolder: detect.looksLikeItemFolder,
  filesIn: detect.filesIn,
  leftBehind: detect.leftBehind,
  isAllIn: detect.isAllIn,
  versionsIn,
  discOf: detect.discOf,
  fieldsFromName: detect.fieldsFromName,

  identityOf: item => item.tmdbId ?? item.imdbId ?? null,
  externalIdOf: metadata => folderIdOf(metadata) ?? metadata?.tmdbId ?? null,

  // A match that is not the film the folder's id says is asked for again, and so is one
  // from before a title with a cut in it was looked for as it stands.
  stillHolds(item, metadata) {
    if (folderIdOf(metadata) || (!metadata.idsGiven && areApart(item, metadata))) return false
    return !parseMovieFolder(item.folderName).whole || !!metadata.wholeTried
  },

  extraFor: item => ({
    ...(item.shelved ? { shelved: true } : {}),
    ...(item.discRip ? { discRip: true } : {}),
    ...(item.multiDisc ? { multiDisc: true, discCount: item.discCount } : {}),
    // The files that travel with a loose film. Kept so an item rebuilt from
    // its row moves the same set the scan found beside it.
    ...(item.sidecars?.length ? { sidecars: item.sidecars } : {}),
    // The film files in its folder, and the cut, which may be in their names alone.
    ...(item.films ? { films: item.films, edition: item.edition ?? null } : {}),
    ...(item.filesUnclear ? { filesUnclear: true } : {}),
    ...(item.together ? { together: true } : {}),
  }),

  classifyAll: classifier.classifyAll,
  computeIssues,

  identify: (item, cache, options) => tmdb.fetchMetadata(item, cache, options),
  search: (title, year, options) => tmdb.searchTitleMulti(title, year, options),
  fetchById: (id, options) => tmdb.fetchOneById(id, options),

  // An id, or what `tmdb.refresh` takes for what was not found by one.
  async refreshById(id, cache, { tmdbApiKey } = {}) {
    if (typeof id === 'object') return tmdb.refresh(id, cache, { tmdbApiKey })
    const res = await tmdb.fetchById(id, tmdbApiKey)
    if (res.data) {
      cache.setById(id, { metadata: tmdb.normalize(res.data) })
      return true
    }
    if (res.notFound) cache.setById(id, { metadata: null, notFound: true, reason: res.reason })
    return false
  },

  // Where this film would go, and how that differs from where it is.
  //
  // A folder using the original-language title is not wrong — "Låt den rätte
  // komma in" is what that film is called — so a folder already using either
  // the title TMDB leads with or the original keeps what it has. The job is
  // fixing bad names, not churning good ones.
  propose(item, found, root, { matchScore, pattern } = {}) {
    const { whole } = parseMovieFolder(item.folderName)
    const isWhole = !!whole && isCalled(whole, found)
    const metadata = {
      ...keepingIds(item, found),
      // Said here, or an edit would take it from the folder's name.
      ...(isWhole ? { edition: null } : {}),
    }
    const build = options => {
      const proposal = tmdb.buildProposal(item, metadata, root, {
        matchScore, pattern, edition: isWhole ? null : item.edition ?? null, ...options,
      })
      const proposedRelativePath = path.relative(root, proposal.proposedPath)
      return { proposal, proposedRelativePath, diff: compared(item, proposal, proposedRelativePath) }
    }

    const first = build()
    if (!first.diff.title) return first

    const current = isWhole ? whole : parseMovieFolder(item.folderName).title
    const accepted = [metadata.title, metadata.originalTitle]
      .filter(Boolean).some(t => sameTitle(t, current))
    return accepted ? { ...build({ keepTitle: current }), keptTitle: current } : first
  },

  // What the edit drawer's fields mean, laid over what the item already has.
  // The edition is the folder's rather than the provider's — TMDB holds one
  // record for a film and a library may hold two cuts of it — so it is carried
  // on the merged record for the layout to read.
  mergeOverrides(item, overrides = {}) {
    const current = item.metadata ?? {}
    const { given, value, facts } = editOf(movies, item, overrides)
    // Whoever gives an id, typed or with a record, has said which film it is. An edit
    // of anything else has not.
    const idsGiven = given('tmdbId') || given('imdbId')
    const kept = folderIdOf(current) && !idsGiven
    const { folderTmdbId, folderImdbId, ...known } = current
    const tmdbId = kept ? current.tmdbId ?? null : value('tmdbId')
    const { directors, ...rest } = facts(tmdbId)
    return {
      ...(kept ? current : known),
      ...(idsGiven ? { idsGiven: true } : {}),
      ...rest,
      directors: directors ?? [],
      tmdbId,
      imdbId: kept ? current.imdbId ?? null : value('imdbId'),
      title: value('title') ?? '',
      year: value('year'),
      edition: value('edition'),
      source: current.source ?? 'tmdb',
    }
  },

  // A hand-entered match is an explicit instruction, so no title is kept back
  // from it. One nobody touched stays as the folder had it: `keptTitle`, from
  // `propose`.
  rebuild(item, metadata, root, { pattern } = {}) {
    const proposal = tmdb.buildProposal(item, metadata, root, { pattern, keepTitle: metadata.keptTitle })
    const proposedRelativePath = path.relative(root, proposal.proposedPath)
    return { proposal, proposedRelativePath, diff: compared(item, proposal, proposedRelativePath) }
  },
}

// `files` are the renames inside the folder: what it is that is wrong with it, and
// exactly what is done about it.
function compared(item, { fileNames = [] }, proposedRelativePath) {
  const diff = diffLocation(item.relativePath, proposedRelativePath, movies)
  return fileNames.length === 0 ? diff : { ...diff, files: fileNames, changed: true, structural: true, cosmetic: false }
}

module.exports = movies
