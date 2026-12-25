import React, { useId, useLayoutEffect, useRef } from 'react'
import PathDiff from './PathDiff'
import { startOf } from '../../shared/fields.mjs'
import { suggestionLead, suggestionNote, acceptLabel, acceptNote, broughtNote, canDismiss } from '../../shared/review.mjs'

// What an agent suggests about an item, on its card.
//
// The name and the reason are an agent's own, which may have them from a file name or a
// web page: text, each in a box or quotation of its own, and never a sentence of ours.
//
// `state` is how it stands by the last that was heard, which can be later than the card.
// `outcome` is what the owner made of it, and `refusal` why that could not be done. The
// panel keeps the height it had through all of that, so that nothing below it moves up
// under a pointer that has only just been clicked.
export default function AgentSuggestion({ suggestion, item, type, state, outcome, refusal, onAccept, onDismiss }) {
  const { id, kind, reason } = suggestion
  const lead = suggestionLead(suggestion)
  const leadId = useId()
  const isOpen = state === 'open' && !outcome
  const note = outcome?.text ?? suggestionNote({ kind, state })

  const ref = useRef(null)
  const noteRef = useRef(null)
  const height = useRef(0)
  // The item as it was when this could be accepted, which is what it goes on showing.
  const about = useRef(null)
  if (isOpen) about.current = item
  // Whether the focus is in here as this is drawn: what has it may be gone afterwards.
  const hadFocus = !!ref.current?.contains(document.activeElement)
  useLayoutEffect(() => {
    if (isOpen) height.current = ref.current.getBoundingClientRect().height
    // The button that was pressed has gone, and the focus with it.
    else if (hadFocus && !ref.current.contains(document.activeElement)) noteRef.current?.focus({ preventScroll: true })
  })

  // The list puts its cursor on a card that is pressed, and scrolls to it, which would have
  // the button gone from under the pointer before it is let go.
  const keepStill = e => { if (e.target.closest('button')) e.stopPropagation() }

  return (
    <div
      role="group"
      className={`agent-panel${isOpen ? '' : ' settled'}`}
      ref={ref}
      aria-labelledby={leadId}
      data-suggestion={id}
      style={!isOpen && height.current ? { minHeight: height.current } : undefined}
      onMouseDown={keepStill}
    >
      <p className="agent-lead" id={leadId}>
        {lead.before}{' '}{lead.name && <>“<bdi className="agent-name">{lead.name}</bdi>” </>}{lead.after}
      </p>
      <blockquote className="agent-reason" dir="auto">“{reason}”</blockquote>

      {about.current && kind === 'rematch' && (
        <Rematch suggestion={suggestion} item={about.current} type={type} isUsed={!!outcome?.isAccepted} />
      )}

      {/* One row whatever has become of it, so that the panel does not grow either. */}
      <div className="agent-acts">
        {isOpen && <button className="agent-accept" onClick={() => onAccept(suggestion)}>{acceptLabel(kind)}</button>}
        {(isOpen || (!outcome && canDismiss(state))) && <button onClick={() => onDismiss(suggestion)}>Dismiss</button>}
        {isOpen && !refusal && <span className="agent-hint">{acceptNote(kind)}</span>}
        {(note || refusal) && (
          <p className="agent-note" ref={noteRef} tabIndex={-1}>
            {refusal && !outcome && <span className="agent-refusal" role="alert">{refusal}</span>}{' '}{note}
          </p>
        )}
      </div>
    </div>
  )
}

// What would be different, and where it would go. What the item has now is read off the
// card, which an edit may have changed since the suggestion was read.
function Rematch({ suggestion, item, type, isUsed }) {
  const { fields, coverUrl, brings, proposedRelativePath: to } = suggestion
  const editFields = type?.editFields ?? []
  const now = startOf(item, editFields)
  const changed = editFields.filter(({ id }) => fields?.[id] != null && fields[id] !== now[id])
  const cover = item.metadata?.coverUrl ?? null
  const showCovers = !!coverUrl && coverUrl !== cover
  const brought = broughtNote(brings)
  const same = to === item.relativePath

  return (
    <>
      <table className="agent-fields">
        <thead>
          <tr><td /><th scope="col">{isUsed ? 'Before' : 'Now'}</th><th scope="col">With this match</th></tr>
        </thead>
        <tbody>
          {changed.map(({ id, label }) => (
            <tr key={id}>
              <th scope="row">{label}</th>
              <Value text={now[id]} />
              <Value text={fields[id]} isNew />
            </tr>
          ))}
          {showCovers && (
            <tr>
              <th scope="row">Cover</th>
              <td>{cover ? <img src={cover} alt="The cover it has now" /> : <em>none</em>}</td>
              <td><img src={coverUrl} alt="The cover it would have" /></td>
            </tr>
          )}
        </tbody>
      </table>
      {brought && <p className="agent-aside">{brought}</p>}
      <div className="agent-path">
        <p className="agent-aside">
          {!to ? 'No move would be proposed.' : isUsed ? 'Where that has it go:' : same ? 'It would stay where it is:' : to === item.proposedRelativePath ? 'It would go where it is proposed to go now:' : 'It would go somewhere else than is proposed now:'}
        </p>
        {to && <PathDiff roles={type?.roles} from={item.relativePath} to={same ? null : to} />}
      </div>
    </>
  )
}

const Value = ({ text, isNew = false }) => (
  <td className={isNew ? 'agent-new' : undefined}>{text ? <bdi>{text}</bdi> : <em>none</em>}</td>
)
