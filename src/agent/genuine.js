// How the server knows that the sandbox it is told of is one.
//
// The server is the app's too, and so cannot load the sandbox to ask it. What
// `createSandboxMoves` makes is recorded here instead, together with the tools that
// go with it: there is no other way for the server to come by those. Nothing about
// the object itself is believed, and a copy of one is not in here.
//
// Only `sandbox-moves.js` may call `vouchFor`, and a test reads the source to see
// that nothing else does.

const made = new WeakMap()

function vouchFor(sandboxMoves, { operations, toolsFor }) {
  made.set(sandboxMoves, { operations, toolsFor })
  return sandboxMoves
}

// A function from what a server can reach to the sandbox's tools. An item is looked
// up through the server's operations and moved through the sandbox's, so they have
// to be the same ones.
function toolsOf(sandboxMoves, operations) {
  const found = made.get(sandboxMoves)
  if (!found) throw new Error('Files are only moved in a sandbox, and that did not come from one.')
  if (found.operations !== operations) throw new Error('That sandbox is on other operations than this server.')
  return reachable => found.toolsFor(reachable, sandboxMoves)
}

module.exports = { vouchFor, toolsOf }
