// Group items that are the same thing held in more than one place.
//
// The classifier flags duplicates, but flagging was all that happened: both
// copies were given the same proposed destination, so approving them sent two
// moves to one path and preflight rejected both with "another approved move
// targets the same destination". The user was told there was a problem and
// given no way to act on it.
//
// Grouping picks one copy to act on and stands the others down, so a
// duplicate becomes a decision — which copy to keep — rather than a dead end.

import { valueAt } from './fields.mjs'

// A name as it is compared: letters and numbers of every script, whatever the case
// and however it is encoded. An accent on a Latin letter is left out, since half of
// all taggers do; a mark in any other script is part of the letter. Trade marks and
// the letters that stand in for an apostrophe are punctuation.
function normalizeTitle(s) {
  return String(s ?? '').replace(/[™℠\u02b0-\u02ff]/g, '').normalize('NFKD').toLowerCase()
    .replace(/(\p{Script=Latin})[\u0300-\u036f]+/gu, '$1').normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}]/gu, '')
}

// As it was compared before, which is in the keys of choices already saved.
const normalizedBefore = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')

// What identifies an item, when the type is not to hand. Audiobooks, because
// they were the only type when this was written.
const DEFAULT_ID_FIELD = 'asin'
const DEFAULT_FIELDS = ['authors.0', 'title']

// What sets two items with one id apart, as the type declares it: a provider has
// one record for a film, however many cuts of it there are. What the metadata says
// wins, since that is where an edit is; the rest is read off the item's name.
function apart(item, type) {
  const values = (type?.dupeSplit ?? []).map(f =>
    normalizeTitle(item.metadata && f in item.metadata ? item.metadata[f] : item[f]))
  return values.some(Boolean) ? `:${values.join(':')}` : ''
}

// Identity of the *item*, not of the folder. The provider's id is definitive,
// where it is an id of one item: `dupeId` names the one that is, for a type whose
// `idField` is of something larger, as a track's release is. Otherwise the fields
// the type says identify one of its items — an author and a title for a book, a
// title and a year for a film, since a title alone would group a remake with its
// original. Either way it catches the same item filed twice under two different
// folder names.
export function duplicateKey(item, type = null) {
  const idField = type?.dupeId ?? type?.idField ?? DEFAULT_ID_FIELD
  const id = item.metadata?.[idField] || item[idField]
  if (id) return `${idField}:${id}${apart(item, type)}`

  const parts = fieldsOf(item, type, normalizeTitle)
  return parts && `f:${parts}${apart(item, type)}`
}

function fieldsOf(item, type, normalize) {
  const parts = (type?.dupeFields ?? DEFAULT_FIELDS).map(f => normalize(valueAt(item.metadata, f)))
  return parts.length === 0 || parts.some(p => !p) ? null : parts.join(':')
}

// What an item's group has been called by earlier versions, or would be if it had
// not been divided.
function olderKeys(item, type) {
  const key = duplicateKey(item, type)
  if (key.startsWith('f:')) return [key, `f:${fieldsOf(item, type, normalizedBefore)}`]
  const idField = type?.idField ?? DEFAULT_ID_FIELD
  return [key, `${idField}:${item.metadata?.[idField]}`]
}

// Items with one key are one item, except where the type says the key is in doubt:
// `doubtful` when part of it was only assumed, with the `title` the file has for
// itself. Such a one stays with those it shares a title or a destination with, and
// with everything when it has no title to differ by. Items not in doubt are never
// parted. Answers [key, items] pairs.
function divided(key, items) {
  if (!items.some(item => item.doubtful)) return [[key, items]]
  const parent = new Map()
  const find = x => {
    while (parent.has(x)) x = parent.get(x)
    return x
  }
  const join = (a, b) => { if (find(a) !== find(b)) parent.set(find(b), find(a)) }
  const nodeOf = item => {
    const title = normalizeTitle(item.title)
    return item.doubtful && title ? `t:${title}` : 'sure'
  }
  for (const item of items) {
    const node = nodeOf(item)
    const title = normalizeTitle(item.title)
    if (title) join(node, `t:${title}`)
    join(node, `d:${place(item.proposedRelativePath || item.relativePath).replace(/\.[^./\\]+$/, '')}`)
  }
  // Nothing certain to join: whatever has no title goes with the first that has.
  if (items.every(item => item.doubtful)) join(nodeOf(items.find(item => nodeOf(item) !== 'sure') ?? items[0]), 'sure')

  const parts = new Map()
  for (const item of items) {
    const at = find(nodeOf(item))
    if (!parts.has(at)) parts.set(at, [])
    parts.get(at).push(item)
  }
  if (parts.size === 1) return [[key, items]]
  return [...parts.values()].map(part => [
    part.some(item => !item.doubtful) ? key : `${key}#${part.map(item => normalizeTitle(item.title)).filter(Boolean).sort()[0]}`, part,
  ])
}

