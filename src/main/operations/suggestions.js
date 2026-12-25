const session = require('../session')
const mediaTypes = require('../media')
const itemsRepo = require('../db/repo/items')
const suggestionsRepo = require('../db/repo/suggestions')
const { transaction } = require('../db')
const { startOf, changedFrom, validate } = require('../../shared/fields.mjs')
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
const plain = text => spaced(spaced(text).replace(new RegExp(UNSEEN, 'gu'), ''))
// What there is to see of a text. Two that are the same in this are the same to the owner.
const looks = text => spaced(text.replace(/\p{Default_Ignorable_Code_Point}/gu, ''))
const looksOf = payload => JSON.stringify(payload, (key, value) => (typeof value === 'string' ? looks(value) : value))

const OUTCOME = 'Nothing was suggested'

function suggestionOperations(app) {
  const { db, work, libraryOfNewest, standingOf, duplicatesNow, writingSuggestions, copiesIn, getItem, approveItem, keepCopy, previewProposal, rebuildProposal } = app

  const rowAt = (library, scanId, itemPath) => {
    const relPath = typeof itemPath === 'string' ? session.relativeWithin(library.rootPath, itemPath) : null
    return relPath ? itemsRepo.getByRelPath(db, scanId, relPath) : null
  }

  const pathOf = (library, row) => session.toItem(library.rootPath, row).path

  // The fields a rematch would change, each as it would be typed in the edit drawer and
  // held to what that lets through.
  function fieldsOf(library, row, fields) {
    if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('Say which fields would be different, and what they would be.')
    const type = mediaTypes.ready(library.mediaType)
    const known = type.editFields.map(field => field.id)
    for (const [id, value] of Object.entries(fields)) {
      if (!known.includes(id)) throw new Error(`There is no such field here. There are: ${known.join(', ')}.`)
      if (typeof value !== 'string' || value.length > MOST_FIELD) throw new Error(`${id} has to be text of at most ${MOST_FIELD} characters.`)
      if (hasUnseen(value)) throw new Error(`${id} has characters in it that cannot be seen.`)
    }
    const now = startOf(session.toItem(library.rootPath, row, type), type.editFields)
    // One that would look as it does is not a change that anybody could see.
    const changed = changedFrom(now, Object.fromEntries(Object.entries(fields)
      .map(([id, value]) => [id, spaced(value)]).filter(([id, value]) => looks(value) !== looks(now[id]))))
    const wrong = validate({ ...now, ...changed }, type.editFields, now)
    const complaints = Object.entries(wrong).map(([id, why]) => `${type.editFields.find(field => field.id === id).label}: ${why}`)
    if (complaints.length > 0) throw new Error(`That cannot be used. ${complaints.join('. ')}.`)
    // In the form's own order, so that the same edit is always written the same.
    return Object.fromEntries(known.filter(id => Object.hasOwn(changed, id)).map(id => [id, changed[id]]))
  }

  // Whether anything can be done about the item at all, asked by both sides.
  function assertDecidable(row) {
    if (!row) throw new Error('There is no such item in this list any more.')
    if (row.extra?.ignored) throw new Error('This item is ignored.')
    if (row.pending) throw new Error('This item is still being looked up.')
  }

  // What the card has to be offering for its Approve button to be there.
  function assertApprovable(library, scanId, row) {
    if (!row.diff?.changed || !row.proposedRelPath) throw new Error('No move is proposed for this item.')
    if (duplicatesNow(scanId).stoodDown.has(pathOf(library, row))) {
      throw new Error('This item has another copy, which is the one being kept or is in its way.')
    }
  }

  // What to keep of a suggestion of each kind, once it is known that it could be accepted.
  const making = {
    approve(library, scanId, row) {
      assertApprovable(library, scanId, row)
      if (row.approved) throw new Error('This item is approved already.')
      return { payload: {} }
    },
    rematch(library, scanId, row, itemPath, given) {
      const fields = fieldsOf(library, row, given)
      if (Object.keys(fields).length === 0) throw new Error('That is what the item is matched to already.')
      return { payload: { fields }, result: previewProposal({ scanId, itemPath, overrides: fields }).proposedRelativePath }
    },
    keep_copy(library, scanId, row, itemPath) {
      const group = duplicatesNow(scanId).groups.find(g => g.items.some(copy => copy.relativePath === row.relPath))
      if (!group) throw new Error('There is no other copy of this item.')
      if (keptPath(group) === itemPath) throw new Error('This is the copy that is being kept already.')
      return { payload: { key: group.key, copies: copiesIn(group) } }
    },
  }

  const described = ({ id, kind, payload, result, reason, agent, status, state, createdAt }) => ({
    id, kind, fields: payload.fields ?? null, proposedRelativePath: result, reason, agent, status, state, createdAt,
  })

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
    const { rows, undecided } = tally(scanId)
    if (undecided > MOST_OPEN && undecided > before.undecided) {
      throw new Error(`There are ${MOST_OPEN} suggestions for this library that nobody has decided about. Wait until the owner has, or withdraw some.`)
    }
    if (rows > MOST_KEPT && rows > before.rows) throw new Error('Too many suggestions are kept for this library already. Withdraw some that have come to nothing.')
    return id
  }

  // For agents. Answers the suggestion as it is kept: one that the owner has already
  // dismissed is answered as that, and stays so.
  function suggest(asked) {
    const { scanId, itemPath, kind, reason, agent = null, fields, ...others } = asked ?? {}
    if (Object.keys(others).length > 0) throw new Error(`A suggestion has no ${Object.keys(others)[0].slice(0, 40)}.`)
    if (!KINDS.includes(kind)) throw new Error(`A suggestion is one of: ${KINDS.join(', ')}.`)
    if (kind !== 'rematch' && fields != null) throw new Error('Only a rematch has fields.')
    if (typeof reason !== 'string' || reason.length > MOST_REASON) throw new Error(`Give a reason, of at most ${MOST_REASON} characters.`)
    if (!/[\p{L}\p{N}]/u.test(plain(reason))) throw new Error('Give a reason that can be read.')
    if (agent != null && typeof agent !== 'string') throw new Error('The name of an agent is text.')

    const library = libraryOfNewest(scanId, OUTCOME)
    // What this will ask about copies, before the transaction, so that it is kept for the
    // next one.
    if (kind === 'rematch') tally(scanId)
    else duplicatesNow(scanId)
    return transaction(db, () => {
      const row = rowAt(library, scanId, itemPath)
      assertDecidable(row)
      const made = {
        kind, reason: plain(reason), agent: [...plain(agent ?? '')].slice(0, MOST_AGENT).join('') || null,
        ...making[kind](library, scanId, row, pathOf(library, row), fields),
      }
      // Another reason for it does not make it another suggestion.
      const look = looksOf(made.payload)
      const dismissed = suggestionsRepo.dismissedOf(db, row.id, kind).find(({ payload }) => looksOf(payload) === look)
      const id = dismissed?.id ?? putWithin(scanId, row.id, made)
      // It has just been found that it could be accepted, so there is nothing to ask again.
      return described(suggestionsRepo.get(db, scanId, id))
    })
  }

  // For agents. Whether there was one that the owner had not decided about.
  function withdraw(asked) {
    const { scanId, itemPath, kind } = asked ?? {}
    if (!KINDS.includes(kind)) throw new Error(`A suggestion is one of: ${KINDS.join(', ')}.`)
    const row = rowAt(libraryOfNewest(scanId), scanId, itemPath)
    return !!row && writingSuggestions(() => suggestionsRepo.withdraw(db, row.id, kind))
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
      const after = rebuildProposal({ scanId, itemPath, overrides: payload.fields, unsure: true })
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
    const { itemId, others } = transaction(db, () => {
      const suggestion = openOne(scanId, id)
      const row = itemsRepo.getByRelPath(db, scanId, suggestion.relPath)
      assertDecidable(row)
      if (suggestion.state === 'outdated') throw new Error('Nothing was changed. This was suggested when something else was proposed for the item, or there were other copies of it.')
      const others = accepting[suggestion.kind](library, scanId, row, pathOf(library, row), suggestion)
      suggestionsRepo.settle(db, id, 'accepted')
      return { itemId: row.id, others }
    })
    return { ...getItem(scanId, itemId).item, ...(others ? { others } : {}) }
  }

  function dismissSuggestion(scanId, id) {
    libraryOfNewest(scanId)
    const { id: found } = openOne(scanId, id)
    writingSuggestions(() => suggestionsRepo.settle(db, found, 'dismissed'))
    return true
  }

  return { suggest, withdraw, acceptSuggestion, dismissSuggestion }
}

module.exports = { suggestionOperations }
