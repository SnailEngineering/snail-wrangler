const { resolveItem } = require('../refs')
const { startOf } = require('../../shared/fields.mjs')
const { closed, matchOf, fieldsOf } = require('./common')

// What an agent would have an item be instead. Previewing it and suggesting it both come
// by it here, so that what is previewed is what the owner would be shown.
function createCorrections(operations, limits) {
  // One request to a library's provider, or a refusal.
  async function lookUp(type, ask) {
    if (type.notForAgents) throw new Error(type.notForAgents)
    const answer = await limits.search(ask)
    if (answer.error) throw new Error(`The lookup failed: ${answer.error}`)
    return answer
  }

  // What a record says for itself, whichever item it is taken for.
  const stated = type => type.editFields.filter(field => !field.ofItem)
  // `by` is what narrows a search, since a card's byline is about the item: the
  // album, for a track, which is what an album is called and not who it is by.
  function recordOf(metadata, type, shape) {
    const fields = fieldsOf(metadata, stated(type), shape)
    return { ...matchOf(metadata, type, shape), by: fields[type.searchWith] ?? null, fields }
  }

  // The provider's record with that id. One the app has only just fetched is not asked for
  // again, and counts for nothing: a preview, and then a suggestion for each of an album.
  async function fetched(type, libraryId, id) {
    if (type.notForAgents) throw new Error(type.notForAgents)
    const { pattern, patternHelp } = type.editFields.find(field => field.id === type.idField) ?? {}
    if (pattern && !new RegExp(pattern, 'i').test(id)) throw new Error(`That is not an id this provider has. ${patternHelp ?? ''}`.trim())
    const held = operations.heldRecord({ libraryId, id })
    if (held) return held
    const { metadata } = await lookUp(type, () => operations.fetchMetadataById({ libraryId, id }))
    if (!metadata) throw new Error('The provider has nothing with that id.')
    return metadata
  }

  const editFields = [...new Map(operations.getMediaTypes().flatMap(type => type.editFields).map(field => [field.id, field])).values()]
  const GIVEN = {
    fields: {
      ...closed(Object.fromEntries(editFields.map(({ id }) => [id, { type: 'string', maxLength: 300 }]))),
      minProperties: 1,
      description: 'Only what is to be different, by the names explain_item has under match.fields. An empty text clears a field.',
    },
    provider_id: { type: 'string', minLength: 1, maxLength: 60, description: 'An id search_provider gave: the item becomes that record, as if the owner had picked it. With fields as well, those are used in place of what the record says.' },
  }

  // The item, and `correction`: what to hand to the operations. A record goes by its id
  // only, and they take it from what the app fetched itself.
  async function correctionOf(reference, { fields, provider_id: providerId }) {
    if (fields == null && providerId == null) throw new Error('Give fields, provider_id or both.')
    const { scan: { libraryId } } = resolveItem(operations, reference)
    const type = operations.getMediaType(libraryId)
    const record = providerId == null ? null : await fetched(type, libraryId, providerId)

    // Again, since the provider may have taken its time.
    const { scan, item } = resolveItem(operations, reference)
    return { scan, item, type, record, now: startOf(item, type.editFields), correction: { fields, providerId } }
  }

  return { lookUp, recordOf, correctionOf, GIVEN }
}

module.exports = { createCorrections }
