// What a settings form says about a key a library needs, worked out apart from
// the components so it can be tested. A form is never given a key, only whose
// it is: `source` is 'own', 'shared' or null, and `shared` is
// { set, usedBy } for the key libraries of its kind hold in common.

const SAVED = 'Saved — type a new one to replace it'

const named = names => {
  const quoted = names.map(n => `“${n}”`)
  return quoted.length > 1 ? `${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}` : quoted.join('')
}

export const initialScope = source => (source === 'own' ? 'own' : 'shared')

export function credentialView({ field, source = null, shared = null, scope = initialScope(source), typed = '', adding = false }) {
  const blank = !String(typed ?? '').trim()
  if (!field.shared) {
    return { choice: false, input: true, placeholder: source ? SAVED : 'Required', hint: null, missing: blank && !source, blocked: false }
  }
  if (scope === 'own') {
    const has = source === 'own'
    return {
      choice: true, input: true, placeholder: has ? SAVED : 'Required', hint: 'Only this library uses this key.',
      missing: blank && !has, blocked: blank && !has,
    }
  }
  if (shared?.set) {
    const hint = adding ? `Uses the ${field.label} you have already saved.`
      : source === 'own' ? 'When you save, this library’s own key is forgotten and the shared one is used.'
        : shared.usedBy.length > 1 ? `Shared by ${named(shared.usedBy)}. Replacing it changes all of them.`
          : 'Shared with any other library that needs the same key.'
    return { choice: true, input: !adding, placeholder: SAVED, hint, missing: false, blocked: false }
  }
  return {
    choice: true, input: true, placeholder: source === 'own' ? SAVED : 'Required',
    hint: 'Shared with any other library that needs the same key.', missing: blank && source !== 'own', blocked: false,
  }
}

export const forgetHint = shared =>
  `Removing the shared key leaves ${named(shared.usedBy)} unable to look anything up until one is typed again. Nothing already scanned is lost.`
