const path = require('path')
const session = require('../session')
const mediaTypes = require('../media')
const itemsRepo = require('../db/repo/items')
const librariesRepo = require('../db/repo/libraries')
const suggestionsRepo = require('../db/repo/suggestions')
const { transaction, changesSoFar } = require('../db')
const { plain, looks, correctedFields } = require('../../shared/correction.mjs')
const { startOf } = require('../../shared/fields.mjs')
const { keptPath } = require('../../shared/duplicates.mjs')

// What an agent suggests about an item, and what the owner does with it. A suggestion
// changes nothing by itself, but that an item said to be matched wrongly is left out of
// bulk actions. Accepting one does what the owner could have done by hand on the card,
// and it is only here that anything is done.

const KINDS = ['approve', 'rematch', 'keep_copy']
const MOST_OPEN = 500
// Of all that is kept of a scan, decided about or not.
const MOST_KEPT = 2000
const MOST_REASON = 500
const MOST_AGENT = 60

// How many that were dismissed are remembered of one item, of each kind.
const MOST_DISMISSED = 20

// Whether two suggestions are the same to whoever said no to one of them. Case and the
// marks around a field make no difference to that, nor whether a record came with it.
const bare = text => looks(text).toLowerCase().replace(/^[^\p{L}\p{N}]+(?=[\p{L}\p{N}])|(?<=[\p{L}\p{N}\p{M}])[^\p{L}\p{N}\p{M}]+$/gu, '')
const looksOf = ({ fields, edit: _, ...payload }) =>
  JSON.stringify([payload, fields && Object.entries(fields).map(([id, value]) => [id, bare(value)])])

const OUTCOME = 'Nothing was suggested'

// `refusal` says which one it is, for whoever knows what could be done instead.
const refused = (refusal, why) => Object.assign(new Error(why), { refusal })

// How often a window is told that there is something new to look at, however much there is.
const TOLD_EVERY_MS = 500

// A suggestion as it is on show, beside its item. `fields` is what would be different and
// `was` what the item has for each of those now; `coverUrl` is of the record it was taken
// from, if there was one. `brings` is what else would be another once that record is used,
// by what its type calls it, and null where there is no record.
function onShow({ id, kind, payload: { fields = null, edit }, result, reason, agent, state, createdAt }, item, type) {
  const now = fields && startOf(item, type.editFields)
  return {
    id, kind, fields, was: fields && Object.fromEntries(Object.keys(fields).map(field => [field, now[field]])),
    coverUrl: edit?.record?.coverUrl ?? null, brings: edit?.record ? broughtBy(edit, item, type) : null, proposedRelativePath: result, reason, agent, state, createdAt,
  }
}

// What the fields do not say of it: a record comes with more than the form has.
function broughtBy(edit, item, type) {
  const accepted = type.mergeOverrides(item, edit)
  const said = (metadata, { fact, after = 0 }) => {
    const value = metadata?.[fact] ?? ''
    return JSON.stringify(Array.isArray(value) ? value.slice(after) : value).replace(/^\[\]$/, '""')
  }
  return (type.record.beside ?? []).filter(one => said(accepted, one) !== said(item.metadata, one)).map(one => one.label)
}

