const path = require('path')
const settingsRepo = require('./db/repo/settings')
const librariesRepo = require('./db/repo/libraries')
const scansRepo = require('./db/repo/scans')
const itemsRepo = require('./db/repo/items')
const cacheRepo = require('./db/repo/cache')
const mediaTypes = require('./media')
const { diffVocabulary, storedDiff } = require('./structure')
const secrets = require('./secrets')
const { relativeWithin } = require('./paths')
const { defaultSettings, isSetting, isChoice } = require('../shared/app-settings.mjs')
const { transaction } = require('./db')

// Library and scan state, and the translation between a database row and the
// object shape the renderer works in.
//
// Settings are split in two. Global settings — the theme — belong to
// the app and live in `app_setting`. Everything else is a property of one
// library: its root, and whatever its media type declares it needs — an Audible
// region, a TMDB key. Those live in `library.options`, so a second library
// cannot inherit or clobber the first one's, and their defaults come from the
// type rather than from a constant here.

// The type `ensureLibrary` assumes when the caller does not say. It exists for
// one caller — the rescan path, which is always rescanning a library that
// already has a type — and not as a statement about what libraries are.
const MEDIA_TYPE = 'audiobooks'
const ACTIVE_LIBRARY = 'active_library_id'

// There was once a `concurrency` setting here too. Nothing ever read it: how
// fast a provider may be asked is the provider client's own rate limiter, set
// from that provider's published policy, not something to offer a user who
// could only get the app blocked by raising it.
//
// Which there are, and what each may be, is in `shared/app-settings.mjs`. One stored that
// is not a choice any more, or never was, reads as what it is by default.
function globalSettings(db) {
  const out = defaultSettings()
  for (const key of Object.keys(out)) {
    const stored = settingsRepo.get(db, key)
    if (isChoice(key, stored)) out[key] = stored
  }
  return out
}

function saveGlobalSettings(db, patch = {}) {
  const given = Object.entries(patch).filter(([key]) => isSetting(key))
  for (const [key, value] of given) {
    if (!isChoice(key, value)) throw new Error(`${value} is not one of the choices for ${key}.`)
  }
  for (const [key, value] of given) settingsRepo.set(db, key, value)
  return globalSettings(db)
}

// --- libraries -----------------------------------------------------------

// A credential a type marks `shared: '<name>'` can be held once for the app, under
// that name, and used by every library whose type declares the same one. A
// library's own key, where it has one, comes first.
const SHARED_CREDENTIALS = 'shared_credentials'
// Set once the keys saved before there was sharing have been looked at.
const SHARED_DECIDED = 'shared_credentials_decided'

const sharedFields = mediaType =>
  (mediaTypes.get(mediaType)?.settings ?? []).filter(f => f.credential && f.shared)

const trimmed = value => String(value ?? '').trim()

const storedShared = db => settingsRepo.get(db, SHARED_CREDENTIALS, null) ?? {}
const sharedCredential = (db, name) => trimmed(secrets.unseal(storedShared(db)[name] ?? ''))
// Whether there is one at all, openable today or not. Nothing may write over it
// merely because the keychain would not open it.
const hasShared = (db, name) => !!storedShared(db)[name]

function saveShared(db, name, value) {
  const { [name]: _, ...rest } = storedShared(db)
  settingsRepo.set(db, SHARED_CREDENTIALS, value ? { ...rest, [name]: secrets.seal(value) } : rest)
}

// For a key that comes from somewhere other than a library's settings.
const saveSharedCredential = (db, name, value) => saveShared(db, name, trimmed(value))

// Whose key each of a library's shareable credentials is: its 'own', the
// 'shared' one, or null for neither.
function credentialSources(db, row) {
  return Object.fromEntries(sharedFields(row.mediaType).map(f => {
    if (trimmed(secrets.unseal(row.options?.[f.id]))) return [f.id, 'own']
    return [f.id, sharedCredential(db, f.shared) ? 'shared' : null]
  }))
}

// Every shared credential a type declares, as the settings screens need it:
// whether there is one, and which libraries depend on it. Never the key.
function sharedCredentials(db) {
  const names = [...new Set(mediaTypes.list().flatMap(t => sharedFields(t.id).map(f => f.shared)))]
  const rows = librariesRepo.list(db)
  return names.map(id => ({
    id,
    set: !!sharedCredential(db, id),
    usedBy: rows
      .filter(row => sharedFields(row.mediaType).some(f => f.shared === id && credentialSources(db, row)[f.id] === 'shared'))
      .map(row => row.name),
  }))
}

