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
