import React, { useEffect, useRef } from 'react'
import { dismissAllQuestion } from '../../shared/review.mjs'

// Asked before every open suggestion is dismissed at once. `count` is of the ones it was
// asked about, and those are the ones that go.
export default function DismissAll({ count, search, onCancel, onConfirm }) {
  const ref = useRef(null)
  const question = dismissAllQuestion(count, search)

  useEffect(() => {
    function onKey(e) {
      if (e.key === 'Escape') onCancel()
      if (e.key !== 'Tab') return
      // Round and round in here.
      e.preventDefault()
      const buttons = [...ref.current.querySelectorAll('button')]
      const at = buttons.indexOf(document.activeElement)
      buttons.at((at + (e.shiftKey ? -1 : 1)) % buttons.length).focus()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])
  // And back to where it came from, once it is over.
  useEffect(() => {
    const from = document.activeElement
    ref.current?.querySelector('.drawer-actions button')?.focus()
    return () => { (from?.disabled ? from.parentElement : from)?.focus({ preventScroll: true }) }
  }, [])

  return (
    <div className="drawer-backdrop" onClick={onCancel}>
      <div
        className="confirm-modal dismiss-all"
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={question.title}
        onClick={e => e.stopPropagation()}
      >
        <div className="drawer-header"><h3>{question.title}</h3></div>
        <div className="confirm-lead">
          <p>{question.text}</p>
          <p>Nothing about your items changes. The same suggestion made again stays dismissed.</p>
        </div>
        <div className="drawer-actions">
          <button onClick={onCancel}>Cancel</button>
          <button className="primary" onClick={onConfirm}>{question.label}</button>
        </div>
      </div>
    </div>
  )
}
