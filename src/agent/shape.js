// The only way text gets out to an agent.
//
// A folder name, a tag or a provider's record is written by whoever wrote it,
// and may be written for the agent to read. What it cannot do here is look like
// something it is not: it is one line, with nothing in it that is not seen, and
// not very long.

const MAX_TEXT = 300
// Of one result, as JSON. An agent pays for every character it is sent.
const MAX_RESULT = 40 * 1024

const BREAKS = /[\t\n\v\f\r\u0085\u2028\u2029]+/g
// Control characters, escape codes among them; what turns text round, joins it
// or takes up no room; the tag characters and variation selectors that can spell
// out a message nobody sees; and halves of a character.
const UNSEEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu

// A provider takes its key in the address, so what follows the `?` in one is left
// out, and a key is left out wherever it is. Before the text is cut, or half a key
// would be left at the end. The first always takes in the whole address, or a long
// run of them would be gone over again from each.
const QUERY = /(\bhttps?:\/\/[^\s?#'"]*)(?:[?#][^\s'"]*)?/gi
const KEY = /(api_?key=)[^\s&'"]+/gi

function cleaned(value, most) {
  return cut(String(value).replace(BREAKS, ' ').replace(UNSEEN, '').replace(QUERY, '$1').replace(KEY, '$1…'), most)
}

const clean = value => cleaned(value, MAX_TEXT)

// By character, so that a cut never leaves half of one.
function cut(text, most) {
  const characters = text.length > most ? [...text] : []
  return characters.length > most ? `${characters.slice(0, most - 1).join('')}…` : text
}

// `roots` are where the libraries are. That is nobody's business but the owner's,
// and an error from the disk names the whole path.
function createShape(roots = []) {
  const longestFirst = roots.filter(root => root?.length > 1).sort((a, b) => b.length - a.length)

  // `most` where it may be longer than the rest.
  const text = (value, most = MAX_TEXT) =>
    (value == null ? null : cleaned(longestFirst.reduce((s, root) => s.replaceAll(root, '<library>'), String(value)), most))

  // One value out of a metadata record, whose shape is the provider's.
  function value(v) {
    if (Array.isArray(v)) return v.length > 0 ? text(v.filter(part => typeof part !== 'object').join(', ')) : null
    if (typeof v === 'string') return v === '' ? null : text(v)
    return Number.isFinite(v) || typeof v === 'boolean' ? v : null
  }

  return { text, value }
}

const sizeOf = result => Buffer.byteLength(JSON.stringify(result))

// As many of `rows` as fit in `room` bytes, each as `shaped` makes it. Always
// one, or a list could never be got past it.
function fitting(rows, room, shaped) {
  const out = []
  let used = 0
  for (const row of rows) {
    const next = shaped(row)
    used += sizeOf(next) + 1
    if (out.length > 0 && used > room) break
    out.push(next)
  }
  return out
}

module.exports = { createShape, clean, cut, fitting, sizeOf, MAX_TEXT, MAX_RESULT }
