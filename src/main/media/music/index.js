const path = require('path')
const musicbrainz = require('./musicbrainz')
const detect = require('./detect')
const classifier = require('./classifier')
const { names, parseTrackName } = require('./track')
const { computeIssues } = require('./issues')
const { compactTags } = require('./tags')
const { surveyArt } = require('./art')
const { isOneArtist } = require('./loose')
const { FILTERS, REMARKS, NOT_SAFE } = require('./filters')
const { TOKENS, TEMPLATES } = require('./layout')
const { diffLocation } = require('../../structure')
const { sameTitle } = require('../../match')
const { editOf } = require('../edit')

// The music media type.
//
// A track is a *file*, like an episode: the artist and album folders above it
// are containers whose names a track's own move corrects, and the executor
// prunes the ones it empties. This is the third type to declare
// `renamesFiles`, which is why Phase 7 came before it.
//
// What makes music different from everything else here is where the truth
// lives. An audiobook folder's name is the only signal there is; a track
// carries its artist, album, number and title *inside the file*, written there
// once by whatever ripped the disc, and untouched by the twenty years of
// copying between drives that mangled the path. So the tags are read during
// the scan and MusicBrainz is asked only about what they leave unsaid — which
// is also the only way a library of eighteen thousand tracks ever finishes.

// What an item rebuilt from its row needs to know about the record it is on.
// The rest of the summary — whether it is live, a box set, a compilation — is
// already settled into the item's classification and its issues.
const albumFor = album => ({
  albumArtist: album.albumArtist ?? null,
  album: album.album ?? null,
  year: album.year ?? null,
  edition: album.edition ?? null,
  discTotal: album.discTotal ?? 1,
  // Read where a scan that was stopped is taken up by one of another folder.
  ...(album.needed ? { needed: album.needed } : {}),
  ...(album.releaseId ? { releaseId: album.releaseId } : {}),
  ...(album.guessed ? { guessed: true } : {}),
  ...(album.inDoubt ? { inDoubt: true } : {}),
})