// Items with one record between them, where the type says whose id each has: `ownId`,
// and `swapped` when that is not the record's. Two with different ones are two items.
// One with none is a copy of the one that is the record, or failing that could be of any
// that was matched to it, and goes with the one closest to being filed: it is never left
// alone, where it would look like the only one.
function partedByOwn(key, items) {
  if (!items.some(item => item.swapped)) return [[key, items]]
  const byOwn = new Map()
  const rest = []
  for (const item of items) {
    if (!item.swapped) { rest.push(item); continue }
    const id = normalizeTitle(item.ownId)
    byOwn.set(id, [...(byOwn.get(id) ?? []), item])
  }
  if (rest.length > 0 && !rest.some(item => item.ownId)) {
    const closest = normalizeTitle(ranked(items.filter(item => item.swapped))[0].ownId)
    rest.push(...byOwn.get(closest))
    byOwn.delete(closest)
  }
  return [[key, rest], ...[...byOwn].map(([id, part]) => [`${key}#${id}`, part])]
}

// The diff's own summary flags, as opposed to the components a type names.
const SUMMARY = new Set(['structural', 'cosmetic', 'changed', 'current', 'proposed'])

// Two spellings of one place. NFC and case folded, because on the volumes this
// app is mostly used on they are one folder; where they are not, the cost is
// only that nothing is offered until the other copy has gone.
const place = p => String(p ?? '').normalize('NFC').toLowerCase()

const occupies = (other, item) =>
  other !== item && !!item.proposedRelativePath && place(other.relativePath) === place(item.proposedRelativePath)

// Whether a copy is already where the group's item belongs. A copy just moved
// there has no diff and no proposal left, so what says it is the place another
// copy would be sent to. The places are counted once for the group: asking every
// copy about every other took over a minute for a group of eighteen thousand.
function placesIn(group) {
  const sentTo = new Map()
  const bound = item => (item.proposedRelativePath ? place(item.proposedRelativePath) : null)
  for (const item of group) sentTo.set(bound(item), (sentTo.get(bound(item)) ?? 0) + 1)
  return item => {
    const here = place(item.relativePath)
    return (sentTo.get(here) ?? 0) > (bound(item) === here ? 1 : 0)
  }
}

// How many components a copy would have to change to be correct. The copy
// already closest to where it belongs is the sensible one to keep. Counted
// over whatever components the diff carries, so a type's own vocabulary needs
// no listing here.
function distanceFromCorrect(item, inPlace) {
  if (inPlace(item)) return -1
  if (!item.diff) return 99
  if (!item.diff.changed) return 0
  return Object.entries(item.diff).filter(([k, v]) => v === true && !SUMMARY.has(k)).length
}

// Deterministic ordering so the same library always suggests the same copy:
// closest to correct first, then the deeper path (more organised), then
// alphabetical.
function ranked(group) {
  const inPlace = placesIn(group)
  // Of a copy that states its id and one that was given another's, the first is surer.
  const stated = group.some(item => item.swapped) ? item => Number(!!item.ownId) : () => 0
  return group
    .map(item => ({ item, stated: stated(item), distance: distanceFromCorrect(item, inPlace), depth: item.relativePath.split(/[\\/]/).length }))
    .sort((a, b) => b.stated - a.stated || a.distance - b.distance || b.depth - a.depth || a.item.relativePath.localeCompare(b.item.relativePath))
    .map(({ item }) => item)
}

