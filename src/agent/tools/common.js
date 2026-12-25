const { MAX_RESULT } = require('../shape')
const { valueAt } = require('../../shared/fields.mjs')

// What more than one of the tools gives or takes.

// What a list may take up, leaving room for what goes round it.
const LIST_ROOM = MAX_RESULT - 1024

const LIBRARY_ID = { type: 'integer', minimum: 1, description: 'An id list_libraries gave.' }
const ITEM = { type: 'string', maxLength: 60, description: 'A reference find_items gave.' }

const closed = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false })

function libraryIn(operations, id) {
  const library = operations.listLibraries().find(l => l.id === id)
  if (!library) throw new Error('There is no such library. Use list_libraries.')
  return library
}

// What a scan could not ask its provider about, which the review screen says as well.
const LOOKUPS = 'lookups_left says what the scan could not ask the provider about: kept_earlier_match items whose lookup failed and that keep the match they had, left_for_next_scan items put off because one scan asks about only so many again, and whether it stopped_asking since the provider was not answering. Scanning again asks about the rest.'
const lookupsLeft = ({ kept, later, gaveUp }) => ({ kept_earlier_match: kept ?? 0, left_for_next_scan: later ?? 0, stopped_asking: !!gaveUp })

// How sure a match is, to three places and never rounded up: 0.8996 is under 0.9
// wherever it is counted, so it must not be shown as 0.9. A limit is held to what is
// shown, too. For `shown(n) >= limit` that is `n >= upTo(limit)`.
const round = n => Math.round(n * 1000) / 1000
const shown = n => (round(n) > n ? round(round(n) - 0.001) : round(n))
const upTo = n => (shown(n) < n ? round(shown(n) + 0.001) : shown(n))
const justOver = n => round(shown(n) + 0.001)

// What a move would put right, in the type's words.
const fixedBy = (diff, type) => type.diffOrder.filter(key => diff[key] && type.diffLabels[key]).map(key => type.diffLabels[key])

// A provider's record, in the three slots its card has.
function matchOf(metadata, { card, idField }, shape) {
  if (!metadata) return null
  const at = field => shape.value(valueAt(metadata, field))
  const detail = at(card?.pill)
  const more = at(card?.pillDetail?.field)
  return {
    title: at(card?.title ?? 'title'),
    detail: detail != null && more != null ? shape.text(`${detail} ${card.pillDetail.prefix ?? ''}${more}`) : detail,
    by: at(card?.byline),
    provider_id: at(idField),
  }
}

// Under the names the edit drawer has for them.
const fieldsOf = (metadata, editFields, shape) =>
  Object.fromEntries(editFields.map(field => [field.id, shape.value(valueAt(metadata, field.from ?? field.id))]))

module.exports = { LOOKUPS, lookupsLeft, LIST_ROOM, LIBRARY_ID, ITEM, closed, libraryIn, shown, upTo, justOver, fixedBy, matchOf, fieldsOf }
