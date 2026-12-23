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

function normalizeTitle(s) {
  return String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

// What identifies an item, when the type is not to hand. Audiobooks, because
// they were the only type when this was written.
const DEFAULT_ID_FIELD = 'asin'
const DEFAULT_FIELDS = ['authors.0', 'title']

// Identity of the *item*, not of the folder. The provider's id is definitive;
// otherwise the fields the type says identify one of its items — an author and
// a title for a book, a title and a year for a film, since a title alone would
// group a remake with its original. Either way it catches the same item filed
// twice under two different folder names.
export function duplicateKey(item, type = null) {
  const idField = type?.idField ?? DEFAULT_ID_FIELD
  const id = item.metadata?.[idField] || item[idField]
  if (id) return `${idField}:${id}`

  const parts = (type?.dupeFields ?? DEFAULT_FIELDS).map(f => normalizeTitle(valueAt(item.metadata, f)))
  if (parts.length === 0 || parts.some(p => !p)) return null
  return `f:${parts.join(':')}`
}

// The diff's own summary flags, as opposed to the components a type names.
const SUMMARY = new Set(['structural', 'cosmetic', 'changed', 'current', 'proposed'])

// Two spellings of one place. NFC and case folded, because on the volumes this
// app is mostly used on they are one folder; where they are not, the cost is
// only that nothing is offered until the other copy has gone.
const place = p => String(p ?? '').normalize('NFC').toLowerCase()

const occupies = (other, item) =>
  other !== item && !!item.proposedRelativePath && place(other.relativePath) === place(item.proposedRelativePath)

// Whether this copy is already where the group's item belongs. A copy just moved
// there has no diff and no proposal left, so what says it is the place another
// copy would be sent to.
const inPlace = (item, group) => group.some(other => occupies(item, other))

// How many components a copy would have to change to be correct. The copy
// already closest to where it belongs is the sensible one to keep. Counted
// over whatever components the diff carries, so a type's own vocabulary needs
// no listing here.
function distanceFromCorrect(item, group) {
  if (inPlace(item, group)) return -1
  if (!item.diff) return 99
  if (!item.diff.changed) return 0
  return Object.entries(item.diff).filter(([k, v]) => v === true && !SUMMARY.has(k)).length
}

// Deterministic ordering so the same library always suggests the same copy:
// closest to correct first, then the deeper path (more organised), then
// alphabetical.
const rankIn = group => (a, b) => {
  const da = distanceFromCorrect(a, group)
  const db = distanceFromCorrect(b, group)
  if (da !== db) return da - db
  const sa = a.relativePath.split(/[\\/]/).length
  const sb = b.relativePath.split(/[\\/]/).length
  if (sa !== sb) return sb - sa
  return a.relativePath.localeCompare(b.relativePath)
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
  for (const [key, list] of byKey) {
    if (list.length < 2) continue
    const sorted = [...list].sort(rankIn(list))
    const active = sorted.filter(item => !item.ignored)
    if (active.length === 0) continue
    const chosen = active.filter(item => item.keptFor === key)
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
  if (occupied) return `${copies} This is the one being kept, but another copy is already where it would go. Remove that copy, then re-scan.`
  return `${copies} This is the one being kept.`
}

// Per-item view of the grouping, for rendering.
export function duplicateInfoFor(item, groups, type = null) {
  if (item.ignored) return null
  const key = duplicateKey(item, type)
  if (!key) return null
  const group = groups.get(key)
  if (!group) return null
  const keepPath = keptPath(group)
  return {
    key,
    count: group.items.length,
    isKeeper: item.path === keepPath,
    occupied: !!group.occupied,
    keepPath,
    others: group.items.filter(b => b.path !== item.path),
  }
}
