import React from 'react'
import PathDiff from './PathDiff'
import AgentSuggestion from './AgentSuggestion'
import { valueAt } from '../../shared/fields.mjs'
import { fileMoves } from '../../shared/sidecars.mjs'
import { standing, standingInputs } from '../../shared/review.mjs'
import { duplicateLead, duplicateNote } from '../../shared/duplicates.mjs'

const SEVERITY_CLASS = { error: 'sev-error', warning: 'sev-warning', info: 'sev-info' }

// Paths here are library-relative and shown by name only; the folder they sit
// in is what PathDiff above them is already saying.
const basename = p => String(p ?? '').split(/[\\/]/).pop()

// What each component of a path difference means in plain words, so the card
// says why a move is being proposed rather than leaving the user to compare two
// long strings character by character. The words are the media type's — this
// card does not know what an Audible ID is.
function describeDiff(diff, type) {
  if (!diff || !type) return []
  return (type.diffOrder ?? [])
    .filter(key => diff[key])
    .map(key => type.diffLabels?.[key])
    .filter(Boolean)
}

export default function ItemCard({
  item, type, approved, onToggle, onEdit, index, focused, onFocus,
  suppressed, duplicate, onChooseKeeper, onIgnore,
  suggestionShown, onAccept, onDismiss,
}) {
  const { metadata, issues, confidence, diff } = item

  // Which metadata fills the card's three slots is the type's answer: a book
  // shows its series and its author, a film its year and its director. The
  // card itself knows neither.
  const card = type?.card ?? {}
  const pill = valueAt(metadata, card.pill)
  const pillDetail = valueAt(metadata, card.pillDetail?.field)
  const byline = valueAt(metadata, card.byline)

  // An item that is a file moves more than itself: its subtitles, its .nfo,
  // its artwork all travel with it and are renamed to match. Approving is
  // still one decision about the item — these rows say what that decision
  // actually touches, because it is more than the line above them shows.
  const files = item.kind === 'file'
    ? fileMoves({ from: item.relativePath, to: item.proposedRelativePath, sidecars: item.sidecars })
    : (item.diff?.files ?? [])
  const hasIssues = issues?.length > 0
  const inputs = standingInputs(item, { duplicate, suppressed })
  const { canFix, standDown } = inputs
  const state = standing(item, { ...inputs, remarks: type?.remarks })

  let cardClass = 'item-card'
  if (focused) cardClass += ' focused'
  if (standDown || item.ignored) cardClass += ' stood-down'
  if (item.ignored) cardClass += ' ignored'
  else if (item.pending) cardClass += ' pending'
  else if (canFix && approved) cardClass += ' has-issues approved'
  else if (hasIssues && state !== 'correct') cardClass += ' has-issues'
  else if (state !== 'unidentified') cardClass += ' clean'

  return (
    <div className={cardClass} data-index={index} onMouseDown={onFocus}>
      {metadata?.coverUrl ? (
        <img className="cover-img" src={metadata.coverUrl} alt="" loading="lazy" />
      ) : (
        <div className="cover-placeholder" aria-hidden="true">{card.placeholder ?? '📁'}</div>
      )}

      <div className="card-body">
        {metadata ? (
          <>
            <div className="item-title-line">
              <span className="item-title">
                {valueAt(metadata, card.title ?? 'title') || item.folderName}
              </span>
              {pill && (
                <span className="item-series">
                  {pill}{pillDetail ? ` ${card.pillDetail.prefix ?? ''}${pillDetail}` : ''}
                </span>
              )}
            </div>
            <div className="item-author">{byline ?? '—'}</div>
          </>
        ) : (
          <div className="item-title">{item.folderName}</div>
        )}

        {(hasIssues || item.multiDisc || item.edited) && (
          <div className="badges">
            {issues?.map(issue => (
              <span key={issue.code} className={`badge ${SEVERITY_CLASS[issue.severity] ?? ''}`}>
                {issue.label}
              </span>
            ))}
            {item.multiDisc && (
              <span className="badge sev-info">{item.discCount} discs</span>
            )}
            {item.edited && <span className="badge sev-info">Edited</span>}
          </div>
        )}

        <PathDiff
          roles={type?.roles}
          from={item.relativePath}
          to={canFix ? item.proposedRelativePath : null}
          summary={canFix ? describeDiff(diff, type) : null}
        />

        {(files.length > 1 || item.diff?.files) && (
          <div className="item-files">
            <span className="item-files-label">
              {item.kind !== 'file' ? `Renames ${files.length} file${files.length === 1 ? '' : 's'} in this folder`
                : canFix ? `Moves ${files.length} files together` : `${files.length} files`}
            </span>
            {files.map(file => (
              <div className="item-file" key={file.from}>
                <code className="item-file-from">{basename(file.from)}</code>
                {canFix && file.to && basename(file.to) !== basename(file.from) && (
                  <code className="item-file-to">{basename(file.to)}</code>
                )}
              </div>
            ))}
          </div>
        )}

        {duplicate && (
          <div className="dup-panel">
            <div className="dup-lead">
              {duplicateLead(duplicate)}
            </div>
            {duplicate.others.map(other => (
              <div key={other.path} className="dup-other">
                <code>{other.relativePath}</code>
                {other.ignored ? <span className="no-fix-note">Ignored</span> : (
                  <button
                    className="link-btn"
                    onClick={() => onChooseKeeper?.(duplicate.key, other.path)}
                  >
                    Keep this one instead
                  </button>
                )}
              </div>
            ))}
            <div className="dup-note">
              {duplicateNote(type)}
            </div>
          </div>
        )}

        {item.suggestions?.map(suggestion => (
          <AgentSuggestion
            key={suggestion.id}
            suggestion={suggestion}
            item={item}
            type={type}
            {...suggestionShown(suggestion, item)}
            onAccept={onAccept}
            onDismiss={onDismiss}
          />
        ))}
      </div>

      <div className="card-right">
        {state === 'ignored' && <span className="no-fix-note">Ignored</span>}
        {state === 'pending' && <span className="pending-note">Looking up…</span>}
        {state === 'correct' && <span className="clean-badge" title="Correctly filed">✓</span>}
        {state === 'duplicate' && <span className="no-fix-note">Duplicate — standing by</span>}
        {state === 'unidentified' && (
          <span className="no-fix-note" title="The lookup found no match, so nothing is proposed. Use Edit to search by hand.">
            Not identified
          </span>
        )}
        {state === 'unfixable' && <span className="no-fix-note">No fix found</span>}
        {/* An approval can outlive the offer — a second copy turns up behind it
            — and it is still in the batch, so it must still be undoable. */}
        {(canFix || approved) && (
          <>
            {approved && <span className="approved-note">✓ Approved</span>}
            <button
              className={`card-action-btn ${approved ? 'btn-unapprove' : 'btn-approve'}`}
              onClick={onToggle}
            >
              {approved ? 'Unapprove' : 'Approve'}
            </button>
            <span className="confidence-line" title="How certain the match was">
              {Math.round((confidence ?? 0) * 100)}% match
            </span>
          </>
        )}
        {onEdit && !item.pending && !item.ignored && (
          <button className="card-edit-btn" onClick={onEdit}>Edit</button>
        )}
        {onIgnore && (
          <button
            className="card-edit-btn"
            onClick={onIgnore}
            title={item.ignored ? 'Count this item and offer to fix it again.' : 'Leave this item as it is. It is not counted or moved, and the choice is remembered across scans.'}
          >
            {item.ignored ? 'Stop ignoring' : 'Ignore'}
          </button>
        )}
      </div>
    </div>
  )
}
