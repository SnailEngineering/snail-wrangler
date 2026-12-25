import React, { useState, useEffect, useRef } from 'react'

// Whether AI agents may connect to the app, and what one of them is set up with.
//
// What an agent can see is said here and nowhere else, so it has to be so: which
// types are kept from them is `notForAgents` in the media types.

const LOOK_MS = 2000

const connected = n => (n === 0 ? 'No agent is connected.' : n === 1 ? '1 agent is connected.' : `${n} agents are connected.`)

export default function AgentAccess({ onClose }) {
  const [status, setStatus] = useState(null)
  const [error, setError] = useState(null)
  const [copied, setCopied] = useState(null)
  const ref = useRef(null)
  // Counts how often the switch was used, so that an answer to anything asked before
  // that does not put it back.
  const asked = useRef(0)

  // Nothing says when an agent comes or goes, so it is looked at while this is open.
  useEffect(() => {
    let closed = false
    async function look() {
      const mine = asked.current
      try {
        const next = await window.electron.getAgentStatus()
        if (!closed && mine === asked.current) setStatus(next)
      } catch (err) {
        if (!closed) setError(err.message)
      }
    }
    look()
    const timer = setInterval(look, LOOK_MS)
    return () => { closed = true; clearInterval(timer) }
  }, [])

  useEffect(() => {
    function onKey(e) { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  // Back to the button that opened it, once it is closed.
  useEffect(() => {
    const opener = document.activeElement
    return () => opener?.focus?.()
  }, [])
  // The switch cannot be used until it is known how it stands.
  const known = !!status
  useEffect(() => { if (known) ref.current?.querySelector('input')?.focus() }, [known])

  async function set(on) {
    const mine = ++asked.current
    setError(null)
    setCopied(null)
    setStatus(s => ({ ...s, on, running: false, error: null }))
    try {
      const next = await window.electron.setAgentAccess(on)
      if (mine === asked.current) setStatus(next)
    } catch (err) {
      if (mine === asked.current) setError(err.message)
    }
  }

  async function copy(which) {
    try {
      if (await window.electron.copyAgentSetup(which)) setCopied(which)
    } catch (err) {
      setError(err.message)
    }
  }

  const on = !!status?.on
  // There is not one for every system: see `agent-setup.js`.
  const command = status?.setup?.command
  const trouble = error ?? status?.error

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <div
        className="confirm-modal agent-access"
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label="Agent access"
        onClick={e => e.stopPropagation()}
      >
        <div className="drawer-header">
          <h3>Agent access</h3>
          <button onClick={onClose}>Close</button>
        </div>

        <label className="config-check">
          <input
            type="checkbox"
            checked={on}
            disabled={!known}
            aria-describedby="agent-access-means"
            onChange={e => set(e.target.checked)}
          />
          Let AI agents on this computer connect
        </label>

        <div className="confirm-lead" id="agent-access-means">
          <p>
            Agents you connect can read your audiobook and music libraries: file names, folder paths,
            what they were matched to and what you decided about them. If an agent uses a cloud model, those are sent to it.
          </p>
          <p>Agents can start scans and look titles up online. They cannot move files or approve anything.</p>
          <p>
            They can leave suggestions beside your items. A suggestion changes nothing until you accept
            it, but an item an agent says is matched wrongly is left out when you approve many at once.
          </p>
          <p>
            A scan that an agent has started carries on after this is turned off. You can cancel it
            in the library. Suggestions stay too, until you decide about them.
          </p>
          <p>
            Film and television libraries are not shown to them, because TMDB's terms do not allow
            its data to be used with AI.
          </p>
        </div>

        {trouble && (
          <p className="error-msg" role="alert">
            {on ? 'Agents cannot connect. ' : ''}{trouble}{' '}
            {on && <button className="link-btn" onClick={() => set(true)}>Try again</button>}
          </p>
        )}

        {status?.running && (
          <>
            <p className="agent-count" role="status">{connected(status.connected)}</p>
            <div className="drawer-section">
              <div className="drawer-label">Set up an agent</div>
              <p className="config-hint">
                {command
                  ? 'Have the agent start this command as an MCP server.'
                  : "Put this in the agent's MCP settings file."}{' '}
                It works while Snail Wrangler is open and this is turned on.
              </p>
              {status.setup.needsNode && (
                <p className="config-hint">
                  The agent's program has to be able to find node. If it cannot, give node's full path instead.
                </p>
              )}
              <code className="drawer-path agent-command" tabIndex={0} aria-label="Agent setup">{command ?? status.setup.json}</code>
              <div className="agent-copy">
                {command && <button onClick={() => copy('command')}>Copy command</button>}
                <button onClick={() => copy('json')}>Copy as JSON</button>
                <span className="config-hint" role="status">
                  {copied === 'command' && 'Copied.'}
                  {copied === 'json' && "Copied. It goes in the agent's MCP settings file."}
                </span>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
