import React, { useState, useEffect, useCallback, useRef } from 'react'
import useTheme from './useTheme'
import HomeView from './components/HomeView'
import AddLibrary from './components/AddLibrary'
import SettingsView from './components/SettingsView'
import LibrarySettings from './components/LibrarySettings'
import ScanView from './components/ScanView'
import LibraryView from './components/LibraryView'
import SummaryView from './components/SummaryView'
import HistoryView from './components/HistoryView'
import CleanUpView from './components/CleanUpView'
import ArtView from './components/ArtView'
import ConfirmMoves from './components/ConfirmMoves'
import {
  NO_PROGRESS, walked, walkStarted, walkStopping, walkSettled, resumed, isWalking, walkStatus,
  walkRefused, lookedUp, lookupsDone, failed, dismissed, forgotten, reconciled, interruptedSeen, outcomeFor, progressFor, latestCalls,
} from '../shared/progress.mjs'

// App owns which library is open and which of its scans is being reviewed.
// It deliberately does not own the items: those are read a page at a time by
// LibraryView, straight from the database.
//
// The app opens on the home screen now rather than on one hardcoded path, so
// "which library" is a real question — `activeId` answers it, and `cards`
// holds what the home screen shows about each of them.

export default function App() {
  // Stamps <html data-theme> from the saved setting, and follows the OS while
  // that setting is `system`.
  const [theme, setTheme] = useTheme()

  const [view, setView] = useState('home')
  const [cards, setCards] = useState([])
  const [types, setTypes] = useState([])
  const [activeId, setActiveId] = useState(null)
  const [adding, setAdding] = useState(false)

  const [scan, setScan] = useState(null)
  // Every library's, keyed: more than one can be looking things up at once,
  // and what the open one shows is read out of this as it is rendered.
  const [progress, setProgress] = useState(NO_PROGRESS)
  const [executeProgress, setExecuteProgress] = useState(null)
  const [results, setResults] = useState([])
  // What went along with them, or did not.
  const [followed, setFollowed] = useState([])
  const [lastBatchId, setLastBatchId] = useState(null)
  // What is about to be moved, `{ scanId, items, waiting, extras }`, as it is on show.
  const [confirming, setConfirming] = useState(null)
  // Said on the review screen once its scan has been replaced under it.
  const [renewed, setRenewed] = useState(null)
  const [remainingIssues, setRemainingIssues] = useState(0)

  const active = cards.find(card => card.id === activeId) ?? null
  const activeType = active?.type ?? null
  const { scanProgress, enrichProgress, scanInfo } = progressFor(progress, activeId, scan)
  const { error, partial } = outcomeFor(progress, activeId)

  // What is on screen now, for work that finishes long after the render it was
  // started from. A scan opens its library only for somebody still watching it.
  const here = useRef({})
  here.current = { view, activeId, confirming }
  const watching = libraryId => here.current.view === 'scanning' && here.current.activeId === libraryId
  // The scan that is open, from the moment it is and not from the next render.
  const opened = useRef(null)
  function showScan(current) {
    opened.current = current
    setScan(current)
  }
  // Which request to scan a library is the newest one made of it.
  const [scanRequests] = useState(latestCalls)

  const fail = (libraryId, message) => setProgress(p => failed(p, libraryId, message))
  const dismiss = libraryId => setProgress(p => dismissed(p, libraryId))

  const refreshCards = useCallback(async () => {
    const next = await window.electron.getLibraryCards()
    setCards(next)
    return next
  }, [])

  // A walk is over, however it ended. Whoever is still watching it is taken to
  // the scan the library now has, which for one cancelled or failed is the one it
  // had before, or none. Whoever has gone on to something else is left there.
  async function leaveWalk(libraryId) {
    refreshCards().catch(() => {})
    if (!watching(libraryId)) return renewScan(libraryId)
    const current = await window.electron.getScan(libraryId).catch(() => null)
    if (!watching(libraryId)) return
    if (current) openScan(current)
    else setView('home')
  }

  // An agent can scan a library whose review screen is open. That goes on to the new
  // scan, since nothing can be decided in the old one any more, and whatever was about
  // to be moved is not what anybody has looked over.
  async function renewScan(libraryId) {
    const isOpen = () => opened.current?.libraryId === libraryId
    if (!isOpen()) return
    const current = await window.electron.getScan(libraryId).catch(() => null)
    if (!current || !isOpen() || opened.current.scanId === current.scanId) return
    showScan(current)
    setRenewed({ stoppedMove: !!here.current.confirming })
    setConfirming(null)
  }

  // Another walk, and what was said of the last one is no longer the news.
  const walkingAgain = isWalking(progress, activeId)
  useEffect(() => { if (walkingAgain) setRenewed(null) }, [walkingAgain])

  useEffect(() => {
    async function boot() {
      setTypes(await window.electron.getMediaTypes())
      const next = await refreshCards()
      setProgress(p => resumed(p, next))
      const current = await window.electron.getActiveLibrary()
      setActiveId(current?.id ?? next[0]?.id ?? null)
    }
    boot()

    const unScan = window.electron.onScanProgress(event => setProgress(p => walked(p, event)))
    const unSettled = window.electron.onScanSettled(event => {
      setProgress(p => walkSettled(p, event))
      leaveWalk(event.libraryId)
    })
    const unItem = window.electron.onMetadataItem(event => setProgress(p => lookedUp(p, event)))
    const unDone = window.electron.onMetadataDone(event => {
      setProgress(p => lookupsDone(p, event))
      // The home screen's pill says "Scanning…" until it is told otherwise.
      refreshCards().catch(() => {})
    })
    const unReconciled = window.electron.onReconciled(event => {
      setProgress(p => reconciled(p, event))
      refreshCards().catch(() => {})
    })
    const unExec = window.electron.onExecuteProgress(setExecuteProgress)
    return () => { unScan(); unSettled(); unItem(); unDone(); unReconciled(); unExec() }
  }, [refreshCards])

  function openScan(current) {
    showScan(current)
    setRenewed(null)
    setView('library')
  }

  async function goHome() {
    await refreshCards()
    setView('home')
  }

  // "Open library" on a card that has been scanned resumes that scan; the
  // review screen reads it a page at a time, so there is nothing to reload. One
  // being walked opens on its progress: that scan is about to be replaced.
  async function openLibrary(card) {
    setActiveId(card.id)
    // Before anything is awaited: a walk that ended in between would be left
    // showing its progress, with nothing to come and take it away.
    const walking = isWalking(progress, card.id)
    if (walking) setView('scanning')
    await window.electron.setActiveLibrary(card.id)
    if (walking) return
    const current = await window.electron.getScan(card.id)
    // Another library may have been asked for while this one was being read.
    if (here.current.activeId !== card.id) return
    if (current) openScan(current)
    else await runScan(card)
  }

  // Shows the library's progress and starts it. How it ends comes as an event:
  // by then another library may be open, or this window may be a new one.
  async function walk(card, start) {
    const isLatest = scanRequests(card.id)
    setActiveId(card.id)
    setProgress(p => walkStarted(p, card.id))
    setView('scanning')
    try {
      await window.electron.setActiveLibrary(card.id)
      await start()
    } catch (err) {
      // A scan discarded and asked for again leaves the first request to fail
      // behind it, and its failure says nothing about the walk now running.
      if (!isLatest()) return
      setProgress(p => walkRefused(p, card.id, err.message))
      leaveWalk(card.id)
    }
  }

  const runScan = card => walk(card, () => window.electron.scanLibrary(card.id))

  // One folder dropped onto the library screen.
  const runFolderScan = (card, folder) => walk(card, () => window.electron.scanFolder(card.id, folder))

  function cancelScan() {
    setProgress(p => walkStopping(p, activeId))
    window.electron.cancelScan(activeId)
  }

  // Both resets below throw away what a scan needs before scanning, so the
  // folder is checked first. A NAS that is not mounted must cost nothing.
  async function rootAvailable(card) {
    dismiss(card.id)
    try {
      await window.electron.checkRoot(card.id)
      return true
    } catch (err) {
      fail(card.id, err.message)
      return false
    }
  }

  // What was heard about a scan goes with it: the next one can get its id.
  async function clearScan(libraryId) {
    await window.electron.clearScan(libraryId)
    setProgress(p => forgotten(p, libraryId))
  }

  // Discarding the scan wipes carryOverFrom's memory, so every item is
  // identified again rather than skipped as already-resolved — the fix for a
  // match that carried a wrong answer forward across every rescan since. The
  // provider cache is left alone: anything it already has still answers
  // instantly, so this stays cheap even for a library that is mostly right.
  async function runDiscardRescan(card) {
    if (!(await rootAvailable(card))) return
    await clearScan(card.id)
    await runScan(card)
  }

  // The two-step reset from Library Settings, collapsed into one button:
  // clear the provider cache too, so a wrong *cached* answer — not just a
  // wrong match carried forward — cannot be reused either. Expensive: every
  // item is re-fetched from the provider, one request a second.
  async function runHardRescan(card) {
    if (!(await rootAvailable(card))) return
    await window.electron.clearCache(card.id)
    await clearScan(card.id)
    await runScan(card)
  }

  // Where each of the settings screens was come to from, and goes back to.
  const [appFrom, setAppFrom] = useState({ view: 'home', libraryId: null })
  const [settingsFrom, setSettingsFrom] = useState('home')
  function openAppSettings(from) {
    setAppFrom({ view: from, libraryId: activeId })
    setView('app-settings')
  }
  // Another library's settings may have been looked at in between, and the scan or the walk
  // that was on show may be gone.
  function leaveAppSettings() {
    const { view: from, libraryId } = appFrom
    const there = from === 'library' ? opened.current?.libraryId === libraryId
      : from === 'scanning' && isWalking(progress, libraryId)
    if (!there) return goHome()
    setActiveId(libraryId)
    window.electron.setActiveLibrary(libraryId)
    setView(from)
  }
  // From the menu, whatever is on show. Not over something half done: a dialog or the edit
  // drawer, a library's settings that may not be saved, a move, a clean-up, an undo, or the only place that says how one went.
  useEffect(() => window.electron.onOpenSettings(() => {
    if (['app-settings', 'settings', 'executing', 'summary', 'cleanup', 'history'].includes(view) || document.querySelector('[role=dialog]')) return
    openAppSettings(['scanning', 'library'].includes(view) ? view : 'home')
  }), [view, activeId])

  function openSettings(card) {
    setActiveId(card.id)
    setView('settings')
  }

  async function handleAdded({ library, created }) {
    setAdding(false)
    const next = await refreshCards()
    setActiveId(library.id)
    await window.electron.setActiveLibrary(library.id)
    // A library the user has just created has nothing in it yet; a root that
    // turned out to already be a library is one they meant to open.
    const card = next.find(c => c.id === library.id)
    if (!created && card?.scanId) openLibrary(card)
  }

  async function handleRemove() {
    await window.electron.removeLibrary(activeId)
    setProgress(p => forgotten(p, activeId))
    setActiveId(null)
    showScan(null)
    await goHome()
  }

  async function handleDiscardScan() {
    if (!activeId) return
    await clearScan(activeId)
    showScan(null)
    await refreshCards()
  }

  // Ask before touching the filesystem. `handleExecute` only runs once the
  // user has seen the full list of moves and confirmed it.
  async function requestExecute() {
    const { scanId } = scan
    const [items, { waiting }] = await Promise.all([
      window.electron.getApproved(scanId), window.electron.getActionCounts(scanId, { filter: 'all' }),
    ])
    if (items.length === 0 || opened.current?.scanId !== scanId) return
    let extras
    try {
      extras = await window.electron.planExtras(scanId)
    } catch (err) {
      // A new scan has taken this one's place, before this window had heard.
      fail(activeId, err.message)
      return renewScan(activeId)
    }
    if (opened.current?.scanId !== scanId || here.current.view !== 'library') return
    setConfirming({ scanId, items, waiting, extras })
  }

  async function handleExecute() {
    const { scanId, items, extras } = confirming
    setConfirming(null)
    setExecuteProgress(null)
    dismiss(activeId)
    setView('executing')
    try {
      const res = await window.electron.executeProposals(scanId, items, extras.moves)
      setResults(res.results)
      setFollowed(res.followed ?? [])
      setLastBatchId(res.batchId ?? null)
      setRemainingIssues((await window.electron.getCounts(scanId)).issues ?? 0)
      setView('summary')
    } catch (err) {
      fail(activeId, err.message)
      // It may have been refused for that, before this window had heard.
      await renewScan(activeId)
      setView('library')
    }
  }

  function handleContinue() {
    setResults([])
    setView('library')
  }

  return (
    <div className="app">
      {view === 'home' && (
        <HomeView
          cards={cards}
          walkOf={id => walkStatus(progress, id)}
          errorOf={id => outcomeFor(progress, id).error}
          interruptedOf={id => progress.interrupted[id] ?? null}
          onDismissError={dismiss}
          onAppSettings={() => openAppSettings('home')}
          onAdd={() => setAdding(true)}
          onOpen={openLibrary}
          onScan={runScan}
          onSettings={card => { setSettingsFrom('home'); openSettings(card) }}
        />
      )}
      {view === 'app-settings' && (
        <SettingsView
          cards={cards}
          types={types}
          theme={theme}
          onThemeChange={setTheme}
          onLibrary={card => { setSettingsFrom('app-settings'); openSettings(card) }}
          onChanged={refreshCards}
          onBack={leaveAppSettings}
        />
      )}
      {view === 'settings' && active && (
        <LibrarySettings
          card={active}
          walking={isWalking(progress, active.id)}
          onBack={() => (settingsFrom === 'app-settings' ? setView('app-settings') : goHome())}
          onSaved={refreshCards}
          onRemoved={handleRemove}
          onDiscardScan={handleDiscardScan}
          onHistory={() => setView('history')}
          onCleanUp={() => setView('cleanup')}
          onArt={() => setView('art')}
        />
      )}
      {view === 'history' && (
        <HistoryView libraryId={activeId} walking={isWalking(progress, activeId)} onBack={() => setView(active ? 'settings' : 'home')} />
      )}
      {view === 'cleanup' && active && (
        <CleanUpView libraryId={active.id} name={active.name} walking={isWalking(progress, active.id)} onBack={() => setView('settings')} />
      )}
      {view === 'art' && active && (
        <ArtView libraryId={active.id} name={active.name} walking={isWalking(progress, active.id)} onBack={() => setView('settings')} />
      )}
      {view === 'scanning' && (
        <ScanView
          name={active?.name}
          scanProgress={scanProgress}
          stopping={walkStatus(progress, activeId)?.label === 'Stopping…'}
          onCancel={cancelScan}
          onLeave={goHome}
        />
      )}
      {view === 'library' && scan && (
        <LibraryView
          libraryId={activeId}
          name={active?.name}
          rootPath={active?.rootPath}
          scanId={scan.scanId}
          total={scan.total}
          skipped={scan.skipped}
          scanInfo={scanInfo}
          walk={walkStatus(progress, activeId)}
          onStopWalk={cancelScan}
          renewed={renewed}
          onDismissRenewed={() => setRenewed(null)}
          onRefused={() => renewScan(activeId)}
          enrichProgress={enrichProgress}
          onExecute={requestExecute}
          onRescan={mode => {
            if (!active) return
            if (mode === 'hard') return runHardRescan(active)
            if (mode === 'discard') return runDiscardRescan(active)
            return runScan(active)
          }}
          onScanFolder={folder => active && runFolderScan(active, folder)}
          partial={partial}
          onDismiss={() => dismiss(activeId)}
          interrupted={progress.interrupted[activeId] ?? null}
          onDismissInterrupted={() => {
            setProgress(p => interruptedSeen(p, activeId))
            window.electron.dismissInterrupted(activeId)
          }}
          onBack={goHome}
          onStopEnriching={() => window.electron.cancelScan(activeId)}
          error={error}
        />
      )}
      {view === 'executing' && (
        <ScanView
          scanProgress={{
            phase: 'executing',
            message: executeProgress
              ? `Moving ${executeProgress.current} of ${executeProgress.total}…`
              : `Moving ${(activeType?.unit ?? 'items').toLowerCase()}…`,
            progress: executeProgress
              ? executeProgress.current / executeProgress.total
              : 0,
          }}
        />
      )}
      {adding && (
        <AddLibrary
          types={types}
          onCancel={() => setAdding(false)}
          onAdded={handleAdded}
        />
      )}
      {confirming && confirming.scanId === scan?.scanId && (
        <ConfirmMoves
          items={confirming.items}
          waiting={confirming.waiting}
          extras={confirming.extras}
          type={activeType}
          scanning={isWalking(progress, activeId)}
          onCancel={() => setConfirming(null)}
          onConfirm={handleExecute}
        />
      )}
      {view === 'summary' && (
        <SummaryView
          results={results}
          followed={followed}
          batchId={lastBatchId}
          libraryId={activeId}
          remainingIssues={remainingIssues}
          onContinue={handleContinue}
          onBack={goHome}
        />
      )}
    </div>
  )
}