const music = {
  id: 'music',
  label: 'Music',
  kind: 'Plex · Jellyfin',
  service: 'Tags & MusicBrainz',
  status: 'ready',
  unit: 'Tracks',
  metric: { id: 'cachedLookups', label: 'Cached lookups' },
  provider: 'musicbrainz',
  idLabel: 'Release',
  idField: 'releaseId',
  icon: '<path d="M30 9v25.5a6.5 6.5 0 1 1-4-6V14l13-3v20.5a6.5 6.5 0 1 1-4-6V9.8L30 11Z"/>',

  // MusicBrainz asks for a contactable User-Agent rather than a key, and
  // `http.js` sends one. There is nothing for the user to configure.
  settings: [],

  // Three levels, and the track is the last of them — a file, not a folder. A
  // multi-disc set's disc folder is deliberately *not* a role: both media
  // servers read "2-04" from one album folder, so the disc travels in the file
  // name and the disc folder is flattened away by the move.
  roles: [
    { id: 'albumArtist', label: 'artist folder' },
    { id: 'album', label: 'album folder' },
    { id: 'track', label: 'track file' },
  ],
  names,

  card: {
    placeholder: '🎵',
    // The track's own title reads as the heading, with its number beside it
    // and the record it is on underneath.
    title: 'title',
    pill: 'slug',
    byline: 'album',
  },

  // `ofItem` is what a record found by its id says nothing about: it has a track
  // list, and which of them this file is stays as it was. `known` is where the scan
  // has a field for a track nothing was found for, and `orKnown` marks what is taken
  // from there too when a record leaves it out, as it is in a scan. `guessed` says that
  // what is there is nothing to file by.
  editFields: [
    { id: 'albumArtist', label: 'Album artist', required: true, known: 'album.albumArtist', orKnown: true },
    { id: 'album', label: 'Album', required: true, known: 'album.album', guessed: 'album.guessed' },
    { id: 'year', label: 'Year', known: 'album.year', orKnown: true, placeholder: '(none)', pattern: '^\\d{4}$', patternHelp: 'Four digits, e.g. 1969' },
    { id: 'disc', label: 'Disc', ofItem: true, known: 'disc', placeholder: '(single disc)', pattern: '^\\d{1,2}$', patternHelp: 'A number, e.g. 2' },
    { id: 'track', label: 'Track', ofItem: true, known: 'track', pattern: '^\\d{1,3}$', patternHelp: 'A number, e.g. 1' },
    { id: 'title', label: 'Track title', ofItem: true, known: 'trackTitle', placeholder: '(none)' },
    { id: 'edition', label: 'Edition', known: 'album.edition', orKnown: true, placeholder: '(none)' },
    {
      id: 'releaseId',
      label: 'MusicBrainz release ID',
      placeholder: '(none)',
      pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
      patternHelp: 'A UUID, e.g. 1b022e01-4da6-387b-8658-8678046e4cef',
    },
  ],
  // What a picked record is known by, and what comes with it beside the form.
  record: {
    id: 'releaseId', facts: ['releaseGroupId', 'coverUrl', 'discTotal', 'trackTotal'],
    beside: [{ fact: 'discTotal', label: 'number of discs' }, { fact: 'trackTotal', label: 'number of tracks' }],
  },
  // A record is searched for by its title, narrowed by who it is by.
  searchFrom: 'album',
  searchWith: 'albumArtist',

  // Two tracks are the same track only if they are the same number of the same
  // record. Two pressings of one album genuinely are two things.
  dupeFields: ['albumArtist', 'album', 'disc', 'track'],
  // `idField` is the release, which every track on the record has. This is the
  // release, the disc and the number.
  dupeId: 'trackId',
  // Two tracks whose disc nobody said are both taken to be on the first. What the
  // file calls itself is then what tells them apart.
  dupeDoubt: ({ extra, metadata, edited }) => (edited
    ? { doubtful: metadata?.disc == null, title: metadata?.title }
    : { doubtful: extra?.disc == null, title: extra?.trackTitle }),
  searchFields: ['albumArtist', 'album', 'title', 'artist'],
  // What the search box says it looks through, in the words of the card.
  searchHint: 'artist, album, track',

  capabilities: {
    // A track is a file, and moving one renames it. Declared, and enforced in
    // preflight and again in the executor.
    moves: 'file',
    renamesFiles: true,
  },

  // What is beside the tracks goes with their album. Discs are all in the one folder then,
  // and only the first of two covers can be.
  follow: {
    place: (name, folder, { item }) => item,
    // "Jazz/An Album" is as deep as "An Artist/An Album".
    isOf: isOneArtist,
    isPart: folder => /^(?:cd|disc|disk)[\s._-]*\d{1,2}\b/i.test(folder),
  },

  // Approvable one at a time, never swept up by a bulk action, and left out of
  // the bulk counts so "Select safe fixes (5)" never turns out to mean three.
  //
  // An untagged track is placed from its path alone — a guess dressed as an
  // answer. A box set's disc folders are a shape somebody chose on purpose,
  // and flattening six of them into one folder is not a tidy-up. And "Ann/Bo" is filed
  // under Ann, which is right for two people and wrong for a band. A folder of tracks from
  // several albums may be somebody's own selection.
  neverBulk: ['untagged', 'box_set', 'artist_in_doubt', 'album_in_doubt'],
  notSafe: NOT_SAFE,

  remarks: REMARKS,

  filters: FILTERS,
  templates: TEMPLATES,
  tokens: TOKENS,

  // --- behaviour ----------------------------------------------------------

  detectItem: detect.detectItem,
  looksLikeItemFolder: detect.looksLikeItemFolder,
  filesIn: detect.filesIn,
  fieldsFromName: detect.fieldsFromName,

  identityOf: item => (item.metadata?.trackId ?? null),
  externalIdOf: metadata => metadata?.trackId ?? null,

  // Everything the scan worked out that has no column of its own. The tags are
  // the important part: they were read from the file during the scan, and an
  // item rebuilt from its row without them would fall back to the file name —
  // which for this type is the weakest signal there is.
  extraFor: item => ({
    ...(item.tags ? { tags: compactTags(item.tags) } : {}),
    ...(item.tagError ? { tagError: item.tagError } : {}),
    // The album summary is the same object for every track on the record, so
    // only the part a rebuild reads is written twenty times over.
    ...(item.artistInDoubt ? { artistInDoubt: item.artistInDoubt } : {}),
    ...(item.album ? { album: albumFor(item.album) } : {}),
    ...(item.albumKey ? { albumKey: item.albumKey } : {}),
    ...(item.albumFolder ? { albumFolder: item.albumFolder } : {}),
    ...(item.discFolder ? { discFolder: item.discFolder } : {}),
    ...(item.folderDisc != null ? { folderDisc: item.folderDisc } : {}),
    ...(item.disc != null ? { disc: item.disc } : {}),
    ...(item.track != null ? { track: item.track } : {}),
    ...(item.trackTitle ? { trackTitle: item.trackTitle } : {}),
    ...(item.sidecars?.length ? { sidecars: item.sidecars } : {}),
  }),

  // What art each album has. Optional, and a type without it has no such report.
  surveyArt,

  classifyAll: classifier.classifyAll,
  // Nothing a track's classification reads lies outside its own top-level
  // folder: a record is grouped by the folder holding it, and no record spans
  // two artists' folders. So a partial scan classifies only what it walked
  // rather than re-reading the tags of every track in the library.
  classifiesLocally: true,
  computeIssues,

  identify: (item, cache, options, asking) => musicbrainz.fetchMetadata(item, cache, options, asking),
  search: (title, narrow, _options) => musicbrainz.searchAlbums(title, narrow),
  fetchById: (id, _options) => musicbrainz.fetchOneById(id),

  // Takes what `identify` reported in `refresh` — a release, never a track id
  // — since a release is what the cache holds.
  refreshById: (target, cache) => musicbrainz.refresh(target, cache),

  // Where this track would go, and how that differs from where it is.
  //
  // A file already carrying the track's own title keeps it: MusicBrainz and a
  // tagger disagree about punctuation, brackets and the odd featured artist,
  // and churning a correct name into a differently-punctuated one fixes
  // nothing and touches every file on the record.
  propose(item, metadata, root, { matchScore, pattern, putBack } = {}) {
    const build = options => {
      const proposal = musicbrainz.buildProposal(item, metadata, root, { matchScore, pattern, putBack, ...options })
      const proposedRelativePath = path.relative(root, proposal.proposedPath)
      return { proposal, proposedRelativePath, diff: diffLocation(item.relativePath, proposedRelativePath, music) }
    }

    const first = build()
    // A title that opens with dots is the one case where the parsed titles can
    // agree and the names still not: the parser reads past them.
    const dotted = first.diff.name && String(metadata.title).startsWith('.')
    if (!first.diff.trackTitle && !dotted) return first

    const current = parseTrackName(item.folderName).title
    if (!current || !sameTitle(current, metadata.title)) return first
    // Kept, then, only when that leaves nothing to rename.
    const kept = build({ keepTitle: current })
    return first.diff.trackTitle || !kept.diff.name ? { ...kept, keptTitle: current } : first
  },

  startLookups: musicbrainz.startLookups,
  stillHolds: musicbrainz.stillHolds,

  // The id is made of the other three, so without them there is none: the one it
  // had is another track's now.
  withOwnId: metadata => ({
    ...metadata,
    trackId: metadata.releaseId && metadata.track != null
      ? musicbrainz.trackIdOf(metadata.releaseId, metadata.disc, metadata.track) : null,
  }),

  mergeOverrides(item, overrides = {}) {
    const current = item.metadata ?? {}
    const { given, value, taken, facts } = editOf(music, item, overrides)
    const asNumber = text => {
      const n = Number(text)
      return Number.isInteger(n) && n > 0 ? n : null
    }

    const disc = value('disc', asNumber)
    const track = value('track', asNumber)
    const releaseId = value('releaseId')
    const { releaseGroupId, coverUrl } = facts(releaseId)
    const record = taken(releaseId)

    // How many discs the record has, which decides whether a name says which. Only
    // of a track whose disc is known: the rest would all be named for the first.
    // Naming a disc by hand says there are that many, and clearing it that there is one.
    const counted = (disc != null ? record?.discTotal : null) ?? current.discTotal ?? (disc != null ? item.album?.discTotal : null) ?? 1
    const discTotal = given('disc') && disc == null ? 1 : Math.max(disc ?? 1, counted)

    const { discAssumed, titleElsewhere, unnumbered, waits, byRelease, countedAs, ...kept } = current
    return music.withOwnId({
      ...kept,
      // Still only assumed, until somebody says.
      ...(discAssumed && !given('disc') ? { discAssumed } : {}),
      ...(titleElsewhere && !['title', 'track', 'disc', 'releaseId'].some(given) ? { titleElsewhere } : {}),
      // Cleared on purpose. Without this the number the file has is used: earlier
      // versions stored none for tracks whose number nobody had touched.
      ...((given('track') ? track == null : unnumbered) ? { unnumbered: true } : {}),
      trackId: null,
      slug: musicbrainz.slugFor(disc, discTotal, track),
      releaseId,
      releaseGroupId,
      albumArtist: value('albumArtist') ?? '',
      album: value('album') ?? '',
      year: value('year'),
      edition: value('edition'),
      disc,
      discTotal,
      track,
      trackTotal: record?.trackTotal ?? current.trackTotal ?? null,
      title: value('title') ?? '',
      artist: current.artist ?? null,
      coverUrl: coverUrl ?? musicbrainz.coverFor(releaseId),
      source: current.source ?? 'tags',
    })
  },

  // A title nobody touched stays as the file had it: `keptTitle`, from `propose`.
  rebuild(item, metadata, root, { pattern } = {}) {
    const proposal = musicbrainz.buildProposal(item, metadata, root, { pattern, keepTitle: metadata.keptTitle })
    const proposedRelativePath = path.relative(root, proposal.proposedPath)
    return { proposal, proposedRelativePath, diff: diffLocation(item.relativePath, proposedRelativePath, music) }
  },
}

module.exports = music
