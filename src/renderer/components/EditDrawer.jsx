import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import { valueAt, startOf, editFrom, pickedFrom, recordNote, validate } from '../../shared/fields.mjs'

// Override an item's metadata by hand, or by picking a different match from the
// provider. Typing only ever previews — nothing is written until Apply — so
// Cancel genuinely discards. Sanitisation and path validation stay in the main
// process; this is just the form.
//
// Which fields the form has is the media type's answer, down to what a valid
// one looks like: a book is edited by author, series and ASIN, a film by year,
// edition and IMDb id. Nothing here names any of them.
//
// What is sent, to preview and to apply alike, is what was changed and nothing
// else: see `editFrom`.

// A pasted provider URL ends in the id's own path segment
// (.../Honourbound-Audiobook/B01HIRMCAI) and a pasted bare id is just that
// segment on its own — either way, splitting on `/` and testing each piece
// against the id field's own `pattern` finds it. Reusing that pattern (the
// same one editFields already validates the ASIN box against) is what keeps
// this generic rather than knowing Audible's id shape by name.
function extractProviderId(raw, pattern) {
  const text = String(raw ?? '').trim()
  if (!text || !pattern) return null
  const re = new RegExp(pattern, 'i')
  const segments = text.split(/[?#]/)[0].split('/').map(s => s.trim()).filter(Boolean)
  for (let i = segments.length - 1; i >= 0; i--) {
    if (re.test(segments[i])) return segments[i]
  }
  return null
}

const REPLACED = 'This library has been scanned again since you opened this, so it can no longer be applied. What you typed is still here to copy. Close this, then edit the item again.'
const GONE = 'This item is not in the current scan any more. Re-scan, then try again.'

// `replaced` is the scan it was opened in no longer being the library's newest. It stays
// open, since what was typed is nowhere else.
export default function EditDrawer({ item, type, libraryId, scanId, replaced = false, onClose, onApplied }) {
  const editFields = type?.editFields ?? []
  const [start] = useState(() => startOf(item, editFields))
  const [fields, setFields] = useState(start)
  // What was taken from a search result, if one was picked.
  const [picked, setPicked] = useState(null)

  const [searchQuery, setSearchQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [searchResults, setSearchResults] = useState(null)
  const [searchError, setSearchError] = useState(null)

  const unchanged = item.proposedPath ?? item.path
  const [preview, setPreview] = useState(unchanged)
  const [previewing, setPreviewing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [previewError, setPreviewError] = useState(null)
  const [saveError, setSaveError] = useState(null)

  const drawerRef = useRef(null)

  // A search result summarised the way the review card summarises an item, so
  // the two read the same and neither knows what it is looking at.
  const card = type?.card ?? {}
  const pillFor = r => {
    const pill = valueAt(r, card.pill)
    if (!pill) return null
    const detail = valueAt(r, card.pillDetail?.field)
    return detail ? `${pill} ${card.pillDetail.prefix ?? ''}${detail}` : String(pill)
  }

  const errors = validate(fields, editFields, start)
  const hasErrors = Object.keys(errors).length > 0
  const edit = useMemo(() => editFrom(start, fields, picked), [start, fields, picked])
  const dirty = Object.keys(edit).length > 0

  function set(key, value) {
    setFields(f => ({ ...f, [key]: value }))
  }

  const requestClose = useCallback(() => {
    if (dirty && !confirm('Discard your changes to this match?')) return
    onClose()
  }, [dirty, onClose])

  // Preview only. This never writes to the session, so abandoning the drawer
  // leaves the saved proposal exactly as it was.
  useEffect(() => {
    if (hasErrors || replaced) return
    if (!dirty) {
      setPreview(unchanged)
      setPreviewError(null)
      return
    }
    let cancelled = false
    const t = setTimeout(async () => {
      setPreviewing(true)
      try {
        const result = await window.electron.previewProposal(scanId, item.path, edit)
        if (cancelled) return
        // No answer is an item the scan no longer holds. The destination
        // already on show must not stand as though it were this one's.
        setPreviewError(result ? null : GONE)
        if (result?.proposedPath) setPreview(result.proposedPath)
      } catch (err) {
        if (!cancelled) setPreviewError(err.message)
      } finally {
        if (!cancelled) setPreviewing(false)
      }
    }, 250)
    return () => { cancelled = true; clearTimeout(t); setPreviewing(false) }
  }, [item.path, unchanged, edit, dirty, hasErrors, replaced])

  useEffect(() => {
    function onKey(e) {
      if (e.key === 'Escape') { e.stopPropagation(); requestClose() }
    }
    const node = drawerRef.current
    node?.addEventListener('keydown', onKey)
    return () => node?.removeEventListener('keydown', onKey)
  }, [requestClose])

  // Once. `onClose` is new on every render of the app, which a scan running behind this
  // causes constantly, and would take the focus out of the box being typed in.
  useEffect(() => { drawerRef.current?.querySelector('input')?.focus() }, [])

  // A pasted link or id is unambiguous, so it skips fuzzy search entirely —
  // exactly the fast path for when a human has already gone and confirmed the
  // right one themselves. Detection needs no network call: the id field's own
  // `pattern` (already sent for its own validation) says what one looks like.
  const idPattern = editFields.find(f => f.id === type?.idField)?.pattern

  const searchFrom = fields[type?.searchFrom] ?? ''

  async function runSearch() {
    // Enter in the box gets here too, whatever the button says.
    if (searching) return
    setSearching(true)
    setSearchError(null)
    try {
      await search()
    } catch (err) {
      setSearchError(err.message)
      setSearchResults(null)
    } finally {
      setSearching(false)
    }
  }

  async function search() {
    const raw = searchQuery.trim()
    const pastedId = raw ? extractProviderId(raw, idPattern) : null
    if (pastedId) {
      const res = await window.electron.fetchMetadataById(libraryId, pastedId)
      if (res?.metadata) {
        setSearchResults([{ ...res.metadata, matchScore: 1 }])
      } else {
        setSearchError(res?.error ?? `No ${type?.idLabel ?? 'match'} found for that.`)
        setSearchResults([])
      }
      return
    }

    const q = raw || searchFrom
    // What it starts from is the type's: a show or an album, where the item is part
    // of one. So is what narrows it — an author for a book, a year for a film.
    const narrow = type?.searchWith ? (fields[type.searchWith] || null) : null
    const res = await window.electron.searchMetadata(libraryId, q, narrow)
    setSearchError(res.error)
    setSearchResults(res.results)
  }

  function pickResult(r) {
    const taken = pickedFrom(r, item, type)
    setPicked(taken)
    setFields(f => ({ ...f, ...taken.fields }))
  }

  async function handleApply() {
    if (hasErrors || replaced) return
    setSaving(true)
    setSaveError(null)
    try {
      const updated = await window.electron.rebuildProposal(scanId, item.path, edit)
      if (!updated) throw new Error(GONE)
      onApplied?.(updated)
      onClose()
    } catch (err) {
      setSaveError(err.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="drawer-backdrop" onClick={requestClose}>
      <div
        className="drawer"
        ref={drawerRef}
        role="dialog"
        aria-modal="true"
        aria-label="Edit match"
        onClick={e => e.stopPropagation()}
      >
        <div className="drawer-header">
          <h3>Edit match</h3>
          <button onClick={requestClose}>Close</button>
        </div>

        <div className="drawer-section">
          <div className="drawer-label">Current folder</div>
          <code className="drawer-path">{item.path}</code>
        </div>

        <div className="drawer-section">
          <div className="drawer-label">Search {type?.service ?? 'the provider'}</div>
          <div className="drawer-row">
            <input
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              placeholder={
                idPattern
                  ? `Search, or paste a link / ${type.idLabel}… (default: "${searchFrom}")`
                  : `Search… (default: "${searchFrom}")`
              }
              onKeyDown={e => e.key === 'Enter' && runSearch()}
            />
            <button onClick={runSearch} disabled={searching}>
              {searching ? 'Searching…' : 'Search'}
            </button>
          </div>
          {searchError && <p className="error-msg">Lookup failed: {searchError}</p>}
          {searchResults && searchResults.length === 0 && (
            <p className="drawer-empty">No results.</p>
          )}
          {searchResults && searchResults.length > 0 && (
            <div className="search-results">
              {searchResults.map((r, i) => (
                <button key={r[type?.idField] ?? i} className="search-result" onClick={() => pickResult(r)}>
                  <div className="search-result-title">
                    {valueAt(r, card.title ?? 'title')}
                    {typeof r.matchScore === 'number' && (
                      <span className="search-result-score">{Math.round(r.matchScore * 100)}%</span>
                    )}
                  </div>
                  <div className="search-result-sub">
                    {[
                      valueAt(r, card.byline) ?? '—',
                      pillFor(r),
                      type?.idField ? r[type.idField] : null,
                    ].filter(Boolean).join(' · ')}
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="drawer-section">
          <div className="drawer-label">Overrides</div>
          <div className="drawer-grid">
            {editFields.map(field => (
              <Field
                key={field.id}
                label={field.label}
                value={fields[field.id] ?? ''}
                onChange={v => set(field.id, v)}
                placeholder={field.placeholder}
                error={errors[field.id]}
                note={recordNote(item, field, fields[field.id], picked)}
              />
            ))}
          </div>
        </div>

        <div className="drawer-section">
          <div className="drawer-label">New destination {previewing ? '…' : ''}</div>
          {hasErrors
            ? <p className="drawer-empty">Fix the fields above to see the destination.</p>
            : previewError
              ? <p className="error-msg">No destination: {previewError}</p>
              : <code className="drawer-path to">{preview}</code>}
        </div>

        {replaced && <p className="error-msg" role="alert">{REPLACED}</p>}
        {saveError && !replaced && <p className="error-msg" role="alert">Not applied: {saveError}</p>}

        <div className="drawer-actions">
          <button onClick={requestClose}>Cancel</button>
          <button className="primary" onClick={handleApply} disabled={saving || hasErrors || !dirty || replaced}>
            {saving ? 'Saving…' : 'Apply'}
          </button>
        </div>
      </div>
    </div>
  )
}

function Field({ label, value, onChange, placeholder, error, note }) {
  return (
    <label className={error ? 'field-error' : undefined}>
      {label}
      <input value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder} spellCheck={false} />
      {error && <span className="field-error-msg">{error}</span>}
      {note && <span className="field-note">{note}</span>}
    </label>
  )
}