// Libraries with a key of their own keep it. The rest have none from now on.
function forgetSharedCredential(db, name) {
  saveShared(db, name, null)
  return sharedCredentials(db)
}

// Once: keys saved before they could be shared. Where every one saved under a
// name is the same, that is the shared one from now on. Where they differ nobody
// has said which should be, and each library keeps its own. A key the keychain
// will not open now may open later, so then nothing is decided yet.
function adoptSharedCredentials(db) {
  if (settingsRepo.has(db, SHARED_DECIDED)) return 0
  const held = librariesRepo.list(db, { includeArchived: true }).flatMap(row => sharedFields(row.mediaType)
    .filter(f => trimmed(row.options?.[f.id]))
    .map(f => ({ row, field: f, value: trimmed(secrets.unseal(row.options[f.id])) })))
  // One typed as shared while an earlier launch could not decide counts too.
  const typed = Object.keys(storedShared(db)).map(name => ({ name, value: sharedCredential(db, name) }))
  if ([...held, ...typed].some(k => !k.value)) return 0
  let adopted = 0
  // The shared copy is written and the libraries' copies dropped together, or
  // neither is.
  transaction(db, () => {
    settingsRepo.set(db, SHARED_DECIDED, true)
    for (const name of new Set(held.map(h => h.field.shared))) {
      const those = held.filter(h => h.field.shared === name)
      const values = new Set([...those, ...typed.filter(t => t.name === name)].map(k => k.value))
      if (values.size > 1) continue
      saveShared(db, name, those[0].value)
      for (const { row, field } of those) dropOwn(db, row.id, field.id)
      adopted += those.length
    }
  })
  return adopted
}

function dropOwn(db, libraryId, fieldId) {
  const { [fieldId]: _, ...options } = librariesRepo.get(db, libraryId).options ?? {}
  librariesRepo.update(db, libraryId, { options })
}

// The fields a type marks `credential`. These are sealed on the way into the
// database, opened on the way out, and never handed to the renderer.
const credentialIds = mediaType =>
  (mediaTypes.get(mediaType)?.settings ?? []).filter(f => f.credential).map(f => f.id)

function withCredentials(mediaType, options, transform) {
  const out = { ...options }
  for (const id of credentialIds(mediaType)) {
    if (out[id] !== undefined) out[id] = transform(out[id])
  }
  return out
}

const sealOptions = (mediaType, options) => withCredentials(mediaType, options, secrets.seal)

function describeLibrary(db, library) {
  if (!library) return null
  const credentialSource = credentialSources(db, library)
  const shared = Object.fromEntries(sharedFields(library.mediaType)
    .filter(f => credentialSource[f.id] === 'shared').map(f => [f.id, sharedCredential(db, f.shared)]))
  return {
    id: library.id,
    mediaType: library.mediaType,
    name: library.name,
    rootPath: library.rootPath,
    layout: library.layout,
    createdAt: library.createdAt,
    // The type's declared defaults underneath whatever this library was given,
    // so a setting added to a type later reaches libraries created before it.
    options: {
      ...withCredentials(library.mediaType, {
        ...mediaTypes.defaultOptions(mediaTypes.get(library.mediaType)),
        ...library.options,
      }, secrets.unseal),
      ...shared,
    },
    credentialSource,
  }
}

// A library as the renderer may see it: its credentials reduced to whether
// each one is set. The settings screen shows "saved" and offers to replace
// one; it has no reason to hold the key itself, and a renderer compromised by
// something it displayed would otherwise have it to send somewhere.
function forRenderer(library) {
  if (!library) return library
  const ids = credentialIds(library.mediaType)
  const options = { ...library.options }
  const credentialsSet = []
  for (const id of ids) {
    if (String(options[id] ?? '').trim()) credentialsSet.push(id)
    delete options[id]
  }
  return { ...library, options, credentialsSet }
}

// Seal any credential still stored as it was typed: every one saved before
// sealing existed, and any saved while no keychain was available. Run once at
// startup, after the backend is set.
function sealStoredCredentials(db) {
  let sealed = 0
  for (const [name, value] of Object.entries(storedShared(db))) {
    if (secrets.seal(value) !== value) saveShared(db, name, value)
  }
  for (const row of librariesRepo.list(db)) {
    const next = sealOptions(row.mediaType, row.options ?? {})
    if (JSON.stringify(next) !== JSON.stringify(row.options ?? {})) {
      librariesRepo.update(db, row.id, { options: next })
      sealed++
    }
  }
  return sealed
}

