const path = require('path')
const audnexus = require('./audnexus')
const classifier = require('./classifier')
const detect = require('./detect')
const { names, parseBookFolder } = require('./folder-name')
const { computeIssues } = require('./issues')
const { ASIN_BODY, extractAsin, sameAsin, keepingAsin } = require('./asin')
const { FILTERS, NOT_BULK } = require('./filters')
const { TOKENS, TEMPLATES, DEFAULT_PATTERN } = require('./layout')
const { authorFolder } = require('./names')
const { shortTitle, acceptableTitles, cutOf, sameTitle } = require('./title')
const { diffLocation } = require('../../structure')
const { parse } = require('../../templates')
const { sanitizeSegment } = require('../../paths')
const { editOf } = require('../edit')

// The audiobook media type. Everything Audible-shaped lives in this directory;
// the core asks through this object and never reaches past it.

// Audible's catalog is region-scoped: Audnexus answers 404 REGION_UNAVAILABLE
// for a book not sold in the store it is asked about, including titles that are
// perfectly ordinary elsewhere. Without a way to say which store a library came
// from, those books simply never resolve.
const AUDIBLE_REGIONS = [
  { value: 'us', label: 'United States' },
  { value: 'uk', label: 'United Kingdom' },
  { value: 'ca', label: 'Canada' },
  { value: 'au', label: 'Australia' },
  { value: 'de', label: 'Germany' },
  { value: 'fr', label: 'France' },
  { value: 'es', label: 'Spain' },
  { value: 'it', label: 'Italy' },
  { value: 'in', label: 'India' },
  { value: 'jp', label: 'Japan' },
  { value: 'br', label: 'Brazil' },
]

// What a title is judged by beside the record: the one the folder has, and whether
// the layout has room for the number of the book.
const givenFor = (item, pattern) => ({
  name: parseBookFolder(item.folderName).title,
  numbered: parse(pattern || DEFAULT_PATTERN).flat().some(node => node.name === 'position'),
})

// The title an edit of something else must leave as it is: one that could have been
// cut, or was, for what the series or the folder's name said. Spelt as the folder is.
const settledTitle = (metadata, title) => (cutOf(metadata) ? sanitizeSegment(title) : null)

