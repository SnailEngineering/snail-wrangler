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

// What a type's edit fields start at for a record, as text: an item's own, or one
// picked from the provider.
export function fieldsFrom(metadata, editFields, fallbackTitle = '') {
  const out = {}
  for (const field of editFields) {
    const found = valueAt(metadata, field.from ?? field.id)
    out[field.id] = String(found ?? (field.required && fallbackTitle ? fallbackTitle : '') ?? '')
  }
  return out
}

// A field is wrong when it does not match the shape the type declared, or when
// it has been filled in without the field it depends on — a series number
// means nothing without a series.
export function validate(values, editFields) {
  const errors = {}
  for (const field of editFields) {
    const value = String(values[field.id] ?? '').trim()

    if (field.required && !value) {
      errors[field.id] = 'Required'
      continue
    }
    if (value && field.pattern && !new RegExp(field.pattern, 'i').test(value)) {
      errors[field.id] = field.patternHelp ?? 'Not a valid value'
      continue
    }
    if (value && field.requires && !String(values[field.requires] ?? '').trim()) {
      errors[field.requires] = field.requiresHelp ?? 'Needed for this'
    }
  }
  return errors
}
