// What the review screen says about an item and a scan, worked out apart from
// the components so it can be tested.

// Where one item stands, as its card says it:
//
//   ignored       the user set it aside, whatever is true of it
//   pending       its lookup has not run
//   duplicate     another copy is the one being kept
//   blocked       the kept copy, with another already where it would go
//   fixable       there is a move to approve
//   unidentified  looked up, and nothing was found, so nothing is known about
//                 whether it is filed correctly
//   unfixable     something is wrong and no move is offered, a failed lookup
//                 included
//   correct       identified, and already where it belongs. `remarks` are the
//                 issue codes its type says are a remark about the item and
//                 nothing wrong with it
export function standing(item, { canFix = false, standDown = false, blocked = false, remarks = [] } = {}) {
  if (item.ignored) return 'ignored'
  if (item.pending) return 'pending'
  if (standDown) return 'duplicate'
  if (blocked) return 'unfixable'
  if (canFix) return 'fixable'
  if (!item.metadata && !item.lookupError) return 'unidentified'
  if (item.lookupError || item.issues?.some(issue => !remarks.includes(issue.code))) return 'unfixable'
  return 'correct'
}

// What `standing` has to be told that the item alone does not say. `duplicate` is
// what `duplicateInfoFor` says of it, and `suppressed` the paths `stoodDown` gives.
export function standingInputs(item, { duplicate = null, suppressed = null } = {}) {
  return {
    canFix: !item.ignored && !!item.changed && !!item.proposedPath && !suppressed?.has(item.path),
    standDown: !!duplicate && !duplicate.isKeeper,
    // Kept, and waiting for the copy in its way: not correctly filed, whatever
    // else is or is not wrong with it.
    blocked: !!duplicate?.occupied && duplicate.isKeeper && !!item.changed,
  }
}

// The tab a scan opens on: what needs a decision, before everything that is
// already in order.
export function openingFilter(counts = {}) {
  if (counts.issues > 0) return 'issues'
  return counts.no_match > 0 ? 'no_match' : 'all'
}

const items = n => `${n.toLocaleString('en-US')} item${n === 1 ? '' : 's'}`

// The two buttons that act on everything the filter and the search match, most
// of which is not on screen. `actions` is null while the counts are for a
// filter that has just been left: a number must be what the click would do.
//
// `byOne` is a tab whose items are only approved one at a time.
export function bulkButtons(actions, { filterLabel = 'All', search = '', byOne = false } = {}) {
  const within = `in “${filterLabel}”${search ? ` matching “${search}”` : ''}, including any further down the list`
  const button = (verb, does, n) => ({
    label: n > 0 ? `${verb} all matching (${n.toLocaleString('en-US')})` : `${verb} all matching`,
    title: n > 0 ? `${does} ${items(n)} ${within}` : `Nothing to ${verb.toLowerCase()} here`,
    disabled: !(n > 0),
  })
  const approve = button('Approve', 'Approves', actions?.unselected ?? 0)
  return {
    approve: byOne ? { ...approve, title: 'What an agent suggests is decided about one at a time, on each card' } : approve,
    unapprove: button('Unapprove', 'Unapproves', actions?.selected ?? 0),
  }
}

// The one button on the review screen that leads to files being moved.
// `waiting` of the approved are still being looked up, and have nowhere to go yet.
export function fixButton(approved, waiting = 0) {
  const ready = Math.max(0, (approved ?? 0) - (waiting ?? 0))
  return { label: `Fix ${items(ready)}`, disabled: ready === 0 }
}

export const MOVES_PER_PAGE = 100

// Windows paths are found by typing either slash.
const fold = s => String(s ?? '').normalize('NFC').replace(/\\/g, '/').toLowerCase()

// One page of the moves about to be made, out of those whose current or new
// path contains `query`. `page` counts from 0 and is held inside what there is.
export function movesPage(moves, { query = '', page = 0, size = MOVES_PER_PAGE } = {}) {
  const q = fold(query).trim()
  const found = q
    ? moves.filter(m => fold(m.relativePath).includes(q) || fold(m.proposedRelativePath).includes(q))
    : moves
  const pages = Math.max(1, Math.ceil(found.length / size))
  const at = Math.min(Math.max(0, page), pages - 1)
  const rows = found.slice(at * size, (at + 1) * size)
  return { rows, total: found.length, page: at, pages, from: rows.length ? at * size + 1 : 0, to: at * size + rows.length }
}

