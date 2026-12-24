const crypto = require('crypto')

// What an agent is given to name an item by, and to carry on a list with.
//
// A path will not do: it has been cleaned by the time an agent sees it, and may
// not find the item again. Nor will ids: SQLite gives those of a scan that is
// discarded, or of a library that is removed, to the next one, and a row stays the
// same when its item is moved. So when the scan began and the path go in as well,
// as a hash, and are compared on every use.
//
// `scan` is what `getScan` answers.

const CHANGED = 'The library has changed. Find the item again.'
const START_AGAIN = 'The library has changed. Start the list again, without a cursor.'
const NOT_A_CURSOR = 'That is not a cursor. Use the next_cursor of the page before.'
const REFERENCE = /^(\d{1,15})-(\d{1,15})-([0-9a-f]{12})$/
const CURSOR = /^(\d{1,15})-([0-9a-f]{12})$/

const hashOf = (scan, text) => crypto.createHash('sha256').update(`${scan.scannedAt}\0${text}`).digest('hex').slice(0, 12)

const referenceTo = (scan, { id, relativePath }) => `${scan.scanId}-${id}-${hashOf(scan, relativePath)}`

// `{ scan, item }` while the reference is still good, or null.
function lookUp(operations, reference) {
  const [, scanId, id, hash] = REFERENCE.exec(reference)
  const found = operations.getItem(Number(scanId), Number(id))
  if (!found) return null
  const scan = operations.getScan(found.libraryId)
  return hashOf(scan, found.item.relativePath) === hash ? { scan, item: found.item } : null
}

// The item, and the scan it is in, or a refusal.
function resolveItem(operations, reference) {
  if (!REFERENCE.test(reference)) throw new Error('That is not an item reference. Use one that find_items gave.')
  const found = lookUp(operations, reference)
  if (!found) throw new Error(CHANGED)
  return found
}

// A list is carried on after the last row it gave, not so many rows in: a lookup
// that is done between two pages can take a row out of the ones already given,
// and every one after it would move up into a page that has been read.
//
// Items come out of the database by path, so their cursor is the last one's
// reference, and what is wanted is the path to go on from.
function pathAfter(operations, cursor, scan) {
  if (cursor == null) return null
  if (!REFERENCE.test(cursor)) throw new Error(NOT_A_CURSOR)
  const found = lookUp(operations, cursor)
  if (found?.scan.scanId !== scan.scanId) throw new Error(START_AGAIN)
  return found.item.relativePath
}

// The other lists are at hand in full, in the order of `keyOf`.
const cursorAt = (scan, key) => `${scan.scanId}-${hashOf(scan, key)}`

function indexAfter(rows, keyOf, cursor, scan) {
  if (cursor == null) return 0
  if (!CURSOR.test(cursor)) throw new Error(NOT_A_CURSOR)
  // The last, so that two rows the same cannot be gone round for ever.
  const at = rows.findLastIndex(row => cursorAt(scan, keyOf(row)) === cursor)
  if (at < 0) throw new Error(START_AGAIN)
  return at + 1
}

module.exports = { REFERENCE, referenceTo, resolveItem, pathAfter, cursorAt, indexAfter, CHANGED }
