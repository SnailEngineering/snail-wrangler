import React, { useState, useMemo, useEffect, useLayoutEffect, useRef, useCallback } from 'react'
import ItemCard from './ItemCard'
import EditDrawer from './EditDrawer'
import RescanDialog from './RescanDialog'
import useListNavigation from './useListNavigation'
import FilterBar from './FilterBar'
import { duplicateInfoFor, stoodDown } from '../../shared/duplicates.mjs'
import { openingFilter, bulkButtons, fixButton, interruptedNotice, lookupsNotice, standingInputs } from '../../shared/review.mjs'

// The review list.
//
// Nothing here holds the library any more. The filters, their counts, the
// duplicate groups and the selection all live in SQL; this asks for a page at
// a time and for the counts that label the tabs. Bulk actions are sent as
// "everything matching this filter" rather than as a list of items, so
// approving eight hundred fixes is one statement instead of eight hundred
// records making a round trip.

const PAGE_SIZE = 60
const REFRESH_DEBOUNCE_MS = 400
// Until a page of the scan that is open has come.
const NOT_READ = { offset: 0, items: [], total: null }

export default function LibraryView({
  libraryId, name, rootPath, scanId, total, skipped, scanInfo, walk, onStopWalk, error,
  enrichProgress, onRescan, onBack, onExecute, onStopEnriching,
  onScanFolder, partial, onDismiss, interrupted, onDismissInterrupted,
  renewed, onDismissRenewed, onRefused,
}) {
  // The library being walked again while this is open, which an agent can ask for.
  // When that is stored `scanId` changes, and this goes on with the new scan: the
  // filter, the search and the place in the list stay, and what was read of the old one is
  // not shown.
  const scanning = !!walk
  const [filters, setFilters] = useState([])
  // The media type's roles and diff wording, so the cards can say what a move
  // fixes without knowing what an audiobook is.
  const [type, setType] = useState(null)
  const [counts, setCounts] = useState({})
  const [activeFilter, setActiveFilter] = useState(null)
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const [window_, setWindow] = useState(NOT_READ)
  const [actions, setActions] = useState({ fixable: 0, unselectedSafe: 0, approved: 0, waiting: 0, of: null })
  const [groups, setGroups] = useState(new Map())
  // The item in the edit drawer, and the scan it was opened in.
  const [editing, setEditing] = useState(null)
  const [exported, setExported] = useState(null)
  // The item just ignored, so that a slip can be put right where it was made.
  const [justIgnored, setJustIgnored] = useState(null)
  const [rescanning, setRescanning] = useState(false)
  // A folder being dragged over the window. Counted rather than flagged:
  // dragenter and dragleave fire for every child the pointer crosses, and a
  // flag would flicker the overlay off at each one.
  // What the walk left out — loose films, unplaceable episodes, unreadable or
  // over-deep folders. Counted in the header; listed on request.
  const [showSkipped, setShowSkipped] = useState(false)
  const [dragDepth, setDragDepth] = useState(0)
  const [dropError, setDropError] = useState(null)
  const searchRef = useRef(null)
  const refreshTimer = useRef(null)
  const loadingMore = useRef(false)
  const actionsAsked = useRef(0)
  // What the list is showing, for counting against. Callbacks that outlive the
  // render they were made in would otherwise count a filter already left.
  const view = useRef({})
  // The window as it stands right now, for the callbacks that extend it —
  // reading it from state would close over whichever value they were built
  // with, and appending to a stale window loses pages.
  const windowRef = useRef(window_)
  useEffect(() => { windowRef.current = window_ }, [window_])
  // How far down the list is scrolled, and where it is to be again in a scan that has
  // replaced the one it was in: `{ offset, size, top }`.
  const scrolled = useRef(0)
  const place = useRef(null)
  // What is on screen: never an item of one scan where a click is about another.
  const list = window_.scanId === scanId ? window_ : NOT_READ

  const suppressed = useMemo(() => stoodDown(groups.values()), [groups])

  const excluded = useMemo(() => [...suppressed], [suppressed])
  view.current = { scanId, filter: activeFilter, query: search, exclude: excluded }
  // Whether an answer is still about the scan that is open, asked as it arrives.
  const isOpen = useCallback(() => view.current.scanId === scanId, [scanId])
  const isShown = useCallback((filter, q) => isOpen() && view.current.filter === filter && view.current.query === q, [isOpen])

  const loadDuplicates = useCallback(async () => {
    const list = await window.electron.getDuplicates(scanId)
    if (isOpen()) setGroups(new Map(list.map(g => [g.key, g])))
  }, [scanId, isOpen])

  const loadCounts = useCallback(async () => {
    const next = await window.electron.getCounts(scanId)
    if (isOpen()) setCounts(next)
  }, [scanId, isOpen])

  const loadActions = useCallback(async () => {
    const of = view.current
    if (!of.filter) return
    // Two of these can be under way at once, and answer out of order.
    const asked = ++actionsAsked.current
    const next = await window.electron.getActionCounts(of.scanId, { filter: of.filter, query: of.query, exclude: of.exclude })
    if (asked === actionsAsked.current) setActions({ ...next, of })
  }, [])

  const loadPage = useCallback(async (filter, q, offset, limit = PAGE_SIZE) => {
    const read = from => window.electron.getPage(scanId, { filter, query: q, limit, offset: from })
    let page = await read(offset)
    // The list has become shorter than that.
    if (page.items.length === 0 && page.total > 0) page = await read(Math.max(0, page.total - limit))
    if (isShown(filter, q)) setWindow({ scanId, filter, query: q, offset: page.offset, items: page.items, total: page.total })
  }, [scanId, isShown])

  // Re-read the window that is currently on screen, keeping its size and
  // position, rather than snapping the user back to the first page.
  const reloadWindow = useCallback(async () => {
    const w = windowRef.current
    const same = w.scanId === scanId && w.filter === activeFilter && w.query === search
    await loadPage(activeFilter, search, same ? w.offset : 0, same ? Math.max(w.items.length, PAGE_SIZE) : PAGE_SIZE)
  }, [scanId, activeFilter, search, loadPage])

  // Filters and the opening view. Landing on "All" buries the handful of
  // problems among thousands of correctly-filed items, so open on what needs
  // attention when there is anything.
  useEffect(() => {
    let cancelled = false
    async function boot() {
      const [list, c, mediaType] = await Promise.all([
        window.electron.getFilters(libraryId),
        window.electron.getCounts(scanId),
        window.electron.getMediaType(libraryId),
      ])
      if (cancelled) return
      setFilters(list)
      setType(mediaType)
      setCounts(c)
      setActiveFilter(prev => prev ?? openingFilter(c))
      loadDuplicates()
    }
    boot()
    return () => { cancelled = true }
  }, [scanId, libraryId, loadDuplicates])

  // Typing shouldn't fire a query per keystroke.
  useEffect(() => {
    const id = setTimeout(() => setSearch(query.trim()), 200)
    return () => clearTimeout(id)
  }, [query])

  // A new filter or search is a new list: back to the first page. The same one in a new
  // scan is read from where it was.
  useEffect(() => {
    if (!activeFilter) return
    const w = windowRef.current
    const replaced = w.scanId != null && w.scanId !== scanId && w.filter === activeFilter && w.query === search
    place.current = replaced ? { offset: w.offset, size: Math.max(w.items.length, PAGE_SIZE), top: scrolled.current } : null
    loadPage(activeFilter, search, place.current?.offset ?? 0, place.current?.size)
  }, [activeFilter, search, scanId, loadPage])

  // The bulk-action counts also move when a duplicate is stood down, which
  // does not change the list itself.
  useEffect(() => {
    loadActions()
  }, [scanId, activeFilter, search, excluded, loadActions])

  // Enrichment streams results in behind the list. Patch the card if it is on
  // screen, and refresh the counts on a debounce — they move constantly during
  // a first scan and re-querying per item would be pointless.
  useEffect(() => {
    const offItem = window.electron.onMetadataItem(({ scanId: id, item }) => {
      if (id !== scanId) return
      setWindow(w => {
        const at = w.scanId === scanId ? w.items.findIndex(b => b.path === item.path) : -1
        if (at < 0) return w
        const items = [...w.items]
        items[at] = { ...items[at], ...item }
        return { ...w, items }
      })
      clearTimeout(refreshTimer.current)
      refreshTimer.current = setTimeout(() => {
        loadCounts()
        loadActions()
      }, REFRESH_DEBOUNCE_MS)
    })
    const offDone = window.electron.onMetadataDone(({ scanId: id }) => {
      if (id !== scanId) return
      clearTimeout(refreshTimer.current)
      loadCounts()
      loadDuplicates()
      if (activeFilter) {
        // A list that was short while all this was being looked up may reach there now.
        const back = place.current
        if (back) loadPage(activeFilter, search, back.offset, back.size)
        else reloadWindow()
        loadActions()
      }
    })
    return () => {
      offItem()
      offDone()
      clearTimeout(refreshTimer.current)
    }
  }, [scanId, activeFilter, search, loadCounts, loadActions, loadPage, reloadWindow, loadDuplicates])

  const canFix = useCallback(item => standingInputs(item, { suppressed }).canFix, [suppressed])

  async function refresh({ page = true } = {}) {
    await Promise.all([
      loadCounts(),
      loadActions(),
      page ? reloadWindow() : Promise.resolve(),
    ])
  }

  // A batch cut short earlier has been checked, and the rows it moved are under
  // new paths now.
  const checkedFor = useRef(interrupted)
  useEffect(() => {
    if (interrupted === checkedFor.current) return
    checkedFor.current = interrupted
    if (!interrupted || !activeFilter) return
    loadDuplicates()
    refresh()
  }, [interrupted])

  // Something the user decided about an item. It can be refused, and then what is on
  // screen may not be so any more.
  async function decide(run) {
    try {
      await run()
      return true
    } catch (err) {
      setDropError(err.message)
      onRefused()
      return false
    }
  }

  async function toggle(item) {
    const next = !item.approved
    // Optimistic: the card responds now, the count catches up.
    setWindow(w => ({
      ...w,
      items: w.items.map(b => (b.path === item.path ? { ...b, approved: next } : b)),
    }))
    if (await decide(() => window.electron.approveItem(scanId, item.path, next))) loadActions()
    else refresh()
  }

  async function bulk(mode) {
    await decide(() => window.electron.approveMatching(scanId, { filter: activeFilter, query: search, exclude: excluded, mode }))
    await refresh()
  }

  async function chooseKeeper(key, itemPath) {
    // Remembered with the item, across rescans. The copies stood down lose any
    // approval they had, or a stale one would sail through into the batch.
    await decide(() => window.electron.keepCopy(scanId, key, itemPath))
    await Promise.all([loadDuplicates(), refresh()])
  }

  async function ignore(item, ignored = !item.ignored) {
    setJustIgnored(null)
    if (await decide(() => window.electron.ignoreItem(scanId, item.path, ignored)) && ignored) setJustIgnored(item)
    await Promise.all([loadDuplicates(), refresh()])
  }

  async function exportPlan() {
    const res = await window.electron.exportPlan(scanId, {
      filter: activeFilter, query: search, exclude: excluded,
    })
    if (res?.saved) setExported(`Saved ${res.count} rows to ${res.filePath}`)
  }

  const loadMore = useCallback(async () => {
    const w = windowRef.current
    if (loadingMore.current || w.offset + w.items.length >= w.total) return
    loadingMore.current = true
    try {
      const page = await window.electron.getPage(scanId, {
        filter: activeFilter, query: search,
        limit: PAGE_SIZE, offset: w.offset + w.items.length,
      })
      setWindow(prev => (
        // Only append if the window is still the one that asked.
        prev.scanId === w.scanId && prev.filter === w.filter && prev.query === w.query && isOpen() && prev.offset === w.offset && prev.items.length === w.items.length
          ? { ...prev, items: [...prev.items, ...page.items], total: page.total }
          : prev
      ))
    } finally {
      loadingMore.current = false
    }
  }, [scanId, isOpen, activeFilter, search])

  const jumpToStart = useCallback(() => loadPage(activeFilter, search, 0), [loadPage, activeFilter, search])
  const jumpToEnd = useCallback(
    () => loadPage(activeFilter, search, Math.max(0, list.total - PAGE_SIZE)),
    [loadPage, activeFilter, search, list.total]
  )

  const { cursor, setCursor, containerRef, sentinelRef, hasMore, loaded } = useListNavigation({
    items: list.items,
    total: list.total,
    offset: list.offset,
    onLoadMore: loadMore,
    onJumpToStart: jumpToStart,
    onJumpToEnd: jumpToEnd,
    onApprove: item => { if (canFix(item) || item.approved) toggle(item) },
    onEdit: item => { if (!item.pending && !item.ignored) setEditing({ scanId, item }) },
    onSearchFocus: () => searchRef.current?.focus(),
    resetKey: `${activeFilter}|${search}|${scanId}`,
  })

  // Back to where it was in the last scan, until somebody scrolls it themselves.
  useLayoutEffect(() => {
    const [back, node] = [place.current, containerRef.current]
    if (!back || !node || window_.scanId !== scanId) return
    if (back.set != null && node.scrollTop !== back.set) { place.current = null; return }
    node.scrollTop = back.top
    back.set = node.scrollTop
  }, [window_, scanId])

  function onScroll(e) {
    // Not the list being emptied for a new scan.
    if (windowRef.current.scanId === scanId) scrolled.current = e.currentTarget.scrollTop
  }

  // As the list has it now, unless it has left the list or the scan has been replaced.
  const editingItem = editing && ((editing.scanId === scanId && list.items.find(b => b.path === editing.item.path)) || editing.item)
  const issueCount = counts.issues ?? 0
  const unidentified = counts.no_match ?? 0
  const visible = filters.filter(f => (counts[f.id] ?? 0) > 0 || f.id === activeFilter || f.id === 'all')

  // Counts for a list since left say nothing about what a click would do now.
  const counted = actions.of?.scanId === scanId && actions.of.filter === activeFilter &&
    actions.of.query === search && actions.of.exclude === excluded ? actions : null
  const buttons = bulkButtons(counted, {
    filterLabel: filters.find(f => f.id === activeFilter)?.label, search,
  })

  const fix = fixButton(actions.approved, actions.waiting)

  const unit = (type?.unit ?? 'items').toLowerCase()
  const one = unit.replace(/s$/, '')
  const carriesFiles = e => Array.from(e.dataTransfer?.types ?? []).includes('Files')

  // A folder dropped from Finder or Explorer re-scans the part of the library
  // it is in, and keeps everything else from the scan already here.
  const dropHandlers = {
    onDragEnter: e => {
      if (!carriesFiles(e) || scanning) return
      e.preventDefault()
      setDragDepth(d => d + 1)
    },
    onDragOver: e => {
      if (!carriesFiles(e) || scanning) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
    },
    onDragLeave: e => {
      if (!carriesFiles(e)) return
      setDragDepth(d => Math.max(0, d - 1))
    },
    onDrop: e => {
      if (!carriesFiles(e)) return
      e.preventDefault()
      setDragDepth(0)
      if (scanning) return
      const files = Array.from(e.dataTransfer.files)
      if (files.length !== 1) {
        setDropError('Drop one folder at a time.')
        return
      }
      const dropped = window.electron.pathForFile(files[0])
      if (!dropped) {
        setDropError('That is not a folder on this computer.')
        return
      }
      setDropError(null)
      onScanFolder?.(dropped)
    },
  }

  return (
    <div className={`library-view${dragDepth > 0 ? ' drop-armed' : ''}`} {...dropHandlers}>
      {dragDepth > 0 && (
        <div className="drop-overlay" aria-hidden="true">
          <div className="drop-overlay-card">
            <strong>Drop to scan just this folder</strong>
            <span>
              Its top-level folder is walked again and anything new in it is looked up. The rest of
              the library is kept as it is.
            </span>
          </div>
        </div>
      )}
      <div className="library-header">
        <div className="library-title-row">
          <button className="back-btn" onClick={onBack} title="Back to all libraries" aria-label="Back to all libraries">←</button>
          <div className="library-heading">
            <h1 className="library-name" title={rootPath}>{name}</h1>
            <div className="library-sub-stats">
              {(total ?? 0).toLocaleString()} {unit}
              {' · '}
              {issueCount > 0 && `${issueCount.toLocaleString()} need attention · `}
              {unidentified > 0 && <>
                <button className="link-btn" onClick={() => setActiveFilter('no_match')}>
                  {unidentified.toLocaleString()} not identified
                </button>
                {' · '}
              </>}
              {issueCount === 0 && unidentified === 0 && 'Nothing needs attention · '}
              {actions.approved.toLocaleString()} approved
              {actions.waiting > 0 && ` (${actions.waiting.toLocaleString()} still being looked up)`}
              {counts.ignored > 0 && <>
                {' · '}
                <button className="link-btn" onClick={() => setActiveFilter('ignored')}>
                  {counts.ignored.toLocaleString()} ignored
                </button>
              </>}
              {skipped?.length > 0 && <>
                {' · '}
                <button className="link-btn" onClick={() => setShowSkipped(s => !s)} aria-expanded={showSkipped}>
                  {skipped.length.toLocaleString()} skipped
                </button>
              </>}
            </div>
          </div>
        </div>
        <div className="library-actions">
          <input
            ref={searchRef}
            className="library-search"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder={`Search ${type?.searchHint ?? 'title'}, path…  (/)`}
            spellCheck={false}
            aria-label="Search library"
          />
          <button onClick={() => setRescanning(true)} disabled={scanning}>
            {scanning ? 'Scanning…' : 'Re-scan'}
          </button>
          <button className="primary" onClick={onExecute} disabled={fix.disabled || scanning}
            title={scanning ? 'Nothing can be moved while the library is being scanned' : undefined}>{fix.label}</button>
        </div>
      </div>

      {/* Driven by scanInfo.enriching as well as the per-item stream: the
          first lookup takes a second to land, and a library full of pending
          cards with no explanation above them is worse than a bar at zero. */}
      {(enrichProgress || scanInfo?.enriching) && (
        <div className="notice notice-progress">
          <span
            className="notice-bar"
            style={{ '--pct': `${Math.round(((enrichProgress?.done ?? 0) / Math.max(enrichProgress?.total ?? scanInfo?.discovered ?? 1, 1)) * 100)}%` }}
          />
          <span>
            Looking up metadata — <strong>{enrichProgress?.done ?? 0}</strong> of{' '}
            <strong>{enrichProgress?.total ?? scanInfo?.discovered ?? 0}</strong>. You can review
            and fix what has already resolved while this finishes.
          </span>
          <button className="link-btn" onClick={onStopEnriching}>Stop looking up</button>
        </div>
      )}

      {showSkipped && skipped?.length > 0 && (
        <div className="notice notice-info skipped-list">
          <div className="skipped-head">
            <span>
              Left out of this scan: <strong>{skipped.length.toLocaleString()}</strong>{' '}
              {skipped.length === 1 ? 'folder or file' : 'folders and files'}. Nothing here will be moved.
            </span>
            <button className="link-btn" onClick={() => setShowSkipped(false)}>Hide</button>
          </div>
          <ul>
            {skipped.map(s => (
              <li key={s.relativePath}>
                <code>{s.relativePath}</code> <span className="skipped-reason">{s.reason}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {!enrichProgress && !scanInfo?.enriching && scanInfo?.cancelled && (
        <div className="notice notice-warning">
          <span>
            {scanInfo.error
              ? <>Metadata lookup stopped because something went wrong ({scanInfo.error})</>
              : 'Metadata lookup stopped early'}{' '}
            — <strong>{scanInfo.analysed}</strong> of{' '}
            <strong>{scanInfo.discovered}</strong> {(type?.unit ?? 'items').toLowerCase()} were looked up. The rest have not been
            checked yet.
          </span>
          <button className="link-btn" onClick={() => onRescan('soft')} disabled={scanning}>Finish the lookups</button>
        </div>
      )}

      {!enrichProgress && !scanInfo?.enriching && lookupsNotice(scanInfo, one, unit) && (
        <div className="notice notice-warning">
          <span>{lookupsNotice(scanInfo, one, unit)}</span>
          <button className="link-btn" onClick={() => onRescan('soft')} disabled={scanning}>Scan again</button>
        </div>
      )}

      {walk && (
        <div className="notice notice-progress" role="status">
          <span>
            This library is being scanned again. {walk.message} You can go on meanwhile: what you
            decide here is carried over.
          </span>
          <button className="link-btn" onClick={onStopWalk} disabled={walk.label === 'Stopping…'}>
            {walk.label === 'Stopping…' ? walk.label : 'Cancel scan'}
          </button>
        </div>
      )}

      {renewed && (
        <div className={`notice ${renewed.stoppedMove ? 'notice-warning' : 'notice-info'}`} role="status">
          <span>
            {renewed.stoppedMove
              ? 'This library was scanned again, so nothing was moved. Look over the new list, then press Fix again.'
              : 'This library was scanned again, and this is the new list. What you had approved still is, wherever the same move is proposed.'}
          </span>
          <button className="link-btn" onClick={onDismissRenewed}>Dismiss</button>
        </div>
      )}

      {partial && (
        <div className="notice notice-info">
          <span>
            Scanned <strong>{partial.folder}</strong> — {partial.found.toLocaleString()} {partial.found === 1 ? one : unit}
            {partial.added > 0 ? <>, <strong>{partial.added}</strong> new</> : ', nothing new'}.
          </span>
          <button className="link-btn" onClick={onDismiss}>Dismiss</button>
        </div>
      )}

      {interrupted && (
        <div className="notice notice-warning">
          {interruptedNotice(interrupted)}
          <button className="link-btn" onClick={onDismissInterrupted}>Dismiss</button>
        </div>
      )}

      {justIgnored && (
        <div className="notice notice-info">
          <span>
            Ignoring <strong>{justIgnored.folderName}</strong>. It stays where it is, and the Ignored tab lists it.
          </span>
          <button className="link-btn" onClick={() => ignore(justIgnored, false)}>Undo</button>
          <button className="link-btn" onClick={() => setJustIgnored(null)}>Dismiss</button>
        </div>
      )}

      {dropError && (
        <div className="notice notice-warning">
          {dropError}
          <button className="link-btn" onClick={() => setDropError(null)}>Dismiss</button>
        </div>
      )}

      {exported && (
        <div className="notice notice-info">
          {exported}
          <button className="link-btn" onClick={() => setExported(null)}>Dismiss</button>
        </div>
      )}

      {error && (
        <p className="error-msg library-error" role="alert">
          {error} <button className="link-btn" onClick={onDismiss}>Dismiss</button>
        </p>
      )}

      <FilterBar
        filters={visible}
        counts={counts}
        active={activeFilter}
        onChange={setActiveFilter}
      />

      {/* What acts on everything the filter and the search match, under the
          filters it depends on. Only the button that moves files is above. */}
      <div className="bulk-bar" role="group" aria-label="Everything in this filter">
        <button onClick={() => bulk('safe')} disabled={!counted?.unselectedSafe}>
          Select safe fixes{counted?.unselectedSafe > 0 ? ` (${counted.unselectedSafe.toLocaleString()})` : ''}
        </button>
        <button onClick={() => bulk('fixable')} disabled={buttons.approve.disabled} title={buttons.approve.title}>
          {buttons.approve.label}
        </button>
        <button onClick={() => bulk('clear')} disabled={buttons.unapprove.disabled} title={buttons.unapprove.title}>
          {buttons.unapprove.label}
        </button>
        <button className="bulk-export" onClick={exportPlan} disabled={actions.fixable === 0}>Export plan</button>
      </div>

      <div className="item-list" ref={containerRef} onScroll={onScroll}>
        {list.total === 0 && (
          <p className="list-empty">
            {search
              ? <>Nothing matches “{search}”. <button className="link-btn" onClick={() => setQuery('')}>Clear search</button></>
              : <>Nothing in this filter. <button className="link-btn" onClick={() => setActiveFilter('all')}>Show all</button></>}
          </p>
        )}
        {list.items.map((item, i) => (
          <ItemCard
            key={item.path}
            item={item}
            type={type}
            index={i}
            focused={cursor === i}
            approved={!!item.approved}
            suppressed={suppressed}
            duplicate={duplicateInfoFor(item, groups, type)}
            onChooseKeeper={chooseKeeper}
            onToggle={() => toggle(item)}
            onFocus={() => setCursor(i)}
            onEdit={() => setEditing({ scanId, item })}
            onIgnore={() => ignore(item)}
          />
        ))}
        {hasMore && (
          <div className="list-more" ref={sentinelRef}>
            <button className="link-btn" onClick={loadMore}>
              Showing {loaded} of {list.total} — show more
            </button>
          </div>
        )}
      </div>

      <div className="shortcut-hint">
        <kbd>j</kbd><kbd>k</kbd> move · <kbd>a</kbd> approve · <kbd>e</kbd> edit ·
        {' '}<kbd>/</kbd> search · <kbd>g</kbd>/<kbd>G</kbd> top/bottom · drop a folder to scan just that part
      </div>

      {rescanning && (
        <RescanDialog
          libraryId={libraryId}
          type={type}
          onCancel={() => setRescanning(false)}
          onConfirm={mode => { setRescanning(false); onRescan(mode) }}
        />
      )}

      {editingItem && (
        <EditDrawer
          item={editingItem}
          type={type}
          libraryId={libraryId}
          scanId={editing.scanId}
          replaced={editing.scanId !== scanId}
          onClose={() => setEditing(null)}
          onApplied={updated => {
            if (!updated) return
            const { others = [], ...edited } = updated
            const now = new Map([edited, ...others].map(item => [item.path, item]))
            setWindow(w => ({ ...w, items: w.items.map(b => ({ ...b, ...now.get(b.path) })) }))
            // What it is now may be a copy of something else, or no longer be one.
            loadDuplicates()
            refresh({ page: false })
          }}
        />
      )}
    </div>
  )
}