// The copy that is kept: the one the user chose, or failing that the suggestion.
export const keptPath = group => group.chosen ?? group.suggested

// The copies nothing may act on: every one but the kept one, which would race it
// to the same destination, and the kept one too while another copy is sitting
// where it would go.
export function stoodDown(groups) {
  const out = new Set()
  for (const group of groups) {
    const keep = keptPath(group)
    for (const item of group.items) if (item.path !== keep || group.occupied) out.add(item.path)
  }
  return out
}

// Returns a Map of key -> { key, items, suggested, chosen, occupied } for keys
// held more than once. `chosen` is the copy marked as kept for this very group,
// or null; `occupied` says another copy is already where the kept one would go.
// An ignored copy is in the group, since it is still there, and is never the one
// kept; with every copy ignored there is no group. Books still being looked up are excluded: a pending record has no
// metadata yet and would group everything unresolved together.
export function findDuplicates(items, type = null) {
  const byKey = new Map()
  for (const item of items) {
    if (item.pending) continue
    const key = duplicateKey(item, type)
    if (!key) continue
    const list = byKey.get(key) ?? []
    list.push(item)
    byKey.set(key, list)
  }

  const groups = new Map()
  for (const [key, list] of [...byKey].flatMap(([key, items]) => partedByOwn(key, items)).flatMap(([key, items]) => divided(key, items))) {
    if (list.length < 2) continue
    const sorted = ranked(list)
    const active = sorted.filter(item => !item.ignored)
    if (active.length === 0) continue
    // By this key, or failing that by an older one, if only one copy has it.
    let chosen = active.filter(item => item.keptFor === key)
    if (chosen.length === 0) chosen = active.filter(item => item.keptFor && olderKeys(item, type).includes(item.keptFor))
    // Or made while the group was divided, by a title that has since left it.
    if (chosen.length === 0) chosen = active.filter(item => item.keptFor?.startsWith(`${key}#`))
    const kept = chosen.length === 1 ? chosen[0] : active[0]
    groups.set(key, {
      key, items: sorted, suggested: active[0].path, chosen: chosen.length === 1 ? kept.path : null,
      occupied: sorted.some(item => occupies(item, kept)),
    })
  }
  return groups
}

// What a card says about its place in a group.
export function duplicateLead({ count, isKeeper, occupied }) {
  const copies = `${count} copies of this item.`
  if (!isKeeper) return `${copies} Another copy is the one being kept.`
  if (occupied) return `${copies} This is the one being kept, but another copy is already where it would go. Nothing can be moved there until that copy is somewhere else.`
  return `${copies} This is the one being kept.`
}

// What to say to someone about to remove a copy by hand. Being listed together is
// this app's opinion, and removing one is for good.
export const duplicateNote = type =>
  ['Nothing is deleted here. Check that they really are the same before you remove one yourself.', type?.dupeNote].filter(Boolean).join(' ')

// Which group each path is in, worked out once for each set of groups.
const indexes = new WeakMap()
function groupAt(groups, path) {
  if (!indexes.has(groups)) {
    indexes.set(groups, new Map([...groups.values()].flatMap(group => group.items.map(item => [item.path, group]))))
  }
  return indexes.get(groups).get(path)
}

// Per-item view of the grouping, for rendering. Null as well for an item that has
// become something else since the groups were made.
export function duplicateInfoFor(item, groups, type = null) {
  if (item.ignored) return null
  const key = duplicateKey(item, type)
  if (!key) return null
  const group = groupAt(groups, item.path)
  if (!group || (group.key !== key && !group.key.startsWith(`${key}#`))) return null
  const keepPath = keptPath(group)
  return {
    key: group.key,
    count: group.items.length,
    isKeeper: item.path === keepPath,
    occupied: !!group.occupied,
    keepPath,
    others: group.items.filter(b => b.path !== item.path),
  }
}
