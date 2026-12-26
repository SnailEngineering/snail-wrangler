import React, { useEffect, useMemo, useRef, useState } from 'react'
import PathDiff from './PathDiff'
import { movesPage, MOVES_PER_PAGE } from '../../shared/review.mjs'

// Last stop before anything moves on disk. Pressing "Fix N items" used to
// start renaming folders on the NAS immediately; for a bulk, hard-to-inspect
// filesystem operation one deliberate confirmation is worth the extra click.
//
// It states the scale, calls out the parts worth a second look, and shows the
// moves themselves rather than only a count: every one of them, a page at a
// time, since a batch can be several thousand tracks.

const LOW_CONFIDENCE = 0.8

// "Books" → "book". The type names its unit in the plural, which is what the
// home card wants; this dialog talks about one at a time.
const one = type => (type?.unit ?? 'Item').replace(/s$/i, '').toLowerCase()

// What one operation moves: a folder for a book or a film, a file for an
// episode or a track.
const moving = (type, n) => {
  const noun = type?.capabilities?.moves === 'file' ? 'file' : 'folder'
  return `${n.toLocaleString()} ${noun}${n !== 1 ? 's' : ''}`
}

const MOST_EXTRAS = 200

// What is beside the items that move. Closed until asked for: it is named for its folder,
// and the moves themselves are what is to be looked over.
function Extras({ title, rows, type, children }) {
  if (rows.length === 0) return null
  return (
    <details className="confirm-extras">
      <summary>{title(rows.length)}</summary>
      <p className="confirm-more">{children}</p>
      <div className="confirm-extras-list" tabIndex={0}>
        {rows.slice(0, MOST_EXTRAS).map(one => (
          <div key={one.from} className="confirm-row">
            <PathDiff from={one.relFrom} to={one.relTo} roles={type?.roles} />
            {one.reason && <p className="confirm-more">Stays: {one.reason}.</p>}
          </div>
        ))}
        {rows.length > MOST_EXTRAS && <p className="confirm-more">And {(rows.length - MOST_EXTRAS).toLocaleString()} more.</p>}
      </div>
    </details>
  )
}

