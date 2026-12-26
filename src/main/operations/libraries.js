const executor = require('../executor')
const session = require('../session')
const mediaTypes = require('../media')
const templates = require('../templates')
const { layoutForServer } = require('../../shared/app-settings.mjs')
const cacheRepo = require('../db/repo/cache')
const scansRepo = require('../db/repo/scans')
const itemsRepo = require('../db/repo/items')

// How many real items the layout preview lays out. Enough to show a series
// book beside a standalone one without turning settings into a second review
// screen.
const PREVIEW_SAMPLES = 4

// Settings, media types, the libraries themselves, their layouts and their caches.
function libraryOperations(app) {
  const {
    db, work, host, enrichments, isWalking, assertNotWalking, interrupted,
    discardRuns, toRenderer, inspectRoot,
  } = app

  // --- settings and libraries ---------------------------------------------

  const getSettings = () => session.globalSettings(db)
  function saveSettings(patch) {
    const settings = session.saveGlobalSettings(db, patch)
    // The window's own background is what paints before the renderer has a
    // frame. Leaving it behind means the next launch flashes the old theme.
    if (patch?.theme) host.paintBackground(settings.theme)
    return settings
  }

  const getMediaTypes = () => session.mediaTypeList()

  // One library's type, as the renderer sees it: its roles, the words for a
  // diff, what its id is called. The review screen reads this instead of
  // knowing what an audiobook is.
  const getMediaType = libraryId =>
    session.describeTypeFor(db, libraryId)

  const listLibraries = () => session.listLibraries(db).map(toRenderer)
  const getActiveLibrary = () => toRenderer(session.activeLibrary(db))

  // The home screen, in one call: every library with the numbers its card
  // shows. A scan in flight is known here and nowhere else, so the state pill
  // has to be told about it rather than reading it back out of the database.
  const getLibraryCards = () =>
    session.libraryCards(db, { isScanning: id => enrichments.has(id), isWalking })
      .map(card => ({ ...toRenderer(card), interrupted: interrupted.get(card.id) ?? null }))
  const dismissInterrupted = libraryId => interrupted.delete(libraryId)

  // What the renderer may change about a library, and nothing else. A media
  // type is what a library *is* — its scans, filters and cache all hang off
  // it — so it is never edited, and `archivedAt` is not a settings field. An
  // option the type does not declare has no screen to have come from.
  function editablePatch(library, patch) {
    const out = {}
    for (const key of ['name', 'rootPath', 'layout']) {
      if (patch?.[key] !== undefined) out[key] = patch[key]
    }
    if (patch?.options !== undefined) {
      const declared = new Set((mediaTypes.get(library.mediaType)?.settings ?? []).map(s => s.id))
      out.options = Object.fromEntries(
        Object.entries(patch.options ?? {}).filter(([key]) => declared.has(key))
      )
    }
    if (patch?.credentialScope) {
      out.credentialScope = Object.fromEntries(
        Object.entries(patch.credentialScope).filter(([, scope]) => scope === 'own' || scope === 'shared')
      )
    }
    return out
  }

  function updateLibrary(libraryId, requested) {
    const current = session.libraryOr(db, libraryId)
    if (!current || libraryId == null) throw new Error('That library no longer exists.')
    if (requested?.mediaType !== undefined && requested.mediaType !== current.mediaType) {
      throw new Error("A library's media type can't be changed. Add a new library for the other type.")
    }
    let patch = editablePatch(current, requested)
    // A new root gets the same checks the add flow gives one, in words — not
    // the database's "UNIQUE constraint failed" when the folder is already a
    // library of this type.
    if (patch.rootPath !== undefined) {
      const rootPath = String(patch.rootPath ?? '').trim()
      if (rootPath !== current.rootPath) {
        work.assertIdle(current)
        assertNotWalking(current, 'changing its folder')
        const check = inspectRoot(rootPath, current.mediaType)
        if (!check.ok) throw new Error(check.reason)
        if (check.existing && check.existing.id !== current.id) {
          throw new Error(`That folder is already the "${check.existing.name}" library.`)
        }
        patch = { ...patch, rootPath }
      }
    }
    // A layout reaches the database only once it is known to render. Saving a
    // pattern that throws would break every proposal on the next scan, with
    // nothing on screen to say why.
    if (patch.layout !== undefined && patch.layout !== null) {
      const type = mediaTypes.get(current.mediaType)
      const check = templates.validate(mediaTypes.patternFor(type, patch.layout), type?.tokens ?? [])
      if (!check.ok) throw new Error(check.error)
    }
    const updated = session.updateLibrary(db, current.id, patch)
    if (updated.rootPath !== current.rootPath) executor.noteFormerRoot(updated.rootPath, current.rootPath)
    return toRenderer(updated)
  }

  // What a layout would do to this library, against real items from its newest
  // scan. Pure — nothing is written, so the settings screen can call it on
  // every keystroke while a pattern is being typed.
  function previewLayout(libraryId, layout) {
    const library = session.libraryOr(db, libraryId)
    if (!library) return null

    const type = mediaTypes.get(library.mediaType)
    const pattern = mediaTypes.patternFor(type, layout)
    if (!pattern) return { pattern: null, error: null, samples: [] }

    const check = templates.validate(pattern, type.tokens ?? [])
    if (!check.ok) return { pattern, error: check.error, samples: [] }

    const scan = scansRepo.latest(db, library.id)
    const root = library.rootPath
    const samples = (scan ? itemsRepo.spread(db, scan.id, PREVIEW_SAMPLES) : [])
      .map(r => session.toItem(root, r, type))
      .map(item => {
        try {
          return { from: item.relativePath, to: type.propose(item, item.metadata, root, { pattern }).proposedRelativePath }
        } catch (err) {
          if (!(err instanceof templates.TemplateError)) throw err
          return { from: item.relativePath, to: null, error: err.message }
        }
      })

    return { pattern, error: null, samples }
  }
  function setActiveLibrary(libraryId) {
    session.setActive(db, libraryId)
    return toRenderer(session.activeLibrary(db))
  }

  function addLibrary({ mediaType, rootPath, name, options, credentialScope } = {}) {
    const check = inspectRoot(rootPath, mediaType)
    if (!check.ok) throw new Error(check.reason)
    const added = session.addLibrary(db, { mediaType, rootPath: String(rootPath).trim(), name, options, credentialScope })
    // The layout their server reads best, for a library that has just been made.
    const type = mediaTypes.get(mediaType)
    const layout = added.created && layoutForServer(type, session.globalSettings(db).mediaServer)
    const library = layout ? session.updateLibrary(db, added.library.id, { layout: layout.id }) : added.library
    return { ...added, library: toRenderer(library) }
  }

  // The keys libraries share: whether each is set, and who uses it. Never the key.
  const getSharedCredentials = () => session.sharedCredentials(db)
  const forgetSharedCredential = id => session.forgetSharedCredential(db, id)

  // Never touches a file on disk. The confirmation in the UI says so, and this
  // is where that promise has to hold.
  function removeLibrary(libraryId) {
    const library = session.libraryOr(db, libraryId)
    if (library) work.assertIdle(library)
    discardRuns(libraryId)
    interrupted.delete(libraryId)
    return session.removeLibrary(db, libraryId)
  }

  const openFolderDialog = () => host.openFolder()

  // --- cache ---------------------------------------------------------------

  // The cache is namespaced by provider, and which provider a library uses is
  // a property of its media type — so clearing one library's cache leaves
  // another type's lookups alone.
  // A library that has gone (removed in another window, say) has no
  // provider, and an empty answer is the truthful one. Falling through to
  // `clear(db, null)` would have emptied every provider's cache.
  const providerFor = libraryId => {
    const library = session.libraryOr(db, libraryId)
    return mediaTypes.get(library?.mediaType)?.provider ?? null
  }

  function getCacheStats(libraryId) {
    const provider = providerFor(libraryId)
    return provider
      ? cacheRepo.stats(db, provider)
      : { asinHits: 0, asinMisses: 0, searchHits: 0, searchMisses: 0 }
  }
  function clearCache(libraryId) {
    const provider = providerFor(libraryId)
    if (provider) cacheRepo.clear(db, provider)
    return true
  }

  return {
    getSettings, saveSettings, getMediaTypes, getMediaType, listLibraries, getActiveLibrary,
    getLibraryCards, dismissInterrupted, updateLibrary, previewLayout, setActiveLibrary, inspectRoot,
    addLibrary, getSharedCredentials, forgetSharedCredential, removeLibrary, openFolderDialog,
    getCacheStats, clearCache,
  }
}

module.exports = { libraryOperations }