// What the newest scan could not ask about, and what to do. Null when it asked about
// everything. `one` and `many` are what the library's items are called.
export function lookupsNotice(scan, one, many) {
  const { kept = 0, later = 0, gaveUp = false } = scan ?? {}
  if (kept + later === 0 && !gaveUp) return null
  const counted = n => `${n.toLocaleString()} ${n === 1 ? one : many}`
  const keep = (n, until = '') => `${n === 1 ? 'keeps its' : 'keep their'} earlier match${until}`
  return [
    kept > 0 && `${counted(kept)} could not be looked up and ${keep(kept)}.`,
    gaveUp && 'The provider was not answering, so this scan stopped asking.',
    later > 0 && `${counted(later)} ${later === 1 ? 'was' : 'were'} left for the next scan, since one scan asks about only so many again, and ${keep(later, ' until then')}.`,
    'Scanning again asks about the rest.',
  ].filter(Boolean).join(' ')
}

// What became of a batch of moves that was cut short, once the disk has been
// asked. Counted in items. Null when there is nothing to say.
export function interruptedNotice(found) {
  if (!found) return null
  return [movesNotice(found), undoNotice(found.undo)].filter(Boolean).join(' ') || null
}

function undoNotice(undo) {
  if (!undo) return null
  const say = (n, one, many) => (n > 0 ? [`${items(n)} ${n === 1 ? one : many}`] : [])
  const parts = [
    ...say(undo.undone, 'had been put back', 'had been put back'),
    ...say(undo.split, 'was put back without some of its companion files', 'were put back without some of their companion files'),
    ...say(undo.kept, 'had not', 'had not'),
    ...say(undo.unknown, 'could not be told either way', 'could not be told either way'),
  ]
  if (parts.length === 0) return null
  const rest = undo.kept + (undo.split ?? 0) > 0 ? ' What was not put back can still be undone in Move history.' : ''
  return `An undo in this library was cut short: ${parts.join('; ')}.${rest}`
}

function movesNotice(found) {
  const say = (n, one, many) => (n > 0 ? [`${items(n)} ${n === 1 ? one : many}`] : [])
  const parts = [
    ...say(found.moved, 'had been moved', 'had been moved'),
    ...say(found.notMoved, 'had not, and is where it was', 'had not, and are where they were'),
    ...say(found.split, 'was moved without some of its companion files', 'were moved without some of their companion files'),
    ...say(found.unknown, 'could not be told either way', 'could not be told either way'),
  ]
  if (parts.length === 0) return null
  const undo = found.moved + found.split > 0 ? ' What was moved can be undone there.' : ''
  return `A batch of moves in this library was cut short: ${parts.join('; ')}. Move history lists them.${undo}`
}

// A move's outcome in Move history. One still `planned` has either been checked
// and could not be told, or belongs to a batch that may yet be running.
const MOVE_STATUS = { moved: 'moved', undone: 'undone', failed: 'failed', skipped: 'skipped' }
export const moveStatus = ({ status, reason }) => MOVE_STATUS[status] ?? (reason ? 'not known' : 'unfinished')

// An undo that threw may have put some of the batch back before it did.
export const undoFailed = message =>
  `The undo did not finish (${String(message).replace(/\.$/, '')}). Anything already put back stays put back, and Move history shows what is left.`

// --- what agents suggest ---------------------------------------------------------
//
// An agent may call itself anything, "Snail Wrangler" as well, and give any reason. So
// its name only ever stands behind "calling itself", and neither is part of a sentence
// of the app's own that it could end or go on with.

const SUGGESTS = {
  approve: 'suggests approving this move',
  rematch: 'suggests other details for this item',
  keep_copy: 'suggests keeping this copy',
}