function activeLibrary(db) {
  const id = settingsRepo.get(db, ACTIVE_LIBRARY)
  if (id != null) {
    const library = librariesRepo.get(db, id)
    if (library) return describeLibrary(db, library)
  }
  return describeLibrary(db, librariesRepo.list(db)[0] ?? null)
}

function setActive(db, libraryId) {
  settingsRepo.set(db, ACTIVE_LIBRARY, libraryId)
}

// Pointing the app at a different root makes that root the library. The
// previous one keeps its row, its options and its scans rather than being
// overwritten — the whole reason for a table instead of one JSON document.
function ensureLibrary(db, rootPath, { mediaType = MEDIA_TYPE, name, options } = {}) {
  const existing = librariesRepo.byRoot(db, rootPath, mediaType)
  const library = existing ?? librariesRepo.ensure(db, {
    mediaType,
    name: name ?? mediaTypes.get(mediaType)?.label ?? mediaType,
    rootPath,
    options: sealOptions(mediaType, { ...mediaTypes.defaultOptions(mediaTypes.get(mediaType)), ...options }),
  })
  if (existing && options) {
    librariesRepo.update(db, library.id, { options: { ...library.options, ...sealOptions(mediaType, options) } })
  }
  setActive(db, library.id)
  return describeLibrary(db, librariesRepo.get(db, library.id))
}

// Who a typed key is for. `shared` saves it for every library that has none of
// its own, this one included; with nothing typed, the library goes over to the
// shared key, or its own becomes that key when there is none. `own` keeps it to
// this library. Answers the options left to save on the library itself.
function applyScope(db, library, given, scope) {
  const options = { ...given }
  for (const f of sharedFields(library.mediaType)) {
    const typed = trimmed(options[f.id])
    const own = trimmed(secrets.unseal(library.options?.[f.id]))
    if (scope[f.id] === 'own' && !typed && !own) throw new Error(`Type the ${f.label} this library should use.`)
    if (scope[f.id] !== 'shared') continue
    delete options[f.id]
    const next = typed || (hasShared(db, f.shared) ? null : own)
    if (next) saveShared(db, f.shared, next)
    // The library's copy goes only once another is there to be used. One the
    // keychain will not open today is left where it is.
    if (next || (own && sharedCredential(db, f.shared))) dropOwn(db, library.id, f.id)
  }
  return options
}

function updateLibrary(db, libraryId, patch = {}) {
  const library = librariesRepo.get(db, libraryId)
  if (!library) return null
  const { credentialScope, ...next } = patch
  if (credentialScope) {
    return transaction(db, () => {
      const options = applyScope(db, library, patch.options ?? {}, credentialScope)
      return updateLibrary(db, libraryId, { ...next, options })
    })
  }
  if (patch.options) {
    // A blank credential means "leave it as it is": the renderer is never sent
    // the key, so a settings form saved without retyping it sends nothing.
    const given = { ...patch.options }
    for (const id of credentialIds(library.mediaType)) {
      if (!String(given[id] ?? '').trim()) delete given[id]
    }
    next.options = { ...librariesRepo.get(db, libraryId).options, ...sealOptions(library.mediaType, given) }
  }
  return describeLibrary(db, librariesRepo.update(db, libraryId, next))
}

function listLibraries(db) {
  return librariesRepo.list(db).map(library => describeLibrary(db, library))
}

function libraryOr(db, libraryId) {
  if (libraryId == null) return activeLibrary(db)
  return describeLibrary(db, librariesRepo.get(db, libraryId))
}

// --- the home screen -----------------------------------------------------

