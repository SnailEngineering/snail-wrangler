const path = require('path')
const tmdbTv = require('./tmdb-tv')
const { NOT_FOR_AGENTS } = require('../tmdb-terms')
const detect = require('./detect')
const classifier = require('./classifier')
const { names, parseEpisodeName, seasonFromFolder } = require('./episode')
const { computeIssues } = require('./issues')
const { FILTERS, REMARKS, NOT_BULK } = require('./filters')
const { stillHolds } = require('./number')
const { TOKENS, TEMPLATES } = require('./layout')
const { diffLocation } = require('../../structure')
const { sameTitle } = require('../../match')
const { editOf } = require('../edit')

// The television media type. An episode is a *file*: the show and season
// folders above it are containers whose names an episode's own move corrects,
// which is why this type renames files and audiobooks never will.

// What a media server keeps for a show as a whole, in a folder that may hold its episodes too.
const SHOW_FILE = /^(?:tvshow\.nfo|\.plexmatch|(?:poster|folder|cover|show|fanart|backdrop|background|banner|logo|clearlogo|clearart|landscape|thumb|characterart|theme|season[\d-]\S*)(?:-?\d+)?\.\w+|extrafanart|theme-music|backdrops)$/i

const tv = {
  id: 'tv',
  label: 'TV Shows',
  kind: 'Plex · Jellyfin',
  service: 'TMDB metadata',
  status: 'ready',
  unit: 'Episodes',
  metric: { id: 'cachedLookups', label: 'Cached lookups' },
  // Namespaced apart from the movie cache: a show and a film can share a name,
  // and "Fargo" is both.
  provider: 'tmdb-tv',
  notForAgents: NOT_FOR_AGENTS,
  idLabel: 'Episode',
  idField: 'episodeId',
  icon: '<path d="M14 20h20a4 4 0 0 1 4 4v12a4 4 0 0 1-4 4H14a4 4 0 0 1-4-4V24a4 4 0 0 1 4-4ZM18 20l6-8m6 8-6-8"/>',

  settings: [
    {
      id: 'tmdbApiKey',
      label: 'TMDB API key',
      type: 'password',
      credential: true,
      shared: 'tmdb',
      help: 'TMDB answers nothing without one. A key is free from themoviedb.org.',
      link: { href: 'https://www.themoviedb.org/settings/api', label: 'Get a TMDB API key' },
    },
  ],

  // Three levels, and the episode is the last of them — a file, not a folder.
  roles: [
    { id: 'show', label: 'show folder' },
    { id: 'season', label: 'season folder' },
    { id: 'episode', label: 'episode file' },
  ],
  names,

  card: {
    placeholder: '📺',
    // The episode's own title reads as the heading, with which episode it is
    // beside it and the show it belongs to underneath.
    title: 'title',
    pill: 'slug',
    byline: 'showName',
  },

  // `ofItem` is what a record cannot supply: it is of a show, and which of its
  // episodes this file is stays as it was. `known` is where the scan has a field
  // for an episode nothing was found for.
  editFields: [
    { id: 'showName', label: 'Show', required: true, known: 'show' },
    { id: 'season', label: 'Season', ofItem: true, known: 'season', pattern: '^\\d{1,4}$', patternHelp: 'A number — 0 is specials' },
    { id: 'episode', label: 'Episode', ofItem: true, known: 'episodes.0', pattern: '^\\d{1,4}$', patternHelp: 'A number, e.g. 1' },
    { id: 'title', label: 'Episode title', ofItem: true, known: 'episodeTitle', placeholder: '(none)' },
    { id: 'showId', label: 'TMDB show ID', placeholder: '(none)', pattern: '^\\d+$', patternHelp: 'Numbers only, e.g. 136315' },
  ],
  // What a picked record is known by, and what comes with it beside the form.
  record: { id: 'showId', facts: ['originalName', 'showYear', 'coverUrl'] },
  // A show is what is searched for, and never one of its episodes.
  searchFrom: 'showName',
  searchWith: null,

  // Two episodes of one show in the same season are the same episode only if
  // they are the same number.
  dupeFields: ['showName', 'season', 'episode'],
  // The halves of one are no copies of each other.
  dupeSplit: ['part'],
  dupeDoubt: ({ extra }) => ({ part: extra?.part ?? null }),
  dupeNote: 'A file holding two episodes is listed beside one holding the first of them, and removing it would lose the second.',
  searchFields: ['showName', 'title', 'slug'],
  // What the search box says it looks through, in the words of the card.
  searchHint: 'show, episode title, S01E01',

  capabilities: {
    // An episode is a file, and moving one renames it. Declared, and enforced
    // in preflight and again in the executor.
    moves: 'file',
    renamesFiles: true,
  },

  // What is beside the episodes goes with their season, and what is of the show with the show.
  follow: {
    place: (name, folder, { item, above }) =>
      (seasonFromFolder(folder) != null ? item : SHOW_FILE.test(name) ? above : item ?? above),
  },

  // Approvable one at a time, never swept up by a bulk action. A special is
  // filed by a convention the user may not share; a file holding two episodes
  // cannot be renamed to one episode's name without losing the other. And one whose
  // number could be another episode's is for a person to look at, as is one whose show
  // could be another, or would share its folder with one. Half an episode is not filed
  // without the other.
  neverBulk: ['special', 'multi_episode', 'episode_in_parts', 'episode_in_doubt', 'show_in_doubt', 'shared_show_folder'],
  notBulk: NOT_BULK,

  // Two shows of one name go to one folder where the layout has no year in it, and an
  // episode of the one is then an episode of the other.
  folderOfOne: {
    field: 'showId',
    code: 'shared_show_folder',
    label: folder => `Another show goes to "${folder}" as well`,
  },

  remarks: REMARKS,

  filters: FILTERS,
  templates: TEMPLATES,
  tokens: TOKENS,

  // --- behaviour ----------------------------------------------------------

  detectItem: detect.detectItem,
  looksLikeItemFolder: detect.looksLikeItemFolder,
  filesIn: detect.filesIn,
  fieldsFromName: detect.fieldsFromName,

  identityOf: item => (item.episodeId ?? null),
  externalIdOf: metadata => metadata?.episodeId ?? null,

  // Everything the scan worked out that has no column of its own. The show and
  // season come from the *path*, so an item rebuilt from its row has to carry
  // them or it would be looked up by the abbreviation in its filename.
  extraFor: item => ({
    ...(item.show ? { show: item.show } : {}),
    ...(item.seasonFolder ? { seasonFolder: item.seasonFolder } : {}),
    ...(item.season != null ? { season: item.season } : {}),
    ...(item.episodes?.length ? { episodes: item.episodes } : {}),
    ...(item.absolute != null ? { absolute: item.absolute } : {}),
    ...(item.date ? { date: item.date } : {}),
    ...(item.part != null ? { part: item.part } : {}),
    ...(item.sidecars?.length ? { sidecars: item.sidecars } : {}),
  }),

  classifyAll: classifier.classifyAll,
  computeIssues,

  stillHolds,
  startLookups: tmdbTv.startLookups,
  identify: (item, cache, options, asking) => tmdbTv.fetchMetadata(item, cache, options, asking),
  search: (title, narrow, options) => tmdbTv.searchTitleMulti(title, narrow, options),
  fetchById: (id, options) => tmdbTv.fetchOneById(id, options),

  // Takes what `identify` reported in `refresh` — a show or a season, never
  // an episode id — since those are what the cache holds.
  refreshById: (target, cache, options) => tmdbTv.refresh(target, cache, options),

  // Where this episode would go, and how that differs from where it is.
  //
  // A file already carrying the episode's own title keeps it: providers
  // disagree about punctuation and the odd subtitle, and churning a correct
  // name into a differently-punctuated one fixes nothing.
  propose(item, metadata, root, { matchScore, pattern } = {}) {
    const build = (options = {}) => {
      const proposal = tmdbTv.buildProposal(item, metadata, root, { matchScore, pattern, ...options })
      const proposedRelativePath = path.relative(root, proposal.proposedPath)
      // Dots kept among the spaces of the old name may be read as spaces in the new one,
      // which the next scan would then want: the title is given as it will be read.
      const kept = options.keepTitle
      const read = kept && !options.asRead && parseEpisodeName(path.basename(proposedRelativePath)).title
      if (read && read !== kept && sameTitle(read, kept)) return build({ keepTitle: read, asRead: true })
      return { proposal, proposedRelativePath, diff: diffLocation(item.relativePath, proposedRelativePath, tv), ...(kept ? { keptTitle: kept } : {}) }
    }

    // "Part 1" of two files is no title.
    const parsed = parseEpisodeName(item.folderName)
    const own = item.part != null && parsed.part == null ? '' : parsed.title
    // TMDB has no such season, or no title for it yet. The file's own is what there is.
    if (!metadata.title && own) return build({ keepTitle: own })

    const first = build()
    // A title that opens with dots is the one case where the parsed titles can
    // agree and the names still not: the parser reads past them.
    const dotted = first.diff.name && String(metadata.title).startsWith('.')
    if (!first.diff.episodeTitle && !dotted) return first

    const current = own
    if (!current || !sameTitle(current, metadata.title)) return first
    // Kept, then, only when that leaves nothing to rename.
    const kept = build({ keepTitle: current })
    return first.diff.episodeTitle || !kept.diff.name ? kept : first
  },

  // The id is made of the other three, so it is of the show it is now said to be.
  withOwnId: metadata => ({
    ...metadata,
    episodeId: metadata.showId && metadata.season != null && metadata.episode != null
      ? `${metadata.showId}-s${metadata.season}e${metadata.episode}` : null,
  }),

  mergeOverrides(item, overrides = {}) {
    const current = item.metadata ?? {}
    const { given, value, standing, facts } = editOf(tv, item, overrides)
    // Blank is unknown. It is not nought, which is the specials.
    const asNumber = text => (/^\d+$/.test(String(text ?? '').trim()) ? Number(text) : null)

    const season = value('season', asNumber)
    const episode = value('episode', asNumber)
    // A hand-edited episode number is one episode, not a range: saying which one it
    // is settles it. The number it had already says nothing new.
    const renumbered = given('episode') && episode !== standing('episode')
    const held = current.episodes ?? item.episodes ?? []
    const episodes = renumbered || held.length === 0 ? [episode] : held
    const showId = value('showId')

    // Whoever says which episode it is has settled what its number left open. Another
    // show or title says nothing of that, and neither does a field left blank.
    const { unsure, showChosen, showDoubted, ...known } = current
    const stated = (given('season') && season != null) || (given('episode') && episode != null)

    return tv.withOwnId({
      ...known,
      ...(unsure && !stated ? { unsure } : {}),
      ...facts(showId),
      showId,
      showName: value('showName') ?? '',
      season,
      episode,
      episodes,
      slug: tmdbTv.slugFor(season, episode, episodes),
      title: value('title') ?? '',
      airDate: current.airDate ?? null,
      episodeId: null,
      source: current.source ?? 'tmdb-tv',
    })
  },

  // A title nobody touched stays as the file had it: `keptTitle`, from `propose`.
  rebuild(item, metadata, root, { pattern } = {}) {
    const proposal = tmdbTv.buildProposal(item, metadata, root, { pattern, keepTitle: metadata.keptTitle })
    const proposedRelativePath = path.relative(root, proposal.proposedPath)
    return { proposal, proposedRelativePath, diff: diffLocation(item.relativePath, proposedRelativePath, tv) }
  },
}

module.exports = tv
