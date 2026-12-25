import { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react'
import { startOf } from '../../shared/fields.mjs'
import { acceptedNote, suggestionNote, suggestionsUnseen, DISMISSED } from '../../shared/review.mjs'

// What agents suggest, under a list that somebody is reading.
//
// An agent may suggest something every second. None of it touches the list: what is on
// show stays where and as it is, but that a suggestion which can no longer be accepted
// says so in its place. How many more there are is said beside the list, and they come
// into it when the owner asks for them, or reads it again for any other reason.

const LOOK_EVERY_MS = 1000
// Counting looks at every item of the library, and holds up everything else for as long.
// So it rests for this many times what it took: the counts may be some seconds old, and a
// click takes only what was counted.
const COUNT_REST = 20
// How often a screen reader is told that there is more.
const SAY_EVERY_MS = 30000
// A button that comes to a pointer lying still, and not the pointer to it, is not one
// that anybody has aimed at yet.
const TOO_SOON_MS = 500

// Runs something at once, and then no more often than `restFor` what it took allows,
// however much there is to hear of. What came meanwhile gets one more at the end.
function usePaced(run, restFor) {
  const latest = useRef(run)
  latest.current = run
  const pace = useRef({ isBusy: false, isMore: false, timer: null, isOver: false })
  const go = useCallback(async () => {
    const at = pace.current
    if (at.isBusy) { at.isMore = true; return }
    Object.assign(at, { isBusy: true, isMore: false })
    const began = performance.now()
    await Promise.resolve(latest.current()).catch(() => {})
    if (at.isOver) return
    at.timer = setTimeout(() => {
      at.isBusy = false
      if (at.isMore) go()
    }, restFor(performance.now() - began))
  }, [])
  useEffect(() => {
    const at = pace.current
    at.isOver = false
    return () => { at.isOver = true; clearTimeout(at.timer); at.isBusy = false }
  }, [])
  return go
}

export default function useSuggestions({ scanId, libraryId, list, type, agentTab, recount }) {
  // Every open one there is, and when that was asked: `{ scanId, open, states, askedAt }`.
  const [known, setKnown] = useState(null)
  // What came of deciding about one, by its id, which no other ever gets.
  const [outcomes, setOutcomes] = useState(() => new Map())
  const [refusals, setRefusals] = useState(() => new Map())
  const current = useRef({})
  current.current = { scanId }

  const look = useCallback(async () => {
    const askedAt = performance.now()
    const open = await window.electron.getOpenSuggestions(scanId).catch(() => null)
    if (!open || current.current.scanId !== scanId) return
    const states = new Map(open.map(one => [one.id, one.state]))
    setKnown(last => (last?.scanId === scanId && last.askedAt > askedAt ? last : { scanId, open, states, askedAt }))
  }, [scanId])

  const lookPaced = usePaced(look, () => LOOK_EVERY_MS)
  const countPaced = usePaced(recount, took => Math.max(LOOK_EVERY_MS, took * COUNT_REST))
  useEffect(() => window.electron.onSuggestionsChanged(event => {
    if (event.libraryId !== libraryId) return
    lookPaced()
    countPaced()
  }), [libraryId, lookPaced, countPaced])

  // How one stands. What was last heard says it, if that was asked after its item was read.
  function stateOf(suggestion, item) {
    if (known?.scanId !== scanId || !(known.askedAt >= (item.readAt ?? 0))) return suggestion.state
    return known.states.get(suggestion.id) ?? 'gone'
  }

  const unseen = known?.scanId === scanId && list.scanId === scanId && known.askedAt >= list.readAt
    ? suggestionsUnseen(known.open, {
      items: list.items, seen: list.seen, agentTab,
      before: list.offset > 0, after: list.offset + list.items.length < list.total,
    })
    : 0

  const put = set => (id, value) => set(last => new Map(last).set(id, value))
  const settle = put(setOutcomes)
  // Runs what was decided about one, and answers what came of it, or null if it was
  // refused, which is said on the suggestion itself. Once, however often it is pressed.
  const busy = useRef(new Set())
  async function decide({ id }, run) {
    if (busy.current.has(id)) return null
    busy.current.add(id)
    put(setRefusals)(id, null)
    try {
      return await run()
    } catch (err) {
      put(setRefusals)(id, err.message)
      return null
    } finally {
      busy.current.delete(id)
      look()
    }
  }

  const valuesOf = (item, fields) => {
    const now = startOf(item, type?.editFields ?? [])
    return JSON.stringify(Object.keys(fields ?? {}).map(field => now[field]))
  }

  // What came of deciding, for the item as it is now: the owner can have gone back on it
  // since, on the same card.
  function said({ id, kind, fields }, item, more) {
    const one = outcomes.get(id)
    if (!one?.isAccepted) return one ?? null
    return { ...one, text: acceptedNote(kind, item, { ...more, isUsed: valuesOf(item, fields) === one.became }) }
  }

  // For a card: everything one of its suggestions shows beside itself. `more` is what the
  // other copies of the item make of it: whether it is `stoodDown`, and `isKept`.
  function shown(suggestion, item, more) {
    const state = stateOf(suggestion, item)
    const refusal = refusals.get(suggestion.id) ?? null
    // Why it cannot be accepted is said by the state, once that is known.
    const isSaid = refusal && suggestionNote({ kind: suggestion.kind, state }) !== null
    return { state, outcome: said(suggestion, item, more), refusal: isSaid ? 'Nothing was changed.' : refusal }
  }

  return {
    look, unseen, decide, shown,
    accepted: ({ id, fields }, item) => settle(id, { became: valuesOf(item, fields), isAccepted: true }),
    dismissed: ({ id }) => settle(id, { text: DISMISSED, isAccepted: false }),
  }
}

// Keeps a click from landing on a suggestion that has only just come to lie under the
// pointer. For the list's own element.
export function useSteadyClicks() {
  const pointer = useRef(null)
  const arrived = useRef(null)
  return {
    onPointerMoveCapture: e => { pointer.current = { x: e.clientX, y: e.clientY } },
    onPointerOverCapture: e => {
      const at = pointer.current
      const button = e.target.closest('.agent-panel button')
      pointer.current = { x: e.clientX, y: e.clientY }
      if (button && at?.x === e.clientX && at.y === e.clientY) arrived.current = { button, at: performance.now() }
      else if (button) arrived.current = null
    },
    onClickCapture: e => {
      const button = e.target.closest('.agent-panel button')
      // One by the keyboard is on what has the focus.
      if (!button || e.detail === 0 || arrived.current?.button !== button) return
      if (performance.now() - arrived.current.at < TOO_SOON_MS) { e.preventDefault(); e.stopPropagation() }
    },
  }
}

// For a place whose buttons come and go by what an agent does. The focus of one that goes
// stays in the place, or the next key would be for the item with the cursor.
export function useKeptFocus() {
  const ref = useRef(null)
  const hadFocus = !!ref.current?.contains(document.activeElement)
  useLayoutEffect(() => {
    const at = document.activeElement
    if (hadFocus && ref.current && (!ref.current.contains(at) || at.disabled)) ref.current.focus({ preventScroll: true })
  })
  return ref
}

// What a screen reader is told of a text that an agent can change every second: the first
// one at once, and after that what it is by then, now and then.
export function useNowAndThen(text) {
  const [told, setTold] = useState('')
  const last = useRef(-Infinity)
  useEffect(() => {
    // Nothing is said of it going, but it is not to be found any more either.
    if (!text) setTold('')
    if (!text || text === told) return
    const id = setTimeout(() => { last.current = performance.now(); setTold(text) }, Math.max(0, last.current + SAY_EVERY_MS - performance.now()))
    return () => clearTimeout(id)
  }, [text, told])
  return told
}
