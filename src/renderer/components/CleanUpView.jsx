import React, { useState, useEffect } from 'react'
import ConfirmButton from './ConfirmButton'
import { count, size } from '../format'

// Every file can be looked at, but not all laid out at once.
const SHOWN_AT_ONCE = 300

const files = n => `${count(n)} file${n === 1 ? '' : 's'}`

// What operating systems have left in a library's folders, and a button to delete it.
// Nothing goes that is not in the list on show.
export default function CleanUpView({ libraryId, name, walking, onBack }) {
  const [found, setFound] = useState(null)
  const [shown, setShown] = useState(SHOWN_AT_ONCE)
  const [deleting, setDeleting] = useState(false)
  const [progress, setProgress] = useState(null)
  const [result, setResult] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => {
    look()
    const off = window.electron.onClutterProgress(event => { if (event.libraryId === libraryId) setProgress(event) })
    return () => { off(); window.electron.stopFindingClutter(libraryId) }
  }, [libraryId])

  async function look() {
    setFound(null)
    setProgress(null)
    setShown(SHOWN_AT_ONCE)
    try {
      const next = await window.electron.findClutter(libraryId)
      if (next) setFound(next)
    } catch (err) {
      setError(err.message)
    }
  }

  function lookAgain() {
    setError(null)
    setResult(null)
    look()
  }

  async function remove() {
    setDeleting(true)
    setError(null)
    setProgress(null)
    try {
      setResult(await window.electron.deleteClutter(libraryId, found.token))
    } catch (err) {
      setError(err.message)
    } finally {
      setDeleting(false)
    }
    await look()
  }

  const looking = !found && !error
  const status = found ? `${files(found.count)}, ${size(found.bytes)}`
    : looking ? `Looking…${progress?.phase === 'looking' ? ` ${count(progress.done)} so far` : ''}` : ''

  return (
    <div className="history-view">
      <div className="library-header">
        <div className="library-title-row">
          <button className="back-btn" onClick={onBack} disabled={deleting} title="Back" aria-label="Back">←</button>
          <div>
            <div className="library-stats">Clean up {name}</div>
            <div className="library-sub-stats" role="status">{status}</div>
          </div>
        </div>
        <div className="history-actions">
          <button onClick={lookAgain} disabled={looking || deleting}>Look again</button>
          {found?.count > 0 && (
            <ConfirmButton
              className="danger-btn"
              onConfirm={remove}
              busy={deleting}
              disabled={walking}
              busyLabel={progress?.phase === 'deleting' ? `Deleting ${count(progress.done)} of ${count(progress.total)}…` : 'Deleting…'}
              confirmLabel={`Confirm: delete ${files(found.count)}`}
            >
              Delete {files(found.count)}
            </ConfirmButton>
          )}
        </div>
      </div>

      <p className="config-hint">
        Files that macOS and Windows leave behind: folder view settings, thumbnail caches and the <code>._</code> files
        a Mac writes to a network drive. Your media, artwork and subtitles are never among them. Finder tags kept in
        a <code>._</code> file go with it. Deleting cannot be undone.
      </p>

      {walking && <div className="notice notice-info">This library is being scanned. It can be cleaned up once that has finished.</div>}
      {error && <p className="error-msg library-error" role="alert">{error}</p>}

      {result && (
        <div className="undo-result" role="status">
          Deleted {files(result.deleted)}, {size(result.bytes)}.
          {result.gone > 0 && ` ${files(result.gone)} had already gone or changed, and ${result.gone === 1 ? 'was' : 'were'} left alone.`}
          {result.stopped && ' It was stopped before the end.'}
          {result.failed.length > 0 && (
            <div className="failures">
              {result.failed.slice(0, SHOWN_AT_ONCE).map(f => (
                <div key={f.file} className="failure-row"><code title={f.file}>{f.file}</code><span>{f.reason}</span></div>
              ))}
              {result.failed.length > SHOWN_AT_ONCE && <div>and {count(result.failed.length - SHOWN_AT_ONCE)} more</div>}
            </div>
          )}
        </div>
      )}

      {found?.unread > 0 && (
        <div className="notice notice-info">{count(found.unread)} folder{found.unread === 1 ? '' : 's'} could not be read, so what is in there is not counted.</div>
      )}
      {found?.count === 0 && <p className="list-empty">Nothing to clean up.</p>}
      {found?.count > 0 && (
        <>
          <ul className="clutter-kinds">
            {found.kinds.map(k => <li key={k.name}><code>{k.name}</code> {files(k.count)}, {size(k.bytes)}</li>)}
          </ul>
          <ul className="history-entries clutter-files">
            {found.files.slice(0, shown).map(file => <li key={file} className="history-entry"><code>{file}</code></li>)}
          </ul>
          {found.count > shown && (
            <button className="link-btn" onClick={() => setShown(n => n + SHOWN_AT_ONCE)}>
              Show more ({count(found.count - shown)} left)
            </button>
          )}
        </>
      )}
    </div>
  )
}
