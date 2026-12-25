const { resolveItem, referenceTo } = require('../refs')
const { ITEM, KIND, MOST_REASON, closed, suggestionOf } = require('./common')

// Leaving something with an item for the owner to decide about. There is nothing in
// here that decides.

// What to do instead of what was refused, by what the operation says it was.
const INSTEAD = {
  ignored: 'The owner set it aside, so leave it. If you think it should not be, say so to them.',
  pending: 'Follow the scan with scan_progress, and come back to this one when it is done.',
  no_move: 'There is nothing to approve. If it is matched to nothing or to the wrong thing, suggest a rematch.',
  stood_down: 'See list_duplicates. If this is the copy to keep, suggest keep_copy for it.',
  approved: 'It needs nothing more, unless it is matched to the wrong thing: then suggest a rematch.',
  same_match: 'If where it would go is right as well, suggest approve. If not, look at what it is matched to with explain_item.',
  no_copy: 'keep_copy is for an item that list_duplicates has in a group.',
  kept: 'It needs no suggestion.',
}

function suggestTools(operations, { limits, corrections }) {
  const openOf = (item, kind) => item.suggestions.find(one => one.kind === kind && one.state !== 'dismissed') ?? null

  function put(asked) {
    try {
      return operations.suggest(asked)
    } catch (err) {
      if (Object.hasOwn(INSTEAD, err.refusal ?? '')) throw new Error(`${err.message} ${INSTEAD[err.refusal]}`)
      throw err
    }
  }

  const suggest = {
    name: 'suggest',
    title: 'Suggest something to the owner',
    description: 'Leave a suggestion on one item, for the owner to accept or dismiss. Nothing is changed by it until they accept, and you are not told when they do: explain_item shows how it stands. '
      + 'kind is one of: approve (its proposed move is right), rematch (it is matched to nothing or to the wrong thing, or a field of its match is wrong: give fields, provider_id or both, as for preview_correction, which shows beforehand where it would go), keep_copy (of the copies in its group in list_duplicates, this is the one to keep). '
      + 'An item with an open rematch is left out when the owner approves many at once, so only suggest one if you have looked. Accepting a rematch corrects the match and approves nothing. '
      + 'An item holds one open suggestion of each kind. Another takes its place, whoever made it, and replaced is the one that was there: if it was not yours and was as good, put it back. '
      + 'What the owner has dismissed stays dismissed, and is answered with state dismissed. suggestion is as it was kept: fields has only what would be different, and null is a field that would be cleared.',
    inputSchema: closed({
      item: ITEM,
      kind: KIND,
      reason: { type: 'string', minLength: 1, maxLength: MOST_REASON, description: 'Why, for the owner to read beside the item: the one fact that settles it, in a sentence or two of plain text.' },
      ...corrections.GIVEN,
    }, ['item', 'kind', 'reason']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async run({ item: reference, kind, reason, ...given }, shape, { agent }) {
      const isRematch = kind === 'rematch'
      if (!isRematch && Object.keys(given).length > 0) throw new Error('Only a rematch takes fields or provider_id. Leave them out, or suggest a rematch.')
      resolveItem(operations, reference)
      limits.suggestion()
      const { scan, item, correction } = isRematch ? await corrections.correctionOf(reference, given) : resolveItem(operations, reference)

      // Nothing is waited for from here on, so this is what it takes the place of.
      const before = openOf(item, kind)
      const made = put({ scanId: scan.scanId, itemPath: item.path, kind, reason, agent, ...correction })
      const isDismissed = made.status === 'dismissed'
      const isSame = before?.id === made.id
      return {
        item: referenceTo(scan, item),
        path: shape.text(item.relativePath),
        suggestion: suggestionOf({ ...made, state: isDismissed ? 'dismissed' : made.state }, item, shape),
        replaced: before && !isSame && !isDismissed ? suggestionOf(before, item, shape) : null,
        note: isDismissed ? 'The owner has dismissed this before, so nothing was suggested. Leave it, or tell them in your answer what they may not have known.'
          : isSame ? 'It was there already, just so.' : 'It is there for the owner to decide about, and nothing is changed until they accept it.',
      }
    },
  }

  const withdraw = {
    name: 'withdraw_suggestion',
    title: 'Withdraw a suggestion',
    description: 'Take back the open suggestion of a kind from an item. The app cannot tell whose it is: agent is only what a client calls itself, and two can have one name. So this takes back another agent\'s as well. Withdraw what you suggested yourself, or what the owner asks you to. was is the suggestion that was there, and withdrawn is false if there was none. What the owner has dismissed cannot be taken back. It counts as a suggestion does towards how many there may be in a minute.',
    inputSchema: closed({ item: ITEM, kind: KIND }, ['item', 'kind']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run({ item: reference, kind }, shape) {
      const { scan, item } = resolveItem(operations, reference)
      limits.suggestion()
      const before = openOf(item, kind)
      const withdrawn = operations.withdraw({ scanId: scan.scanId, itemPath: item.path, kind })
      return {
        item: referenceTo(scan, item),
        path: shape.text(item.relativePath),
        kind, withdrawn,
        was: withdrawn && before ? suggestionOf(before, item, shape) : null,
      }
    },
  }

  return [suggest, withdraw]
}

module.exports = { suggestTools }
