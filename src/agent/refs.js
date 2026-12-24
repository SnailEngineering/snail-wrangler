const crypto = require('crypto')

// What an agent is given to name an item by, and to carry on a list with.
//
// A path will not do: it has been cleaned by the time an agent sees it, and may
// not find the item again. Nor will the row's id: SQLite gives the ids of a scan
// that is discarded to the next one, and a row stays the same when its item is
// moved. So the path goes in as well, as a hash, and is compared on every use.

const CHANGED = 'The library has changed. Find the item again.'
const REFERENCE = /^(\d{1,15})-(\d{1,15})-([0-9a-f]{12})$/
const CURSOR = /^(\d{1,15})-(\d{1,15})$/

const hashOf = relativePath => crypto.createHash('sha256').update(relativePath).digest('hex').slice(0, 12)

const referenceTo = (scanId, { id, relativePath }) => `${scanId}-${id}-${hashOf(relativePath)}`

// `{ libraryId, scanId, item }`, or a refusal.
function resolveItem(operations, reference) {
  const [, scanId, id, hash] = REFERENCE.exec(reference) ?? []
  if (!hash) throw new Error('That is not an item reference. Use one that find_items gave.')
  const found = operations.getItem(Number(scanId), Number(id))
  if (!found || hashOf(found.item.relativePath) !== hash) throw new Error(CHANGED)
  return found
}

// Where the next page starts. It is of no use for another scan's list.
const cursorAt = (scanId, offset, total) => (offset < total ? `${scanId}-${offset}` : null)

function offsetFrom(cursor, scanId) {
  if (cursor == null) return 0
  const [, of, offset] = CURSOR.exec(cursor) ?? []
  if (!offset) throw new Error('That is not a cursor. Use the next_cursor of the page before.')
  if (Number(of) !== scanId) throw new Error('The library has changed. Start the list again, without a cursor.')
  return Number(offset)
}

module.exports = { referenceTo, resolveItem, cursorAt, offsetFrom, CHANGED }
