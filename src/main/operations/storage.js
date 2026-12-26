const fs = require('fs')
const { version } = require('../../../package.json')
const session = require('../session')
const mediaTypes = require('../media')
const cacheRepo = require('../db/repo/cache')

// What the app itself keeps on this computer, and the keys libraries share.
function storageOperations({ db, work, host, walks, enrichments }) {
  const sizeOf = file => { try { return fs.statSync(file).size } catch { return 0 } }

  function getStorage() {
    const file = db.location()
    return {
      version,
      database: { path: file, bytes: file ? sizeOf(file) + sizeOf(`${file}-wal`) : 0 },
      caches: mediaTypes.list().filter(type => type.provider && type.status === 'ready')
        .map(type => ({ id: type.provider, label: type.label, count: cacheRepo.count(db, type.provider) })),
    }
  }

  function clearProviderCache(provider) {
    if (!mediaTypes.list().some(type => type.provider === provider)) throw new Error('There is no such cache.')
    cacheRepo.clear(db, provider)
    return getStorage()
  }

  // What was deleted leaves room in the file until it is written out anew, which holds
  // everything else up for as long as it takes.
  function compactDatabase() {
    if (work.busy() || walks.size > 0 || enrichments.size > 0) {
      throw new Error('A scan or a move is running. Try again when it has finished.')
    }
    db.exec('VACUUM')
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    return getStorage()
  }

  const showDatabase = () => host.showFile(db.location())

  function saveSharedCredential(id, value) {
    if (!session.sharedCredentials(db).some(c => c.id === id)) throw new Error('No library uses such a key.')
    if (!String(value ?? '').trim()) throw new Error('Type the key first.')
    session.saveSharedCredential(db, id, value)
    return session.sharedCredentials(db)
  }

  return { getStorage, clearProviderCache, compactDatabase, showDatabase, saveSharedCredential }
}

module.exports = { storageOperations }
