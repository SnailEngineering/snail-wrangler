import { startOf, changedFrom, pickedFrom, validate } from './fields.mjs'

// What somebody other than the owner would have an item's fields be. The owner is shown
// it and agrees to it, so what it says has to be all there is to it.

const MOST_FIELD = 300

// What is not seen, or turns the text around it round, so that it does not read as what
// it is. A blank Braille cell, the mark for a missing object and private characters too.
//
// What joins letters or keeps them apart is part of how some scripts are written, and
// what joins emoji or says how one is drawn is part of those. Anywhere else it is unseen.
// Letters of two scripts that look alike are not told apart.
const JOINING = ['Arab', 'Syrc', 'Mand', 'Mong', 'Nkoo', 'Deva', 'Beng', 'Guru', 'Gujr', 'Orya', 'Taml', 'Telu', 'Knda', 'Mlym', 'Sinh', 'Khmr', 'Mymr', 'Tibt']
  .map(script => `\\p{scx=${script}}`).join('')
const DRAWN = '\\p{Extended_Pictographic}\\p{Emoji_Modifier}'
const FITTING = [
  `(?<=[${JOINING}])[\\u200c\\u200d](?=[${JOINING}])`,
  `(?<=[${DRAWN}]\\ufe0f?)\\u200d(?=[${DRAWN}])`,
  '(?<=\\p{Extended_Pictographic})[\\ufe0e\\ufe0f]',
  '(?<=[0-9#*])\\ufe0f(?=\\u20e3)',
].join('|')
const UNSEEN = `(?!${FITTING})[\\p{Cc}\\p{Cs}\\p{Co}\\p{Zl}\\p{Zp}\\p{Cf}\\p{Default_Ignorable_Code_Point}\\u2800\\ufffc]`
const hasUnseen = text => new RegExp(UNSEEN, 'u').test(text)
const spaced = text => text.normalize('NFC').replace(/[\s\u0085]+/gu, ' ').trim()
export const plain = text => spaced(spaced(text).replace(new RegExp(UNSEEN, 'gu'), ''))
// What there is to see of a text. Two that are the same in this are the same to the owner.
export const looks = text => spaced(text.replace(/\p{Default_Ignorable_Code_Point}/gu, ''))

// `at` is the fields it is about.
const wrongIn = (at, why) => Object.assign(new Error(why), { at })

function assertFields(editFields, fields) {
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('Say which fields would be different, and what they would be.')
  const known = editFields.map(field => field.id)
  for (const [id, value] of Object.entries(fields)) {
    if (!known.includes(id)) throw new Error(`There is no such field here. There are: ${known.join(', ')}.`)
    if (typeof value !== 'string' || value.length > MOST_FIELD) throw wrongIn([id], `${id} has to be text of at most ${MOST_FIELD} characters.`)
    if (hasUnseen(value)) throw wrongIn([id], `${id} has characters in it that cannot be seen.`)
  }
}

// Those of `fields` that would be different, each as it would be typed in the edit drawer
// and held to what that lets through.
export function correctedFields(item, editFields, fields) {
  assertFields(editFields, fields)
  const now = startOf(item, editFields)
  // One that would look as it does is not a change that anybody could see.
  const changed = changedFrom(now, Object.fromEntries(Object.entries(fields)
    .map(([id, value]) => [id, spaced(value)]).filter(([id, value]) => looks(value) !== looks(now[id]))))
  const wrong = validate({ ...now, ...changed }, editFields, now)
  const complaints = Object.entries(wrong).map(([id, why]) => `${editFields.find(field => field.id === id).label}: ${why}`)
  if (complaints.length > 0) throw wrongIn(Object.keys(wrong), `That cannot be used. ${complaints.join('. ')}.`)
  // In the form's own order, so that the same edit is always written the same.
  return Object.fromEntries(editFields.map(field => field.id).filter(id => Object.hasOwn(changed, id)).map(id => [id, changed[id]]))
}

// What a record says beside the form is kept with a suggestion and never held to the
// form's limits, so to these.
const MOST_FACT = 1000
const MOST_LISTED = 100
function plainOf(value, most = Infinity) {
  if (typeof value === 'string') return plain(value).slice(0, most)
  if (Array.isArray(value)) return value.slice(0, MOST_LISTED).map(one => plainOf(one, most))
  return typeof value === 'object' ? null : value
}

// A correction as the edit drawer would have it: `fields` is what would be different, and
// `edit` what to hand on for it. Given the provider's `record`, that is the record as it
// is when somebody picks it there, with `fields` typed over it. The record has to be one
// the app fetched itself: it says things that are not among the fields.
export function correctionFrom(item, type, fields, record = null) {
  const { editFields, idField } = type
  if (!record) {
    const changed = correctedFields(item, editFields, fields)
    return { fields: changed, edit: changed }
  }
  const typed = fields ?? {}
  assertFields(editFields, typed)
  if (Object.hasOwn(typed, idField)) throw new Error(`${idField} is what the record was found by, so leave it out of the fields.`)

  const stated = [type.record.id, ...type.record.facts, ...editFields.map(field => (field.from ?? field.id).split('.')[0])]
  const picked = pickedFrom(Object.fromEntries(stated.map(key => [key, plainOf(record[key])])), item, type)
  let changed
  try {
    changed = correctedFields(item, editFields, { ...picked.fields, ...typed })
  } catch (err) {
    const its = (err.at ?? []).filter(id => !Object.hasOwn(typed, id))
    if (its.length === 0) throw err
    throw new Error(`${err.message} That is what the provider has. To use its record all the same, send it with corrected fields as well: ${its.join(', ')}.`)
  }
  return {
    fields: changed,
    edit: {
      ...picked.fields, ...Object.fromEntries(Object.entries(typed).map(([id, value]) => [id, spaced(value)])),
      record: Object.fromEntries(Object.entries(picked.record).map(([key, value]) => [key, plainOf(value, MOST_FACT)])),
    },
  }
}