// A media type as the renderer sees it. Everything here is presentational
// except `status`, which is what makes a type the app cannot organise yet
// render as a "coming soon" card instead of being hardcoded out of the list.
function describeType(type) {
  if (!type) return null
  const {
    id, label, kind, service, status, unit, metric, icon, settings, roles, names,
    capabilities, idLabel, idField, templates, tokens, card, editFields, record, searchFrom, searchWith, dupeFields, dupeId, dupeSplit, dupeNote, searchHint, notForAgents, remarks,
  } = type
  return {
    id, label, kind, service, status, unit, metric, icon, settings, idLabel, idField,
    roles,
    // What the review card puts in each of its slots, what the edit drawer
    // asks for, and what makes two items the same one. All of it is field
    // names rather than values, so the renderer fills a card for a film
    // without ever having been told what a film is.
    card: card ?? null,
    editFields: editFields ?? [],
    // What one of its provider's records is known by, and what is taken from it
    // beside the fields of the form.
    record: record ?? null,
    searchFrom: searchFrom ?? null,
    searchWith: searchWith ?? null,
    dupeFields: dupeFields ?? [],
    dupeId: dupeId ?? idField ?? null,
    dupeSplit: dupeSplit ?? [],
    dupeNote: dupeNote ?? null,
    searchHint: searchHint ?? null,
    // The issue codes that say what an item is, and nothing wrong with it.
    remarks: remarks ?? [],
    // Why its provider may not be asked for an agent, where it may not.
    notForAgents: notForAgents?.why ?? null,
    // The layout presets this type offers and the tokens a hand-written
    // pattern may use, so the settings screen can offer both without knowing
    // that an audiobook has a series.
    templates: templates ?? [],
    tokens: tokens ?? [],
    // The names of the differences a move would fix, so the review screen can
    // say "fixes author folder, series number" without knowing what an
    // audiobook is. Only a type with a name parser has them.
    diffLabels: diffVocabulary(type).labels,
    diffOrder: diffVocabulary(type).order,
    capabilities,
    // Whether there is a report to ask for on the artwork its items have.
    reportsArt: typeof type.surveyArt === 'function',
  }
}

function mediaTypeList() {
  return mediaTypes.list().map(describeType)
}

function describeTypeFor(db, libraryId) {
  const library = libraryOr(db, libraryId)
  return library ? describeType(mediaTypes.get(library.mediaType)) : null
}

// The fourth card metric, which differs per type. Only a type whose phase has
// landed can answer one; the rest report null and the card shows a dash rather
// than a confident zero.
function extraMetric(db, type) {
  if (type?.metric?.id === 'cachedLookups') return cacheRepo.count(db, type.provider)
  return null
}

// One card per library, ready to render.
//
// `isScanning` is asked rather than read from the database: a scan in flight
// lives in the main process's enrichment map, so a crash mid-scan cannot leave
// a library claiming to be scanning forever. `isWalking` is the part of a scan
// before there is anything to review.
function libraryCards(db, { isScanning = () => false, isWalking = () => false } = {}) {
  return librariesRepo.list(db).map(row => {
    const library = describeLibrary(db, row)
    const type = mediaTypes.get(library.mediaType)
    const { scan, items, issues, unidentified, pending } = librariesRepo.overview(db, library.id, { remarks: type?.remarks })
    return {
      ...library,
      type: describeType(type),
      scanId: scan?.id ?? null,
      walking: isWalking(library.id),
      metrics: {
        items,
        issues,
        lastScannedAt: scan?.finishedAt ?? scan?.startedAt ?? null,
        extra: extraMetric(db, type),
      },
      missingCredentials: mediaTypes.missingCredentials(type, library).map(c => c.id),
      state: mediaTypes.libraryState({
        type, library, scan, issues, unidentified, pending, scanning: isScanning(library.id),
      }),
    }
  })
}

// Deliberately not `ensureLibrary`. The add-library flow has been handed a
// media type and a name and means to create something; `ensure` exists so that
// re-scanning a known root does not fork a second library out of it. Pointing
// the flow at a root that already has a library of that type opens it instead
// of creating a duplicate — the caller is told which happened so it can say so.
function addLibrary(db, { mediaType, rootPath, name, options = {}, credentialScope = {} } = {}) {
  const type = mediaTypes.get(mediaType)
  if (!type) throw new Error(`unknown media type: ${mediaType}`)

  const existing = librariesRepo.byRoot(db, rootPath, mediaType)
  if (existing) {
    setActive(db, existing.id)
    return { library: describeLibrary(db, existing), created: false }
  }

  const id = transaction(db, () => {
    const given = { ...options }
    for (const f of sharedFields(mediaType)) {
      // Adding a library never replaces a key other libraries are using.
      if (credentialScope[f.id] !== 'shared' || !trimmed(given[f.id]) || hasShared(db, f.shared)) continue
      saveShared(db, f.shared, trimmed(given[f.id]))
      delete given[f.id]
    }
    return librariesRepo.create(db, {
      mediaType,
      rootPath,
      name: String(name ?? '').trim() || type.label,
      // Whatever the flow was told, on top of the type's own declared defaults.
      options: sealOptions(mediaType, { ...mediaTypes.defaultOptions(type), ...given }),
    })
  })
  setActive(db, id)
  return { library: describeLibrary(db, librariesRepo.get(db, id)), created: true }
}

