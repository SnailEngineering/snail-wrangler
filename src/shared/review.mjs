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
export function bulkButtons(actions, { filterLabel = 'All', search = '' } = {}) {
  const within = `in “${filterLabel}”${search ? ` matching “${search}”` : ''}, including any further down the list`
  const button = (verb, does, n) => ({
    label: n > 0 ? `${verb} all matching (${n.toLocaleString('en-US')})` : `${verb} all matching`,
    title: n > 0 ? `${does} ${items(n)} ${within}` : `Nothing to ${verb.toLowerCase()} here`,
    disabled: !(n > 0),
  })
  return {
    approve: button('Approve', 'Approves', actions?.unselected ?? 0),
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
