// The machinery every media type's filters run through. The filters themselves
// belong to the type — what `missing_asin` means is not something the review
// screen or the item repo can know — and arrive here as a list of
// `{ id, label, help, where }`, where `where` is a SQL fragment over the `item`
// table and its `issue` rows.

// `diff` is stored as JSON and its component flags are booleans, so json_extract
// gives back 1 or 0 — and NULL for an item that has no diff at all.
const diffFlag = key => `COALESCE(json_extract(item.diff, '$.${key}'), 0)`

const quote = code => `'${String(code).replace(/'/g, "''")}'`
const anyIssue = codes =>
  `EXISTS (SELECT 1 FROM issue WHERE issue.item_id = item.id AND issue.code IN (${codes.map(quote).join(', ')}))`

// Something is wrong with it: an issue that is more than its type's `remarks`, or a
// move that would put it where it belongs, which a remark must not hide. A type with
// no remarks has an issue for everything it counts.
const needsAttention = (remarks = []) => {
  if (remarks.length === 0) return 'EXISTS (SELECT 1 FROM issue WHERE issue.item_id = item.id)'
  return `(EXISTS (SELECT 1 FROM issue WHERE issue.item_id = item.id AND issue.code NOT IN (${remarks.map(quote).join(', ')}))
    OR (item.structural = 1 AND item.proposed_rel_path IS NOT NULL))`
}

// Looked up, and nothing was found. Not one still waiting, and not one whose
// lookup failed: that says nothing about whether the provider knows it, and
// carries an issue of its own.
const NOT_IDENTIFIED = 'item.pending = 0 AND item.metadata IS NULL AND item.lookup_error IS NULL'

// Set aside by the user: never moved, and never counted as work.
const IGNORED = `COALESCE(json_extract(item.extra, '$.ignored'), 0) = 1`

const IGNORED_TAB = {
  id: 'ignored',
  label: 'Ignored',
  help: 'What you chose to leave as it is. Never moved, not counted anywhere else, and remembered across scans.',
  where: IGNORED,
}

// Whether an item is still what it was when something was suggested about it: going to
// the same place, and matched to the same thing.
const STILL_ABOUT = '(suggestion.basis IS item.proposed_rel_path AND suggestion.basis_id IS item.external_id)'

// How a suggestion stands as things are now, whatever has happened to its item since:
//
//   open       the owner can accept it
//   ignored    its item is
//   waiting    its item is still to be looked up
//   outdated   the item is no longer what it was about
//   done       the owner has done it already, without it
//   accepted, dismissed
//
// Which copies of an item there are is not in any column, so what depends on that is
// handed in, as the ids of suggestions: see `standingOf` in operations/copies.js.
const idList = ids => ids.map(Number).join(', ')
const suggestionState = ({ lapsed = [], done = [] } = {}) => `CASE
  WHEN suggestion.status <> 'open' THEN suggestion.status
  WHEN ${IGNORED} THEN 'ignored'
  WHEN item.pending = 1 THEN 'waiting'
  WHEN NOT ${STILL_ABOUT} OR suggestion.id IN (${idList(lapsed)}) THEN 'outdated'
  WHEN suggestion.kind = 'approve' AND ${diffFlag('changed')} = 0 THEN 'outdated'
  WHEN (suggestion.kind = 'approve' AND item.approved = 1) OR suggestion.id IN (${idList(done)}) THEN 'done'
  ELSE 'open' END`

// The states a suggestion can be asked for by. What the owner said no to is among them for
// as long as the same again would be answered with that, and what was accepted is not.
const SUGGESTION_STATES = ['open', 'waiting', 'ignored', 'outdated', 'done', 'dismissed']
const onRecord = ({ lapsed = [] } = {}) => `(suggestion.status = 'open'
  OR (suggestion.status = 'dismissed' AND ${STILL_ABOUT} AND suggestion.id NOT IN (${idList(lapsed)})))`