function suggestionOperations(app) {
  const { db, work, events, libraryOfNewest, standingOf, duplicatesNow, writingSuggestions, copiesIn, getItem, approveItem, keepCopy, correctionFor, previewProposal, rebuildProposal, libraryOfScan, suggestedItems, flushLibrary } = app

  const rowAt = (library, scanId, itemPath) => {
    const relPath = typeof itemPath === 'string' ? session.relativeWithin(library.rootPath, itemPath) : null
    return relPath ? itemsRepo.getByRelPath(db, scanId, relPath) : null
  }

  // Runs a write, and has it told that a library's suggestions are not as they were, if
  // it changed any. At once, and while one follows another, now and then and once at the
  // end. Only which library: whoever hears it looks for itself.
  const resting = new Map()
  function tell(libraryId) {
    if (resting.has(libraryId)) return resting.set(libraryId, true)
    resting.set(libraryId, false)
    setTimeout(() => {
      const isMore = resting.get(libraryId)
      resting.delete(libraryId)
      // It may have been removed by now, or the app be closing.
      if (isMore && db.isOpen && librariesRepo.get(db, libraryId)) tell(libraryId)
    }, TOLD_EVERY_MS).unref()
    events.emit('suggestions:changed', { libraryId })
  }
  function telling({ id }, write) {
    const before = changesSoFar(db)
    const answer = write()
    if (changesSoFar(db) !== before) tell(id)
    return answer
  }

  const pathOf = (library, row) => session.toItem(library.rootPath, row).path

  // The fields a rematch would change.
  function fieldsOf(library, row, fields) {
    const type = mediaTypes.ready(library.mediaType)
    return correctedFields(session.toItem(library.rootPath, row, type), type.editFields, fields)
  }

  // Whether anything can be done about the item at all, asked by both sides.
  function assertDecidable(row) {
    if (!row) throw new Error('There is no such item in this list any more.')
    if (row.extra?.ignored) throw refused('ignored', 'This item is ignored.')
    if (row.pending) throw refused('pending', 'This item is still being looked up.')
  }

  // What the card has to be offering for its Approve button to be there.
  function assertApprovable(library, scanId, row) {
    if (!row.diff?.changed || !row.proposedRelPath) throw refused('no_move', 'No move is proposed for this item.')
    if (duplicatesNow(scanId).stoodDown.has(pathOf(library, row))) {
      throw refused('stood_down', 'This item has another copy, which is the one being kept or is in its way.')
    }
  }

  // What to keep of a suggestion of each kind, once it is known that it could be accepted.
  const making = {
    approve(library, scanId, row) {
      assertApprovable(library, scanId, row)
      if (row.approved) throw refused('approved', 'This item is approved already.')
      return { payload: {} }
    },
    rematch(library, scanId, row, itemPath, given) {
      const { fields, edit } = correctionFor(library, row, given)
      if (Object.keys(fields).length === 0) throw refused('same_match', 'That is what the item is matched to already.')
      // Kept as it would be handed on, so that nothing has to be asked for again.
      return {
        payload: { fields, ...(edit === fields ? {} : { edit }) },
        result: previewProposal({ scanId, itemPath, overrides: edit }).proposedRelativePath,
      }
    },
    keep_copy(library, scanId, row, itemPath) {
      const group = duplicatesNow(scanId).groups.find(g => g.items.some(copy => copy.relativePath === row.relPath))
      if (!group) throw refused('no_copy', 'There is no other copy of this item.')
      if (keptPath(group) === itemPath) throw refused('kept', 'This is the copy that is being kept already.')
      return { payload: { key: group.key, copies: copiesIn(group) } }
    },
  }

  // How many are kept of a scan, and how many of those the owner has still to decide about,
  // which is only looked into where there could be too many.
  function tally(scanId) {
    const { rows, open } = suggestionsRepo.countAll(db, scanId)
    return { rows, undecided: open < MOST_OPEN ? open : suggestionsRepo.countUndecided(db, scanId, standingOf(scanId)) }
  }

  // Stored, unless that makes too many. One that only takes another's place does not.
  function putWithin(scanId, itemId, made) {
    const before = tally(scanId)
    const id = writingSuggestions(() => suggestionsRepo.put(db, itemId, made))
    const { undecided } = tally(scanId)
    if (undecided > MOST_OPEN && undecided > before.undecided) {
      throw new Error(`There are ${MOST_OPEN} suggestions for this library that nobody has decided about. Wait until the owner has, or withdraw some.`)
    }
    const over = () => suggestionsRepo.countAll(db, scanId).rows - MOST_KEPT
    if (over() > 0 && over() + MOST_KEPT > before.rows) {
      writingSuggestions(() => suggestionsRepo.makeRoom(db, scanId, over(), standingOf(scanId, { withDismissed: true })))
    }
    if (over() > 0 && over() + MOST_KEPT > before.rows) throw new Error('Too many suggestions are kept for this library already. Withdraw some that have come to nothing.')
    return id
  }

  // For agents. Answers the suggestion as it is kept: one that the owner has already
  // dismissed is answered as that, and stays so.
  function suggest(asked) {
    const { scanId, itemPath, kind, reason, agent = null, fields, providerId, ...others } = asked ?? {}
    if (Object.keys(others).length > 0) throw new Error(`A suggestion has no ${Object.keys(others)[0].slice(0, 40)}.`)
    if (!KINDS.includes(kind)) throw new Error(`A suggestion is one of: ${KINDS.join(', ')}.`)
    if (kind !== 'rematch' && (fields != null || providerId != null)) throw new Error('Only a rematch has fields or a record.')
    if (typeof reason !== 'string' || reason.length > MOST_REASON) throw new Error(`Give a reason, of at most ${MOST_REASON} characters.`)
    if (!/[\p{L}\p{N}]/u.test(plain(reason))) throw new Error('Give a reason that can be read.')
    if (agent != null && typeof agent !== 'string') throw new Error('The name of an agent is text.')

    const library = libraryOfNewest(scanId, OUTCOME)
    // What this will ask about copies, before the transaction, so that it is kept for the
    // next one.
    if (kind === 'rematch') tally(scanId)
    else duplicatesNow(scanId)
    return telling(library, () => transaction(db, () => {
      const row = rowAt(library, scanId, itemPath)
      assertDecidable(row)
      const made = {
        kind, reason: plain(reason), agent: [...plain(agent ?? '')].slice(0, MOST_AGENT).join('') || null,
        ...making[kind](library, scanId, row, pathOf(library, row), { fields, providerId }),
      }
      // Another reason for it does not make it another suggestion.
      const look = looksOf(made.payload)
      const dismissed = suggestionsRepo.dismissedOf(db, row.id, kind).find(({ payload }) => looksOf(payload) === look)
      const id = dismissed?.id ?? putWithin(scanId, row.id, made)
      // It has just been found that it could be accepted, so there is nothing to ask again.
      const kept = suggestionsRepo.get(db, scanId, id)
      const type = mediaTypes.ready(library.mediaType)
      return { ...onShow(kept, session.toItem(library.rootPath, row, type), type), status: kept.status }
    }))
  }

  // For agents. Whether there was one that the owner had not decided about.
  function withdraw(asked) {
    const { scanId, itemPath, kind } = asked ?? {}
    if (!KINDS.includes(kind)) throw new Error(`A suggestion is one of: ${KINDS.join(', ')}.`)
    const library = libraryOfNewest(scanId)
    const row = rowAt(library, scanId, itemPath)
    return !!row && telling(library, () => writingSuggestions(() => suggestionsRepo.withdraw(db, row.id, kind)))
  }

  // Each is what the button on the card does, and refused where that could not be pressed.
  const accepting = {
    approve(library, scanId, row, itemPath) {
      assertApprovable(library, scanId, row)
      approveItem(scanId, itemPath, true)
    },
    rematch(library, scanId, row, itemPath, { payload, result }) {
      // Checked again: what the item says of the other fields may not be what it was.
      fieldsOf(library, row, payload.fields)
      const after = rebuildProposal({ scanId, itemPath, overrides: payload.edit ?? payload.fields, unsure: true })
      if (after.proposedRelativePath !== result) {
        throw new Error('Nothing was changed. This match would no longer put the item where the suggestion says.')
      }
      // An approval was of what it was before, and of where that was going.
      const { externalId } = itemsRepo.getByRelPath(db, scanId, row.relPath)
      if (after.approved && (result !== row.proposedRelPath || externalId !== row.externalId)) approveItem(scanId, itemPath, false)
      return after.others
    },
    keep_copy(library, scanId, row, itemPath, { payload }) {
      if (!keepCopy(scanId, payload.key, itemPath)) throw new Error('This is no longer one of several copies.')
    },
  }

  const openOne = (scanId, id) => {
    const found = Number.isInteger(id) ? suggestionsRepo.get(db, scanId, id, standingOf(scanId)) : null
    if (found?.status !== 'open') throw new Error('Nothing was changed. This suggestion is not there any more.')
    return found
  }

  // For the owner. `id` is of the very suggestion that was on show: one that has taken
  // its place since has another. Not while files are being moved, whose end would take
  // away what it decided.
  function acceptSuggestion(scanId, id) {
    const library = libraryOfNewest(scanId)
    work.assertIdle(library)
    const { itemId, others } = telling(library, () => transaction(db, () => {
      const suggestion = openOne(scanId, id)
      const row = itemsRepo.getByRelPath(db, scanId, suggestion.relPath)
      assertDecidable(row)
      if (suggestion.state === 'outdated') throw new Error('Nothing was changed. This was suggested when something else was proposed for the item, or there were other copies of it.')
      const others = accepting[suggestion.kind](library, scanId, row, pathOf(library, row), suggestion)
      suggestionsRepo.settle(db, id, 'accepted')
      return { itemId: row.id, others }
    }))
    return { ...getItem(scanId, itemId).item, ...(others ? { others } : {}) }
  }

  function dismissSuggestion(scanId, id) {
    const library = libraryOfNewest(scanId)
    const { id: found, itemId, kind } = openOne(scanId, id)
    telling(library, () => transaction(db, () => writingSuggestions(() => {
      suggestionsRepo.settle(db, found, 'dismissed')
      suggestionsRepo.forgetDismissed(db, itemId, kind, MOST_DISMISSED)
    })))
    return true
  }

  // For a window: every one the owner has not decided about, as `{ id, path, state }`, to
  // see whether what it has on show is still so. With a `query`, only those that can be
  // accepted, of the items that search has on the agents' tab.
  function getOpenSuggestions(scanId, { query = null } = {}) {
    const library = libraryOfScan(scanId)
    const read = () => suggestionsRepo.standings(db, scanId, standingOf(scanId))
    let all = read()
    // One whose card shows what was found is not to go on saying that it is looked up.
    if (all.some(one => one.state === 'waiting')) {
      flushLibrary(library)
      all = read()
    }
    const within = query == null ? null : new Set(suggestedItems(scanId, query))
    return all.filter(one => !within || (one.state === 'open' && within.has(one.itemId)))
      .map(({ id, relPath, state }) => ({ id, path: path.join(library.rootPath, relPath), state }))
  }

  // Many at once, by their ids: what the owner was asked about and nothing that has come
  // in, or taken the place of one, since. Answers how many there still were.
  function dismissSuggestions(scanId, ids) {
    const library = libraryOfNewest(scanId)
    if (!Array.isArray(ids) || !ids.every(Number.isInteger)) throw new Error('Nothing was changed. Say which suggestions to dismiss.')
    return telling(library, () => transaction(db, () => writingSuggestions(() => {
      const found = [...new Set(ids)].map(id => suggestionsRepo.get(db, scanId, id)).filter(one => one?.status === 'open')
      for (const { id, itemId, kind } of found) {
        suggestionsRepo.settle(db, id, 'dismissed')
        suggestionsRepo.forgetDismissed(db, itemId, kind, MOST_DISMISSED)
      }
      return found.length
    })))
  }

  return { suggest, withdraw, acceptSuggestion, dismissSuggestion, dismissSuggestions, getOpenSuggestions }
}

module.exports = { suggestionOperations, onShow }