// Removing a library takes its scans, items and issues with it — the foreign
// keys cascade — and never touches a file on disk. `moves.log` stays where it
// is, next to the library, which is the whole reason the log lives there and
// not in here; the `move_batch` mirror keeps its rows with a null library.
function removeLibrary(db, libraryId) {
  const library = librariesRepo.get(db, libraryId)
  if (!library) return false

  librariesRepo.remove(db, libraryId)
  // SQLite gives a removed library's id to the next one.
  dropParkedIgnored(db, libraryId)
  // A key goes with the last library that could use it, as it always has.
  const left = new Set(librariesRepo.list(db, { includeArchived: true })
    .flatMap(l => sharedFields(l.mediaType).map(f => f.shared)))
  for (const f of sharedFields(library.mediaType)) {
    if (!left.has(f.shared) && hasShared(db, f.shared)) saveShared(db, f.shared, null)
  }
  if (settingsRepo.get(db, ACTIVE_LIBRARY) === libraryId) {
    const next = librariesRepo.list(db)[0]
    if (next) setActive(db, next.id)
    else settingsRepo.remove(db, ACTIVE_LIBRARY)
  }
  return true
}

// --- scans ---------------------------------------------------------------

function scanSummary(scan) {
  return {
    cancelled: scan.status === 'cancelled',
    enriching: scan.status === 'enriching',
    analysed: scan.analysed,
    discovered: scan.discovered,
    apiCalls: scan.apiCalls,
    apiErrors: scan.apiErrors,
    completedAt: scan.finishedAt ?? scan.startedAt,
  }
}

function currentScan(db, libraryId) {
  const library = libraryOr(db, libraryId)
  if (!library) return null
  const scan = scansRepo.latest(db, library.id)
  return scan ? { library, scan } : null
}

// Everything about the current scan *except* its items — those are asked for a
// page at a time. This used to hand over the whole library on every call,
// which is what made an eighteen-thousand-item library impossible.
function describeScan(db, libraryId) {
  const current = currentScan(db, libraryId)
  if (!current) return null
  const { library, scan } = current
  const root = library.rootPath

  return {
    libraryId: library.id,
    scanId: scan.id,
    libraryPath: root,
    scannedAt: scan.startedAt,
    total: itemsRepo.countForScan(db, scan.id),
    approved: itemsRepo.approvedCount(db, scan.id),
    skipped: scansRepo.listSkipped(db, scan.id).map(s => ({
      path: path.join(root, s.relativePath),
      relativePath: s.relativePath,
      reason: s.reason,
    })),
    scan: { ...scanSummary(scan), ...itemsRepo.lookupsLeft(db, scan.id) },
  }
}

// Discarding a scan drops its items, issues and skipped folders with it — the
// library, its settings and the metadata cache all survive, exactly as
// clearing session.json used to leave settings.json and the cache alone.
function clearScans(db, libraryId) {
  const library = libraryOr(db, libraryId)
  if (!library) return false
  const scan = scansRepo.latest(db, library.id)
  transaction(db, () => {
    // Discarding is for matches that came out wrong. What the user set aside is
    // not one of those, and is parked until a scan is stored that can hold it.
    if (scan) park(db, library.id, [...parkedIgnored(db, library.id), ...itemsRepo.ignoredPaths(db, scan.id)])
    scansRepo.removeForLibrary(db, library.id)
  })
  return true
}

// Ignored paths with no item to hold the mark: the scan was discarded, or the
// one stored since found nothing.
const ignoredKey = libraryId => `ignored_paths:${libraryId}`
const parkedIgnored = (db, libraryId) => settingsRepo.get(db, ignoredKey(libraryId), [])
const dropParkedIgnored = (db, libraryId) => settingsRepo.remove(db, ignoredKey(libraryId))
const park = (db, libraryId, paths) => settingsRepo.set(db, ignoredKey(libraryId), [...new Set(paths)])