// Items with a suggestion that stands so.
function suggestedAs(state, standing) {
  if (!SUGGESTION_STATES.includes(state)) throw new Error(`A suggestion is one of: ${SUGGESTION_STATES.join(', ')}.`)
  return `EXISTS (SELECT 1 FROM suggestion WHERE suggestion.item_id = item.id AND ${onRecord(standing)} AND ${suggestionState(standing)} = '${state}')`
}

const AGENT_TAB = 'agent'
const agentTab = standing => ({
  id: AGENT_TAB,
  label: 'Agent suggestions',
  help: 'What an agent has suggested and you have not decided about. Nothing is done about one unless you accept it.',
  where: `EXISTS (SELECT 1 FROM suggestion WHERE suggestion.item_id = item.id AND suggestion.status = 'open' AND ${suggestionState(standing)} = 'open')`,
})

// An agent says it is matched to the wrong thing, and nobody has decided about that.
const DOUBTED = `EXISTS (SELECT 1 FROM suggestion WHERE suggestion.item_id = item.id AND suggestion.status = 'open'
  AND suggestion.kind = 'rematch' AND ${STILL_ABOUT})`

// A type's filters as the review screen uses them. "All" is everything found,
// ignored or not; every other tab is work, and an ignored item is not. `standing` is
// for `suggestionState`.
const forReview = (filters, standing) => [
  ...[...(filters ?? [ALL]), agentTab(standing)].map(f => (f.id === 'all' ? f : { ...f, where: `(${f.where}) AND NOT (${IGNORED})` })),
  IGNORED_TAB,
]

// Every type needs an "everything" tab, and the repo needs something safe to
// fall back on when asked for a filter that is not in the list.
const ALL = { id: 'all', label: 'All', help: 'Everything found, including what is already filed correctly.', where: '1' }

function whereFor(filters, filterId) {
  const found = (filters ?? []).find(f => f.id === filterId)
  if (found) return found.where
  return (filters ?? []).find(f => f.id === 'all')?.where ?? ALL.where
}

// The metadata fields a search looks through when the type does not say. The
// audiobook set, because they were the only type when this was written.
const DEFAULT_SEARCH_FIELDS = ['title', 'seriesName', 'authors']

// The text a search matches against: the path, the folder name, and whichever
// metadata fields the type says a person would search its items by — a series
// and an author for a book, a year and a director for a film. A field holding
// a JSON array matches as its own text, so a substring of a name still finds
// the item and the brackets around it are not something anyone types.
function searchText(fields = DEFAULT_SEARCH_FIELDS) {
  // The names come from a type's own declaration rather than from anything
  // typed, but they are being spliced into SQL, so they are held to the shape
  // a field name has.
  const safe = (fields ?? []).filter(f => /^[A-Za-z0-9_.]+$/.test(f))
  const columns = [
    'item.rel_path',
    'item.name',
    ...safe.map(f => `COALESCE(json_extract(item.metadata, '$.${f}'), '')`),
  ]
  return `lower(${columns.join(" || ' ' || ")})`
}

// LIKE treats % and _ as wildcards, so a search for "50%" or "Vol_1" would
// otherwise match far more than the user asked for.
function likePattern(query) {
  const escaped = String(query ?? '').trim().toLowerCase().replace(/[\\%_]/g, c => `\\${c}`)
  return `%${escaped}%`
}

// The filters the UI offers, without the SQL — what goes over IPC.
function describe(filters) {
  return (filters ?? []).map(({ id, label, help }) => ({ id, label, help }))
}

module.exports = { NOT_IDENTIFIED, IGNORED, AGENT_TAB, STILL_ABOUT, DOUBTED, SUGGESTION_STATES, suggestionState, onRecord, suggestedAs, forReview, whereFor, describe, diffFlag, anyIssue, needsAttention, searchText, DEFAULT_SEARCH_FIELDS, likePattern, ALL }
