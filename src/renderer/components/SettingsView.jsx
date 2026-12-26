import React, { useCallback, useEffect, useState } from 'react'
import AgentAccess from './AgentAccess'
import Choice from './Choice'
import ConfirmButton from './ConfirmButton'
import MediaIcon from './MediaIcon'
import { forgetHint } from '../../shared/credentials.mjs'
import { APP_SETTINGS, layoutForServer } from '../../shared/app-settings.mjs'
import { size } from '../format'

// The settings of the app. One library's own are in LibrarySettings, and are reached from
// here as well. What is chosen here holds at once; there is nothing to save.

const SECTIONS = [
  { id: 'general', label: 'General' },
  { id: 'libraries', label: 'Libraries' },
  { id: 'scanning', label: 'Scanning and review' },
  { id: 'accounts', label: 'Accounts' },
  { id: 'agents', label: 'AI agents' },
  { id: 'storage', label: 'Storage' },
]
const setting = id => APP_SETTINGS.find(s => s.id === id)

function Setting({ id, value, onChange }) {
  const { label, help, options } = setting(id)
  return (
    <div className="setting-row">
      <div>
        <div className="setting-name">{label}</div>
        <p className="config-hint">{help}</p>
      </div>
      <Choice label={label} options={options} value={value} onChange={next => onChange(id, next)} />
    </div>
  )
}

const layoutName = card => {
  const templates = card.type?.templates ?? []
  if (!card.layout) return templates[0]?.label
  return templates.find(t => t.id === card.layout)?.label ?? card.layout
}

function Libraries({ cards, server, onLibrary, onSwitch }) {
  if (cards.length === 0) return <p className="config-hint">No libraries yet. Add one from the home screen.</p>
  const { label } = setting('mediaServer').options.find(o => o.value === server) ?? {}
  return cards.map(card => {
    const better = layoutForServer(card.type, server, card.layout)
    return (
      <div className="setting-row" key={card.id}>
        <MediaIcon type={card.type} />
        <div className="setting-library">
          <div className="setting-name">{card.name}</div>
          <code className="library-path">{card.rootPath}</code>
          <p className="config-hint">Layout: {layoutName(card)}</p>
          {better && (
            <p className="config-hint">
              {label} reads “{better.label}” better.{' '}
              <button className="link-btn" onClick={() => onSwitch(card, better)}>Use that layout</button>
            </p>
          )}
        </div>
        <button aria-label={`Settings for ${card.name}`} onClick={() => onLibrary(card)}>Settings</button>
      </div>
    )
  })
}

function Account({ shared, field, onSave, onForget }) {
  const [typed, setTyped] = useState('')
  const id = `shared-${shared.id}`
  return (
    <form
      className="config-row"
      onSubmit={async e => { e.preventDefault(); if (await onSave(shared.id, typed)) setTyped('') }}
    >
      <label className="config-label" htmlFor={id}>{field?.label ?? shared.id}</label>
      <div className="path-row">
        <input
          id={id} type="password" autoComplete="off" spellCheck={false} value={typed}
          placeholder={shared.set ? 'Saved — type a new one to replace it' : 'Not set'}
          onChange={e => setTyped(e.target.value)}
        />
        <button type="submit" disabled={!typed.trim()}>Save key</button>
      </div>
      <p className="config-hint">
        {shared.usedBy.length > 0 ? `Used by ${shared.usedBy.join(', ')}. ` : 'Used by any library that has no key of its own. '}
        {field?.link && <a href={field.link.href} target="_blank" rel="noreferrer">{field.link.label}</a>}
      </p>
      {shared.set && (
        <>
          <div className="settings-actions left">
            <ConfirmButton onConfirm={() => onForget(shared.id)} confirmLabel="Confirm remove">Remove key</ConfirmButton>
          </div>
          {shared.usedBy.length > 0 && <p className="config-hint">{forgetHint(shared)}</p>}
        </>
      )}
    </form>
  )
}

