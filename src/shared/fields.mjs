// Read one value out of a metadata record by a dotted path — `authors.0`.
//
// A media type says which of its fields fills a slot on the card, identifies a
// duplicate or seeds an edit field; this is what turns that name into a value
// without the renderer knowing what any of them mean.
export function valueAt(obj, path) {
  if (!path) return null
  const found = String(path).split('.').reduce((o, k) => (o == null ? o : o[k]), obj)
  return found ?? null
}

// What a record says for each of a type's edit fields, as text.
export function fieldsFrom(metadata, editFields) {
  return Object.fromEntries(editFields.map(field =>
    [field.id, String(valueAt(metadata, field.from ?? field.id) ?? '')]))
}

// What an edit field holds for an item as things are. Its metadata has the last
// word, and an empty value there is an answer: an edition somebody cleared stays
// cleared. Only what it does not mention at all is `known` from the scan, unless that
// says it only `guessed`. What the
// item has kept in spite of its record is `kept`.
export function standing(item, field) {
  const kept = field.kept && valueAt(item.metadata, field.kept)
  if (kept) return kept
  const path = field.from ?? field.id
  const said = item.metadata?.[path.split('.')[0]] !== undefined
  if (said) return valueAt(item.metadata, path)
  return field.guessed && valueAt(item, field.guessed) ? null : valueAt(item, field.known)
}

// What the item's record says of a field that the item keeps a value of its own for, or
// null where the form agrees with it. Another record that was picked is not that one.
export function recordNote(item, field, value, picked = null) {
  if (picked || !field.recordLabel || !valueAt(item.metadata, field.kept)) return null
  const said = valueAt(item.metadata, field.from ?? field.id)
  const same = String(said ?? '').toLowerCase() === String(value ?? '').trim().toLowerCase()
  return said && !same ? `${field.recordLabel}: ${said}` : null
}

// The edit form as it opens on an item.
export function startOf(item, editFields) {
  return Object.fromEntries(editFields.map(field => [field.id, String(standing(item, field) ?? '')]))
}

// The fields of a form that are not as they were. An edit is these and no others:
// one that was cleared is among them, as an empty text, and one nobody touched is not.
export function changedFrom(start, values) {
  return Object.fromEntries(Object.entries(values)
    .map(([id, value]) => [id, String(value ?? '').trim()])
    .filter(([id, value]) => value !== String(start[id] ?? '').trim()))
}

// What taking a provider's record for an item changes. `fields` is what goes in the
// form: every field a record can supply, blank where it says there is nothing. What
// it cannot supply (`ofItem`) stays as it is. `record` is the rest of it, a cover
// say, under the id it belongs to.
export function pickedFrom(record, item, { editFields, record: { id, facts } }) {
  const same = record[id] != null && String(record[id]) === String(item.metadata?.[id] ?? '')
  const stated = editFields.filter(field => !field.ofItem)
  const fields = fieldsFrom(record, stated)
  for (const field of stated) {
    if (fields[field.id]) continue
    // A blank that says nothing, where it is the record the item already has.
    if (field.sparse && same) fields[field.id] = String(standing(item, field) ?? '')
    if (field.orKnown) fields[field.id] = String(valueAt(item, field.known) ?? '')
  }
  return { fields, record: Object.fromEntries([id, ...facts].map(key => [key, record[key] ?? null])) }
}

// The edit a form amounts to: what was picked, if anything was, and on top of it
// whatever was typed.
export function editFrom(start, values, picked = null) {
  if (!picked) return changedFrom(start, values)
  return { ...picked.fields, record: picked.record, ...changedFrom({ ...start, ...picked.fields }, values) }
}

// A field is wrong when it does not match the shape the type declared, or when
// it has been filled in without the field it depends on — a series number
// means nothing without a series. Given what the form opened on, only what was
// changed since is held to that: a number nobody touched is no reason to refuse an
// edit of something else, and goes with its series when that is cleared.
export function validate(values, editFields, start = null) {
  const errors = {}
  const text = (from, id) => String(from[id] ?? '').trim()
  for (const field of editFields) {
    const value = text(values, field.id)

    if (field.required && !value) {
      errors[field.id] = 'Required'
      continue
    }
    if (!value || (start && value === text(start, field.id))) continue
    if (field.pattern && !new RegExp(field.pattern, 'i').test(value)) {
      errors[field.id] = field.patternHelp ?? 'Not a valid value'
      continue
    }
    if (field.requires && !text(values, field.requires)) {
      errors[field.requires] = field.requiresHelp ?? 'Needed for this'
    }
  }
  return errors
}