const audiobooks = {
  id: 'audiobooks',
  label: 'Audiobooks',
  // The uppercase line across the top of the home card: whose conventions this
  // library is being tidied into.
  kind: 'AudioBookshelf',
  service: 'Audible metadata',
  status: 'ready',
  // What one item is called, for the first card metric.
  unit: 'Books',
  // The fourth card metric — the one that differs per type.
  metric: { id: 'cachedLookups', label: 'Cached lookups' },
  provider: 'audnexus',
  // What this provider's id is called, and which metadata field holds it, for
  // the parts of the UI that mention it.
  idLabel: 'Audible ID',
  idField: 'asin',
  icon: '<path d="M9 27v-3a15 15 0 0 1 30 0v3M9 27h5a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H12a3 3 0 0 1-3-3v-10ZM39 27h-5a3 3 0 0 0-3 3v7a3 3 0 0 0 3 3h2a3 3 0 0 0 3-3V27Z"/>',

  // What the add-library flow and the settings screen ask for. A field marked
  // `credential` being empty is what "not configured" means.
  settings: [
    {
      id: 'region',
      label: 'Audible region',
      type: 'select',
      options: AUDIBLE_REGIONS,
      default: 'us',
      help: 'Where your books were bought. Lookups for titles sold only in another store come back empty.',
    },
  ],

  // What each level of the path means. The last role is the item folder; the
  // ones before it are its containers, outermost first.
  roles: [
    { id: 'author', label: 'author folder' },
    { id: 'series', label: 'series folder' },
    { id: 'book', label: 'book folder' },
  ],
  // How the item folder's own name is read and compared.
  names,

  // What the review card shows in each of its three slots, by metadata field.
  // The card renders a film without being changed because it reads this rather
  // than reaching for `seriesName`.
  card: {
    placeholder: '📚',
    pill: 'seriesName',
    pillDetail: { field: 'seriesPosition', prefix: '#' },
    byline: 'authors.0',
  },

  // The edit drawer's form. `from` is the metadata field the value starts at
  // when it differs from the field's own name; `requires` is a field that has
  // to be filled in for this one to mean anything. `known` is where the scan has
  // it, for an item nothing was found for; `kept` is what the item holds on to where
  // its record says otherwise, and `recordLabel` what the record's own is called.
  editFields: [
    { id: 'author', label: 'Author', from: 'authors.0' },
    { id: 'title', label: 'Title', required: true, known: 'nameTitle' },
    { id: 'seriesName', label: 'Series', placeholder: '(none)' },
    {
      id: 'seriesPosition', label: 'Series #', placeholder: '(none)',
      pattern: '^\\d+(\\.\\d+)?(-\\d+(\\.\\d+)?)?$', patternHelp: 'Must be a number, e.g. 1 or 2.5, or 1-3 for a set',
      requires: 'seriesName', requiresHelp: 'Needed for a numbered item',
    },
    {
      id: 'asin', label: 'ASIN', placeholder: '(none)', known: 'asin', kept: 'folderAsin', recordLabel: 'Matched record',
      // Both B-prefixed and numeric (ISBN-style) Audible IDs are valid.
      pattern: `^${ASIN_BODY}$`, patternHelp: 'Looks like B003P2WO5E or 1478948000',
    },
  ],
  // What a picked record is known by, and what comes with it that the form does
  // not show.
  // `beside` is what of that is worth a word where the record is somebody else's idea.
  record: {
    id: 'asin', facts: ['title', 'authors', 'subtitle', 'narrators', 'coverUrl'],
    beside: [{ fact: 'subtitle', label: 'subtitle' }, { fact: 'narrators', label: 'narrators' }, { fact: 'authors', label: 'co-authors', after: 1 }],
  },
  // Which edit field a search starts from, and which narrows it.
  searchFrom: 'title',
  searchWith: 'author',

  // What identifies one book when no Audible ID is known, for duplicate
  // grouping, and which metadata a person would search their library by.
  dupeFields: ['authors.0', 'title'],
  // Two folders with ASINs of their own are two editions, though one record was found for
  // both. One with none could be a copy of any. See `partedByOwn`.
  dupeOwn({ name, metadata, edited }) {
    const asin = extractAsin(name)
    const { folderAsin, asinGiven, asin: matched } = keepingAsin({ asin, edited }, metadata) ?? {}
    const its = asinGiven || (asin && sameAsin(asin, matched))
    return { ownId: folderAsin ?? (its ? matched : null), swapped: !!folderAsin }
  },
  searchFields: ['title', 'seriesName', 'authors'],
  // What the search box says it looks through, in the words of the card.
  searchHint: 'title, series, author',

  capabilities: {
    // What this type moves. Audiobooks move whole folders and never touch a
    // file inside one: AudioBookshelf re-identifies moved folders by content
    // hash, so renaming their contents breaks re-identification.
    moves: 'folder',
    // Phase 7's hard guard, enforced in preflight and the executor.
    renamesFiles: false,
  },

  // The review screen's tabs, as SQL fragments over the `item` table. One
  // fragment answers both a tab's count and its list, so the two cannot
  // disagree.
  filters: FILTERS,

  // Approvable one at a time, never swept up by a bulk action.
  neverBulk: ['different_edition', 'another_book'],
  notBulk: NOT_BULK,

  // The layout presets a library of this type can be pointed at, and the
  // tokens a hand-written pattern may use. `templates[0]` is what a library
  // that has never chosen gets.
  templates: TEMPLATES,
  tokens: TOKENS,

  // --- behaviour ----------------------------------------------------------

  detectItem: detect.detectItem,
  looksLikeItemFolder: detect.looksLikeItemFolder,
  discOf: detect.discOf,

  // The fields this type reads off a folder name — the same shape
  // `detectItem` puts on a freshly scanned item, so an item rebuilt from its
  // stored row carries them too. The core merges them without knowing that
  // `asin` is what an Audible ID is called.
  fieldsFromName: detect.fieldsFromName,

  // How this type recognises the same item across two scans, so a rescan does
  // not re-fetch a book it already resolved.
  identityOf: item => item.asin ?? null,

  // Which field of this provider's metadata is the id stored in
  // `item.external_id`.
  externalIdOf: metadata => metadata?.folderAsin ?? metadata?.asin ?? null,

  // The scan facts this type keeps that have no column of their own.
  extraFor: item => ({
    ...(item.notInAuthorFolder ? { notInAuthorFolder: true } : {}),
    ...(item.multiDisc ? { multiDisc: true, discCount: item.discCount ?? null } : {}),
    // Scanned by a version that holds the title against the ASIN. See `NOT_BULK`.
    titleHeld: true,
  }),

  classifyAll: classifier.classifyAll,
  computeIssues,

  // A match with another ASIN than the folder's is asked for again: the library may be
  // set to a store that sells it by now, or the record be there.
  stillHolds: (item, metadata) => !metadata.folderAsin,

  // Why a move that was approved may not be made, for one an earlier version proposed:
  // it would give the folder the ASIN of what it was matched to.
  outdated: item => (keepingAsin(item, item.metadata) === item.metadata ? null
    : 'it was matched to another Audible ID than the one in its name, by an earlier version that would have renamed it to that — re-scan before moving this'),

  identify: (item, cache, options) => audnexus.fetchMetadata(item, cache, options),
  search: (title, author, options) => audnexus.searchTitleMulti(title, author, options),
  fetchById: (id, options) => audnexus.fetchOneByAsin(id, options),

  // Re-fetch one id and write it back to the cache. Used to refresh entries
  // that were served stale, after the visible pass is done.
  // Or what was found by a title, as `{ title, author }`.
  async refreshById(id, cache, { region } = {}) {
    if (typeof id === 'object') return audnexus.refreshTitle(id, cache, region)
    const res = await audnexus.fetchByAsin(id, region)
    if (res.data) {
      cache.setById(id, { metadata: audnexus.normalize(res.data) })
      return true
    }
    // A region miss is a property of the configured region, not of the book,
    // so it is not written as a permanent negative. A network error leaves the
    // stale entry in place to be retried later.
    if (res.notFound && res.reason !== 'region_unavailable') {
      audnexus.rememberMiss(cache, id, region, res.reason)
    }
    return false
  },

  // Where this item would go, and how that differs from where it is.
  //
  // Both the short title and the full official one are legitimate names. If the
  // folder already uses either, keep what it has rather than renaming it to the
  // other — the job is fixing bad names, not churning good ones. "The Lion: Son
  // of the Forest" should not become "The Lion".
  propose(item, found, root, { matchScore, pattern } = {}) {
    const metadata = keepingAsin(item, found)
    const given = givenFor(item, pattern)
    const build = title => {
      const proposal = audnexus.buildProposal(item, metadata, root, { matchScore, pattern, keepTitle: title, keepAuthor: authorFolder(item, metadata.authors?.[0]) })
      const proposedRelativePath = path.relative(root, proposal.proposedPath)
      return { proposal, proposedRelativePath, diff: diffLocation(item.relativePath, proposedRelativePath, audiobooks) }
    }

    const title = shortTitle(metadata, given)
    const first = build(title)
    if (!first.diff.title) return { ...first, keptTitle: settledTitle(metadata, title) }

    const current = given.name
    const accepted = acceptableTitles(metadata, given).some(t => sameTitle(t, current))
    return accepted ? { ...build(current), keptTitle: current } : { ...first, keptTitle: settledTitle(metadata, title) }
  },

  // What the edit drawer's fields mean, laid over whatever the item already
  // has. The drawer's inputs are this type's — an ASIN, a series position — so
  // reading them is this type's job too.
  mergeOverrides(edited, overrides = {}) {
    const item = { ...edited, metadata: keepingAsin(edited, edited.metadata) }
    const current = item.metadata ?? {}
    const { given, value, taken, facts } = editOf(audiobooks, item, overrides)
    // Whoever gives the ASIN, typed or with a record, has said which edition it is. An
    // edit of anything else has not.
    const { folderAsin } = given('asin') ? {} : current
    const asin = folderAsin ? current.asin : value('asin')
    const { narrators, coverUrl } = facts(asin)

    // Which part of a title is its subtitle is said of that title, whatever the id
    // is. One typed by hand has none.
    const title = value('title') ?? ''
    const { record } = overrides
    const its = title === current.title ? current.subtitle ?? null : null
    const subtitle = record && title === record.title ? record.subtitle ?? its : its

    // One typed by hand is used as it was typed, for as long as nobody changes it.
    const { titleTyped: _, folderAsin: _a, asinGiven: _g, authorKept, ...kept } = current
    const typed = given('title') ? !(record && title === record.title) : !!current.titleTyped

    // The form has the first author only. The others stay with the book.
    const authors = taken(asin)?.authors ?? current.authors ?? []
    const author = given('author') ? value('author') : authors[0]
    const seriesName = value('seriesName')
    return {
      ...kept,
      asin,
      ...(folderAsin ? { folderAsin } : {}),
      ...(given('asin') || current.asinGiven ? { asinGiven: true } : {}),
      title,
      ...(typed ? { titleTyped: true } : {}),
      // Nobody said how the author is spelt, so the folder goes on saying it.
      ...(!given('author') && (authorKept || !edited.edited) ? { authorKept: true } : {}),
      subtitle,
      authors: author ? [author, ...authors.slice(1).filter(other => other !== author)] : [],
      narrators: narrators ?? [],
      seriesName,
      // A number in a series that was taken away is a number of nothing.
      seriesPosition: given('seriesName') && !seriesName ? null : value('seriesPosition'),
      coverUrl,
    }
  },

  // The edit drawer's version: a hand-entered match is an explicit
  // instruction, so no title is kept back from it. One nobody touched stays as the
  // folder had it: `keptTitle`, from `propose`.
  rebuild(item, metadata, root, { pattern } = {}) {
    const title = metadata.keptTitle || shortTitle(metadata, givenFor(item, pattern))
    const proposal = audnexus.buildProposal(item, metadata, root, {
      pattern, keepTitle: title, keepAuthor: metadata.authorKept ? authorFolder(item, metadata.authors?.[0]) : null,
    })
    const proposedRelativePath = path.relative(root, proposal.proposedPath)
    return {
      proposal, proposedRelativePath, diff: diffLocation(item.relativePath, proposedRelativePath, audiobooks),
      keptTitle: metadata.keptTitle ?? settledTitle(metadata, title),
    }
  },
}

module.exports = audiobooks
