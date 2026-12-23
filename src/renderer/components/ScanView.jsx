import React from 'react'

// Something being worked through that there is nothing to review in yet. A scan
// can be left to run (`onLeave`) and come back to from its card; a batch of
// moves gives no way out.
export default function ScanView({ name, scanProgress, stopping = false, onCancel, onLeave }) {
  return (
    <div className="scan-view">
      <div className="scan-heading">
        {name && <p className="scan-name">{name}</p>}
        <h2 role="status">{scanProgress?.message ?? 'Starting…'}</h2>
      </div>

      <div className="progress-block">
        <progress value={scanProgress?.progress ?? 0} max={1} />
      </div>

      {onCancel && (
        <div className="scan-actions">
          {onLeave && <button onClick={onLeave}>← All libraries</button>}
          <button onClick={onCancel} disabled={stopping}>
            {stopping ? 'Stopping…' : 'Cancel scan'}
          </button>
        </div>
      )}
      {onLeave && <p className="log-note">You can use your other libraries while this runs.</p>}
    </div>
  )
}