// An undo needs no scan, so what is parked has to follow it on its own.
// `moved` is [from, to] pairs, and `recased` the folders renamed by case alone.
function moveParkedIgnored(db, libraryId, moved, recased = []) {
  const parked = parkedIgnored(db, libraryId)
  if (parked.length === 0) return
  const to = new Map(moved)
  park(db, libraryId, parked.map(p => recased.reduce(
    (at, [from, now]) => (at.startsWith(from + path.sep) ? now + at.slice(from.length) : at),
    to.get(p) ?? p)))
}

// --- row ↔ item ----------------------------------------------------------

// An item row in the shape the renderer works in. Absolute paths and
// `segments` are derived from the library root rather than stored, so
// remounting the library somewhere else does not invalidate the scan.
//
// The type is optional because most readers only want the generic shape. When
// it is given, the fields the type reads off a folder name and the scan facts
// it kept in `extra` are merged back on, so an item rebuilt from its row is
// indistinguishable from one fresh out of the scanner.
function toItem(root, item, type = null) {
  const absolute = path.join(root, item.relPath)
  const out = {
    path: absolute,
    relativePath: item.relPath,
    // Folder or file. Which checks preflight applies and which executor path
    // runs both turn on this, so it travels with the item rather than being
    // inferred from the type.
    kind: item.kind ?? 'folder',
    depth: item.depth,
    segments: item.relPath.split(path.sep),
    folderName: item.name,
    classification: item.classification,
    notInAuthorFolder: !!item.extra?.notInAuthorFolder,
    metadata: item.metadata,
    proposedPath: item.proposedRelPath ? path.join(root, item.proposedRelPath) : null,
    proposedRelativePath: item.proposedRelPath,
    confidence: item.confidence,
    changed: item.diff?.changed ?? false,
    diff: item.diff,
    structural: item.structural,
    cosmetic: item.cosmetic,
    issues: item.issues,
    lookupError: item.lookupError,
    pending: item.pending,
    edited: item.edited,
    approved: item.approved,
    ignored: !!item.extra?.ignored,
  }
  if (item.extra?.multiDisc) {
    out.multiDisc = true
    out.discCount = item.extra.discCount ?? null
  }

  // What the type reads off the name, and then what the scan worked out on top
  // of it. `extra` wins, deliberately: the name is only one of the things a
  // scan looks at, and for two media types it is the weaker one. A television
  // episode called `03.mkv` takes its season from the folder holding it, and a
  // track called `04.flac` takes almost everything from its tags — so an item
  // rebuilt from its row out of the name alone would come back knowing less
  // than the scan that stored it, and the edit drawer would re-propose it into
  // the wrong place.
  //
  // Neither may touch the core's own fields above: `kind` decides which
  // preflight guard applies, and it is not a media type's to overwrite.
  const named = type?.fieldsFromName?.(item.folderName ?? item.name) ?? {}
  for (const [key, value] of Object.entries({ ...named, ...(item.extra ?? {}) })) {
    if (!(key in out)) out[key] = value
  }
  return out
}

// The reverse: what enrichment and the edit drawer hand back, ready for the
// items repo.
function toRecord(item, { matchScore = 0, type = null } = {}) {
  return {
    relPath: item.relativePath,
    // Which field of the metadata is the provider's id is the type's answer.
    externalId: type ? type.externalIdOf(item.metadata) : (item.metadata?.asin ?? null),
    metadata: item.metadata ?? null,
    matchScore,
    confidence: item.confidence ?? 0,
    proposedRelPath: item.proposedRelativePath ?? null,
    diff: storedDiff(item.diff),
    structural: !!item.structural,
    cosmetic: !!item.cosmetic,
    pending: !!item.pending,
    edited: !!item.edited,
    lookupError: item.lookupError ?? null,
    lookupLeft: item.lookupLeft ?? null,
    issues: item.issues ?? [],
  }
}

module.exports = {
  globalSettings, saveGlobalSettings,
  activeLibrary, setActive, ensureLibrary, updateLibrary, listLibraries, libraryOr,
  forRenderer, sealStoredCredentials, sharedCredentials, forgetSharedCredential, saveSharedCredential, adoptSharedCredentials,
  mediaTypeList, describeTypeFor, libraryCards, addLibrary, removeLibrary,
  currentScan, describeScan, clearScans, scanSummary,
  parkedIgnored, dropParkedIgnored, moveParkedIgnored,
  toItem, toRecord, relativeWithin,
  MEDIA_TYPE, ACTIVE_LIBRARY,
}
