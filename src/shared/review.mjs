// What the review screen says about an item and a scan, worked out apart from
// the components so it can be tested.

// Where one item stands, as its card says it:
//
//   pending       its lookup has not run
//   duplicate     another copy is the one being kept
//   fixable       there is a move to approve
//   unidentified  looked up, and nothing was found, so nothing is known about
//                 whether it is filed correctly
//   unfixable     something is wrong and no move is offered, a failed lookup
//                 included
//   correct       identified, and already where it belongs
export function standing(item, { canFix = false, standDown = false } = {}) {
  if (item.pending) return 'pending'
  if (standDown) return 'duplicate'
  if (canFix) return 'fixable'
  if (!item.metadata && !item.lookupError) return 'unidentified'
  if (item.lookupError || item.issues?.length > 0) return 'unfixable'
  return 'correct'
}

// The tab a scan opens on: what needs a decision, before everything that is
// already in order.
export function openingFilter(counts = {}) {
  if (counts.issues > 0) return 'issues'
  return counts.no_match > 0 ? 'no_match' : 'all'
}

const items = n => `${n.toLocaleString('en-US')} item${n === 1 ? '' : 's'}`

// The two buttons that act on everything the filter and the search match, most
// of which is not on screen. `actions` is null while the counts are for a
// filter that has just been left: a number must be what the click would do.
export function bulkButtons(actions, { filterLabel = 'All', search = '' } = {}) {
  const within = `in “${filterLabel}”${search ? ` matching “${search}”` : ''}, including any further down the list`
  const button = (verb, does, n) => ({
    label: n > 0 ? `${verb} all matching (${n.toLocaleString('en-US')})` : `${verb} all matching`,
    title: n > 0 ? `${does} ${items(n)} ${within}` : `Nothing to ${verb.toLowerCase()} here`,
    disabled: !(n > 0),
  })
  return {
    approve: button('Approve', 'Approves', actions?.unselected ?? 0),
    unapprove: button('Unapprove', 'Unapproves', actions?.selected ?? 0),
  }
}