export default function SettingsView({ cards, types, theme, onThemeChange, onLibrary, onChanged, onBack }) {
  const [section, setSection] = useState('general')
  const [settings, setSettings] = useState(null)
  const [accounts, setAccounts] = useState([])
  const [storage, setStorage] = useState(null)
  const [agents, setAgents] = useState(null)
  const [showingAgents, setShowingAgents] = useState(false)
  const [said, setSaid] = useState(null)
  const [error, setError] = useState(null)

  const attempt = useCallback(async (action, done = null) => {
    setError(null)
    setSaid(null)
    try {
      await action()
      setSaid(done)
      return true
    } catch (err) {
      setError(err.message)
      return false
    }
  }, [])

  useEffect(() => {
    attempt(async () => {
      const [now, keys, kept] = await Promise.all([
        window.electron.getSettings(), window.electron.getSharedCredentials(), window.electron.getStorage(),
      ])
      setSettings(now)
      setAccounts(keys)
      setStorage(kept)
    })
  }, [attempt])
  // Closed again, it may have been turned on or off.
  useEffect(() => {
    if (!showingAgents) window.electron.getAgentStatus().then(setAgents, () => {})
  }, [showingAgents])
  const closeAgents = useCallback(() => setShowingAgents(false), [])

  const change = (id, value) => {
    if (id === 'theme') { onThemeChange(value); return }
    attempt(async () => setSettings(await window.electron.saveSettings({ [id]: value })), 'Saved.')
  }
  const switchLayout = (card, template) => attempt(async () => {
    await window.electron.updateLibrary(card.id, { layout: template.id })
    await onChanged()
  }, `“${card.name}” has that layout now. Scan it again to see what would change.`)
  const saveKey = (id, value) => attempt(async () => {
    setAccounts(await window.electron.saveSharedCredential(id, value))
    await onChanged()
  }, 'Key saved.')
  const forgetKey = id => attempt(async () => {
    setAccounts(await window.electron.forgetSharedCredential(id))
    await onChanged()
  }, 'Key removed.')
  const clear = cache => attempt(async () => {
    setStorage(await window.electron.clearProviderCache(cache.id))
    await onChanged()
  }, `Saved lookups for ${cache.label} cleared.`)
  const compact = () => attempt(async () => setStorage(await window.electron.compactDatabase()), 'Database compacted.')

  const fieldFor = id => types.flatMap(t => t.settings ?? []).find(f => f.shared === id)
  const row = id => settings && <Setting id={id} value={id === 'theme' ? theme : settings[id]} onChange={change} />

  return (
    <main className="home-view settings-view">
      <header className="topbar">
        <div className="brand">
          <button className="back-btn" onClick={onBack} aria-label="Back">←</button>
          Settings
        </div>
      </header>

      <div className="settings-pages">
        <nav className="settings-nav" aria-label="Settings sections">
          {SECTIONS.map(s => (
            <button
              key={s.id}
              className={s.id === section ? 'active' : ''}
              aria-current={s.id === section ? 'page' : undefined}
              onClick={() => { setSection(s.id); setSaid(null); setError(null) }}
            >
              {s.label}
            </button>
          ))}
        </nav>

        <section className="settings-block" aria-label={SECTIONS.find(s => s.id === section).label}>
          <h2>{SECTIONS.find(s => s.id === section).label}</h2>

          {section === 'general' && <>{row('theme')}{row('mediaServer')}</>}
          {section === 'scanning' && <>{row('safeConfidence')}{row('keepScans')}{row('cacheDays')}</>}
          {section === 'libraries' && (
            <Libraries cards={cards} server={settings?.mediaServer} onLibrary={onLibrary} onSwitch={switchLayout} />
          )}
          {section === 'accounts' && (
            <>
              <p className="config-hint">
                Kept encrypted where your computer has a keychain, and never shown again. Audiobooks and music need no account.
              </p>
              {accounts.map(shared => (
                <Account key={shared.id} shared={shared} field={fieldFor(shared.id)} onSave={saveKey} onForget={forgetKey} />
              ))}
            </>
          )}
          {section === 'agents' && (
            <div className="setting-row">
              <div>
                <div className="setting-name">{agents?.on ? 'Agents may connect' : 'Agents may not connect'}</div>
                <p className="config-hint">
                  They can look through audiobook and music libraries, scan, and suggest. They can never move or approve anything.
                </p>
              </div>
              <button onClick={() => setShowingAgents(true)}>Agent access…</button>
            </div>
          )}
          {section === 'storage' && storage && (
            <>
              {storage.caches.map(cache => (
                <div className="setting-row" key={cache.id}>
                  <div>
                    <div className="setting-name">{cache.label}</div>
                    <p className="config-hint">{cache.count.toLocaleString()} saved lookup{cache.count === 1 ? '' : 's'}</p>
                  </div>
                  {cache.count > 0 && (
                    <ConfirmButton onConfirm={() => clear(cache)} confirmLabel={`Confirm clear ${cache.label}`}>Clear</ConfirmButton>
                  )}
                </div>
              ))}
              <p className="config-hint">
                Clearing saved lookups makes the next scan look everything up again, at about one request a second.
              </p>
              <div className="setting-row">
                <div>
                  <div className="setting-name">Database · {size(storage.database.bytes)}</div>
                  <code className="library-path">{storage.database.path}</code>
                  <p className="config-hint">Libraries, scans and saved lookups. Compacting gives back the room that deleted ones took.</p>
                </div>
                <div className="settings-actions">
                  <button onClick={() => attempt(() => window.electron.showDatabase())}>Show in folder</button>
                  <button onClick={compact}>Compact</button>
                </div>
              </div>
              <p className="config-hint">Snail Wrangler {storage.version}</p>
            </>
          )}

          <p className="config-hint" role="status">{said}</p>
          {error && <p className="error-msg" role="alert">{error}</p>}
        </section>
      </div>
      {showingAgents && <AgentAccess onClose={closeAgents} />}
    </main>
  )
}
