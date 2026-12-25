import React, { useState, useEffect } from 'react'
import { count, scanTime } from '../format'

const SHOWN_AT_ONCE = 300

// The groups an album can be in, in the order worth reading them.
const GROUPS = [
  { id: 'redundant', label: 'Poor image file, good art inside', hint: 'Every track has good art inside it, so the small image file adds nothing.' },
  { id: 'poor', label: 'Only poor art', hint: 'There is art, in the tracks or beside them, and none of it is 500 pixels across.' },
  { id: 'partial', label: 'Good art in some tracks', hint: 'Some tracks have good art inside and others do not, and there is no good image file.' },
  { id: 'none', label: 'No art', hint: 'Nothing inside the tracks, and no cover beside them. Any other images are counted, since one may be the cover.' },
  { id: 'unknown', label: 'Could not tell', hint: 'A track or an image could not be read or measured.' },
  { id: 'good', label: 'Good art', hint: 'Good art inside every track, or a good image file.' },
]

const albums = n => `${count(n)} album${n === 1 ? '' : 's'}`

function describe({ tracks, withArt, inside, covers, file, others }) {
  const px = n => (n ? `${n}px` : 'size unknown')
  return [
    withArt === 0 ? 'none inside' : `inside ${withArt === tracks ? 'every track' : `${withArt} of ${tracks} tracks`}, ${px(inside)}`,
    covers === 0 ? 'no cover file' : `cover file ${px(file)}`,
    ...(others > 0 ? [`${count(others)} other image${others === 1 ? '' : 's'}`] : []),
  ].join(' · ')
}

// What art the albums of a library have. It only reads, and there is nothing to press
// that changes a file.
export default function ArtView({ libraryId, name, walking, onBack }) {
  const [state, setState] = useState(null)
  const [group, setGroup] = useState(null)
  const [shown, setShown] = useState(SHOWN_AT_ONCE)
  const [error, setError] = useState(null)

  const attempt = async ask => {
    setError(null)
    try { setState(await ask()) } catch (err) { setError(err.message) }
  }
  const read = () => attempt(() => window.electron.getArtReport(libraryId))

  useEffect(() => {
    read()
    const unProgress = window.electron.onArtProgress(({ libraryId: id, done, total }) => {
      if (id === libraryId) setState(prev => (prev?.running ? { ...prev, done, total } : prev))
    })
    const unDone = window.electron.onArtDone(event => { if (event.libraryId === libraryId) read() })
    return () => { unProgress(); unDone() }
  }, [libraryId])

  const start = () => attempt(() => window.electron.startArtReport(libraryId))
  const stop = () => attempt(async () => {
    await window.electron.stopArtReport(libraryId)
    return window.electron.getArtReport(libraryId)
  })

  const report = state?.report
  const by = Object.fromEntries(GROUPS.map(g => [g.id, report?.albums.filter(a => a.group === g.id) ?? []]))
  const open = GROUPS.find(g => g.id === group && by[g.id].length > 0) ?? GROUPS.find(g => by[g.id].length > 0)
  const list = open ? by[open.id] : []
  const status = state?.running
    ? (state.total ? `Reading ${count(state.done)} of ${count(state.total)} tracks…` : 'Finding the tracks…')
    : report ? `${albums(report.albums.length)} · ${scanTime(report.finishedAt)}` : ''

  return (
    <div className="history-view">
      <div className="library-header">
        <div className="library-title-row">
          <button className="back-btn" onClick={onBack} title="Back" aria-label="Back">←</button>
          <div>
            <div className="library-stats">Album art in {name}</div>
            <div className="library-sub-stats" role="status">{status}</div>
          </div>
        </div>
        <div className="history-actions">
          {state?.running
            ? <button onClick={stop}>Stop</button>
            : <button onClick={start} disabled={!state || walking}>{report ? 'Look again' : 'Start report'}</button>}
        </div>
      </div>

      <p className="config-hint">
        Reads every track to see what art is inside it, which can take a while. It goes on if you leave this screen, and
        the result is kept until you quit. <strong>Nothing is changed.</strong>
      </p>

      {walking && <div className="notice notice-info">This library is being scanned. The report can be started once that has finished.</div>}
      {(error ?? state?.error) && <p className="error-msg library-error" role="alert">{error ?? state.error}</p>}

      {report?.albums.length === 0 && <p className="list-empty">No albums found.</p>}
      {open && (
        <>
          <div className="art-groups">
            {GROUPS.filter(g => by[g.id].length > 0).map(g => (
              <button key={g.id} aria-pressed={g === open} onClick={() => { setGroup(g.id); setShown(SHOWN_AT_ONCE) }}>
                {g.label} ({count(by[g.id].length)})
              </button>
            ))}
          </div>
          <p className="config-hint">{open.hint}</p>
          <ul className="history-entries clutter-files">
            {list.slice(0, shown).map(a => (
              <li key={a.folder} className="history-entry"><code>{a.folder}</code><span className="art-facts">{describe(a)}</span></li>
            ))}
          </ul>
          {list.length > shown && (
            <button className="link-btn" onClick={() => setShown(n => n + SHOWN_AT_ONCE)}>Show more ({count(list.length - shown)} left)</button>
          )}
        </>
      )}
    </div>
  )
}
