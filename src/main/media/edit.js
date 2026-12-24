const { standing } = require('../../shared/fields.mjs')

// Reading a hand edit, for every type's `mergeOverrides`. An edit holds what was
// changed and nothing else, so each field is either given or left as it stands.

const blank = value => (value === '' ? null : value)
const same = (a, b) => String(a ?? '') === String(b ?? '')

// Which record what is said beside the form is of. An id that was cleared is
// remembered for that, so that another typed later is known for another.
const ownerOf = (type, metadata) => metadata[type.record.id] ?? metadata.factsOf ?? null

// What is noted on a merged record beside the type's own fields.
//
//   keptTitle    the title the item's name has, where nobody touched it
//   factsOf      the id it had, where that was cleared
//   unconfirmed  nothing was sure of the item before, and no record was picked. A
//                field typed says nothing of the rest, an id no more than any other.
function noted(type, item, overrides, merged, { keptTitle, safe }) {
  const current = item.metadata ?? {}
  const { keptTitle: _k, factsOf: _f, unconfirmed: _u, ...out } = merged
  const { id } = type.record
  const owner = ownerOf(type, current)
  const picked = !!overrides.record && same(overrides.record[id], out[id])
  if (keptTitle) out.keptTitle = keptTitle
  if (!out[id] && owner && !overrides.record) out.factsOf = owner
  if (!picked && !(item.confidence >= safe)) out.unconfirmed = true
  return out
}

// How sure an edited item is, which is never surer than it was for being typed in.
const UNCONFIRMED = 0.5
const editedConfidence = (metadata, confidence) => (metadata.unconfirmed ? Math.min(confidence, UNCONFIRMED) : confidence)

function editOf(type, item, overrides) {
  const current = item.metadata ?? {}
  const { id: key, facts } = type.record
  const { record } = overrides

  const as = id => standing(item, type.editFields.find(field => field.id === id))
  const given = id => overrides[id] !== undefined
  const value = (id, read = blank) => (given(id) ? read(overrides[id]) : as(id))

  // The record that was picked, if `id` is still its. One typed over since is not.
  const taken = id => (record && same(record[key], id) ? record : null)

  // What the item's record says beside the form, given the id it has now. What was
  // said of one record is not kept for another. The one it had, picked again, may
  // say less in a search than it did when it was fetched.
  function factsFor(id) {
    const from = taken(id)
    const owner = ownerOf(type, current)
    const its = same(owner, id)
    const another = !its && (!!record || (!!owner && !!id))
    const said = value => value != null && !(Array.isArray(value) && value.length === 0)
    return Object.fromEntries(facts.map(fact => {
      if (from && (said(from[fact]) || !its)) return [fact, from[fact] ?? null]
      return [fact, another ? null : current[fact] ?? null]
    }))
  }

  return { given, value, standing: as, taken, facts: factsFor }
}

module.exports = { editOf, noted, editedConfidence }