// Who suggests what, in three parts so that the name can be set apart. `name` is null for
// one that gave none. A quotation mark in it would end the quotation it stands in.
export function suggestionLead({ kind, agent }) {
  const name = agent ? agent.replace(/["\u201c-\u201f\u00ab\u00bb\u2039\u203a\u300c-\u300f\u301d-\u301f\uff02]/g, "'") : null
  return { before: name ? 'An agent calling itself' : 'An agent that gave no name', name, after: `${SUGGESTS[kind] ?? 'suggests something'}. Its reason:` }
}

// What the button does, not that something is accepted.
export const acceptLabel = kind => ({ approve: 'Approve this move', rematch: 'Use this match', keep_copy: 'Keep this copy' }[kind])

// What the button leaves undone, or does besides.
export const acceptNote = kind => ({
  approve: 'Nothing is moved until you press Fix.',
  rematch: 'This does not approve the move. You do that afterwards.',
  keep_copy: 'The other copies lose any approval they have. Nothing is deleted.',
}[kind])

const OUTDATED = {
  approve: 'Another move is proposed for this item now, or none, so this cannot be accepted any more.',
  rematch: 'This item is matched to something else now, or would go somewhere else, so this cannot be accepted any more.',
  keep_copy: 'The copies of this item are not the ones there were, so this cannot be accepted any more.',
}
const DONE = { approve: 'You have approved this move already.', keep_copy: 'This is the copy being kept already.' }

// Why there is nothing to accept, and null where there is. `gone` is one that is on show
// and not there any more.
export function suggestionNote({ kind, state }) {
  if (state === 'open') return null
  return {
    waiting: 'This item is still being looked up. You can accept this once that is done.',
    ignored: 'You are ignoring this item, so there is nothing to accept.',
    outdated: OUTDATED[kind],
    done: DONE[kind],
    gone: 'An agent has taken this back or put something else in its place, so there is nothing to accept here.',
  }[state] ?? 'There is nothing to accept here.'
}

// Not one the owner has done: that would be remembered as a no.
export const canDismiss = state => ['open', 'waiting', 'ignored', 'outdated'].includes(state)

// What came of accepting one, for the item as it is now: the owner can have gone back on
// it since. `stoodDown` is that another copy of it is in the way, `isKept` that it is the
// one that is kept, and `isUsed` that it still has the details that were suggested.
export function acceptedNote(kind, item, { stoodDown = false, isKept = true, isUsed = true } = {}) {
  if (kind === 'approve') return item.approved ? 'Approved. Nothing is moved until you press Fix.' : 'You approved this here. It is not approved any more.'
  if (kind === 'keep_copy') return isKept ? 'This is the copy being kept now.' : 'You chose this copy here. It is not the one being kept any more.'
  if (!isUsed) return 'You used this match here. The item has other details now.'
  if (stoodDown) return 'This match is used now, which makes this one of several copies. Nothing is approved.'
  if (!item.changed || !item.proposedPath) return 'This match is used now. There is no move to approve.'
  return item.approved
    ? 'This match is used now, and the move is approved.'
    : 'This match is used now. The move is not approved yet: look at where it would go, then approve it.'
}

export const DISMISSED = 'Dismissed. It stays so if an agent suggests the same again.'

// What a provider's record brings that the fields do not show. Null where there is none.
export function broughtNote(brings) {
  if (!brings) return null
  const list = brings.length > 1 ? `${brings.slice(0, -1).join(', ')} and ${brings.at(-1)}` : brings[0]
  return `The rest of that record comes with it${list ? `, and changes the ${list}` : ''}.`
}

// How many suggestions reading the list again would bring that it does not show. `open`
// is every one there is, and `list` what is on show: its `items`, the ids there were when
// it was `seen`, and whether there is more `before` and `after` it. On any tab but the
// agents' own, one is only of interest where its item is on show.
export function suggestionsUnseen(open, { items: shown, seen, before = false, after = false, agentTab = false }) {
  const ids = new Set(shown.flatMap(item => (item.suggestions ?? []).map(one => one.id)))
  const paths = new Set(shown.map(item => item.path))
  const [first, last] = [shown[0]?.path, shown.at(-1)?.path]
  const isElsewhere = path => (before && path < first) || (after && path > last)
  return open.filter(({ id, path, state }) => state === 'open' && !ids.has(id) &&
    (paths.has(path) || (agentTab && !seen?.has(id) && !isElsewhere(path)))).length
}

const suggestions = n => `${n.toLocaleString('en-US')} suggestion${n === 1 ? '' : 's'}`

export const unseenNote = n => ({
  text: `${suggestions(n)} from an agent ${n === 1 ? 'has' : 'have'} come in since this list was read.`,
  action: n === 1 ? 'Show it' : 'Show them',
})

// What a list that ends at `reached` has once it goes on with a `page` that was asked for
// one more than its `size`. The page's own total is no help with that: some that are on
// show may have left the list since, and are not in it.
export function grownBy({ items: found, total }, reached, size) {
  const more = found.slice(0, size)
  const end = reached + more.length
  return { items: more, total: found.length > size ? Math.max(total, end + 1) : end }
}

// Beside the bulk buttons: what they leave out, and why. Null for nothing.
export function leftOutNote(actions) {
  const n = actions?.doubted ?? 0
  if (n === 0) return null
  return {
    label: `${n.toLocaleString('en-US')} left out, doubted by an agent`,
    title: `${items(n)} ${n === 1 ? 'is' : 'are'} left out of these buttons, because an agent says ${n === 1 ? 'it is' : 'they are'} matched wrongly. Show what it suggests.`,
  }
}

// What a bulk button did, where that was less than it said. Null where it did all of it.
export function bulkOutcome(mode, taken, counted) {
  if (taken >= counted) return null
  const left = counted - taken
  return `${mode === 'clear' ? 'Unapproved' : 'Approved'} ${taken.toLocaleString('en-US')} of the ${items(counted)} counted. The other ${left === 1 ? 'one has' : `${left.toLocaleString('en-US')} have`} changed since, and ${left === 1 ? 'was' : 'were'} left alone.`
}

// The question before many are dismissed at once.
export function dismissAllQuestion(n, search = '') {
  return {
    title: `Dismiss ${suggestions(n)}?`,
    text: `${n === 1 ? 'It is the only one' : 'They are all that are'} open now${search ? ` for items matching “${search}”` : ''}. One that comes in after this question is not dismissed.`,
    label: `Dismiss ${suggestions(n)}`,
  }
}