// `scanning` is the library being scanned again behind this. Nothing is moved while it
// is, and this closes if that comes to a new list. `waiting` is how many are approved and
// not in here, being looked up still.
export default function ConfirmMoves({ items, waiting = 0, extras = { moves: [], kept: [] }, type, scanning = false, onCancel, onConfirm }) {
  const ref = useRef(null)
  const listRef = useRef(null)
  const cancelRef = useRef(null)
  const moveRef = useRef(null)
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)

  useEffect(() => {
    function onKey(e) { if (e.key === 'Escape') onCancel() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  // Once. `onCancel` is new on every render of the app, which lookups running
  // behind this dialog cause constantly, and would take the focus each time.
  useEffect(() => { ref.current?.querySelector('button')?.focus() }, [])

  // A button that is disabled keeps the keyboard from everything.
  useEffect(() => {
    const at = document.activeElement
    if (scanning && (at === moveRef.current || !ref.current?.contains(at))) cancelRef.current?.focus()
  }, [scanning])

  const uncertain = items.filter(b => (b.confidence ?? 0) < LOW_CONFIDENCE)
  // Identified without the provider's own id — a title search alone.
  const noId = items.filter(b => !b.metadata?.[type?.idField ?? 'id'])
  const renamed = items.reduce((n, b) => n + (b.diff?.files?.length ?? 0), 0)
  const shown = useMemo(() => movesPage(items, { query, page }), [items, query, page])
  useEffect(() => { listRef.current?.scrollTo(0, 0) }, [shown.page, query])

  return (
    <div className="drawer-backdrop" onClick={onCancel}>
      <div
        className="confirm-modal"
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label="Confirm moves"
        onClick={e => e.stopPropagation()}
      >
        <div className="drawer-header">
          <h3>Move {moving(type, items.length)}?</h3>
          <button onClick={onCancel}>Close</button>
        </div>

        <p className="confirm-lead">
          This renames and relocates {type?.capabilities?.moves === 'file' ? 'files' : 'folders'} in your library.{' '}
          {type?.capabilities?.renamesFiles === false &&
            <>Files inside each {one(type)} folder are never touched.{' '}</>}
          {renamed > 0 && <>It also renames {renamed.toLocaleString()} file{renamed === 1 ? '' : 's'} inside them.{' '}</>}
          Every move is journaled to <code>moves.log</code> and can be reverted from
          Move history.
        </p>

        {(uncertain.length > 0 || noId.length > 0) && (
          <div className="confirm-warnings">
            {uncertain.length > 0 && (
              <div>
                <strong>{uncertain.length}</strong> {uncertain.length === 1 ? 'match is' : 'matches are'} below
                {' '}{Math.round(LOW_CONFIDENCE * 100)}% confidence.
              </div>
            )}
            {noId.length > 0 && (
              <div>
                <strong>{noId.length}</strong> {noId.length === 1 ? `${one(type)} has` : 'items have'} no
                {' '}{type?.idLabel ?? 'provider ID'}, so {noId.length === 1 ? 'it was' : 'they were'} identified
                by title search alone.
              </div>
            )}
          </div>
        )}

        {items.length > MOVES_PER_PAGE && (
          <div className="confirm-nav">
            <input
              className="library-search"
              value={query}
              onChange={e => { setQuery(e.target.value); setPage(0) }}
              onKeyDown={e => { if (e.key === 'Escape' && query) { e.stopPropagation(); setQuery(''); setPage(0) } }}
              placeholder="Find in these moves…"
              aria-label="Find in these moves"
              spellCheck={false}
            />
            <button onClick={() => setPage(shown.page - 1)} disabled={shown.page === 0}>Previous</button>
            <span className="confirm-more" role="status">
              {shown.from.toLocaleString()}–{shown.to.toLocaleString()} of {shown.total.toLocaleString()}
            </span>
            <button onClick={() => setPage(shown.page + 1)} disabled={shown.page >= shown.pages - 1}>Next</button>
          </div>
        )}
        {query.trim() && (
          <p className="confirm-more">
            Finding only narrows this list. All {items.length.toLocaleString()} will be moved.
          </p>
        )}

        <div className="confirm-list" ref={listRef} tabIndex={0} aria-label="Moves">
          {shown.rows.map(b => (
            <div key={b.path} className="confirm-row">
              <PathDiff from={b.relativePath} to={b.proposedRelativePath} roles={type?.roles} />
              {b.diff?.files?.map(file => (
                <div className="item-file" key={file.from}>
                  <code className="item-file-from">{file.from}</code>
                  <code className="item-file-to">{file.to}</code>
                </div>
              ))}
            </div>
          ))}
          {shown.total === 0 && <p className="confirm-more">None of these moves match “{query.trim()}”.</p>}
        </div>

        <Extras title={n => `${n.toLocaleString()} other ${n === 1 ? 'thing goes' : 'things go'} along`} rows={extras.moves} type={type}>
          Artwork, notes and whatever else is in folders that everything leaves. Undoing puts it all back.
        </Extras>
        <Extras title={n => `${n.toLocaleString()} ${n === 1 ? 'stays' : 'stay'} behind`} rows={extras.kept} type={type}>
          Nothing is ever put over a file that is there.
        </Extras>

        {waiting > 0 && (
          <p className="confirm-more">
            {waiting.toLocaleString()} more {waiting === 1 ? 'is' : 'are'} approved and still being looked up.{' '}
            {waiting === 1 ? 'It is' : 'They are'} not moved now, and {waiting === 1 ? 'stays' : 'stay'} approved.
          </p>
        )}

        {scanning && (
          <p className="confirm-more" role="status">
            This library is being scanned again. Nothing can be moved until that is over, and if it
            finds a new list you will be asked to look that over first.
          </p>
        )}

        <div className="drawer-actions">
          <button ref={cancelRef} onClick={onCancel}>Cancel</button>
          <button ref={moveRef} className="primary" onClick={onConfirm} disabled={scanning}>
            Move {moving(type, items.length)}
          </button>
        </div>
      </div>
    </div>
  )
}
