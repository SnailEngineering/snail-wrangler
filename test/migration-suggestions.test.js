const test = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { DatabaseSync } = require('node:sqlite')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { open } = require('../src/main/db')
const { MIGRATIONS, version } = require('../src/main/db/migrations')

// A database as the version before suggestions left it, with something in every table.
const ROWS = {
  app_setting: [{ key: 'theme', value: '"dark"' }, { key: 'ignored_paths:1', value: '["a/b"]' }],
  library: [
    { id: 1, media_type: 'audiobooks', name: 'Books', root_path: '/made/up', layout: null, options: '{"region":"us"}', created_at: '2026-01-01', archived_at: null },
    { id: 2, media_type: 'music', name: 'Músic', root_path: '/made/up2', layout: '{album}', options: '{}', created_at: '2026-01-01', archived_at: '2026-02-01' },
  ],
  scan: [
    { id: 1, library_id: 1, started_at: '2026-01-02', finished_at: '2026-01-02', status: 'done', discovered: 2, analysed: 2, api_calls: 1, api_errors: 0 },
    { id: 7, library_id: 1, started_at: '2026-01-03', finished_at: null, status: 'enriching', discovered: 2, analysed: 1, api_calls: 0, api_errors: 1 },
  ],
  item: [1, 7].flatMap(scan => [0, 1].map(n => ({
    id: scan * 10 + n, library_id: 1, scan_id: scan, parent_item_id: null, kind: 'folder', rel_path: `Books/${n}`, name: String(n), depth: 1,
    classification: 'clean', external_id: n ? 'B000000001' : null, metadata: n ? '{"title":"Één"}' : null, extra: '{"keptFor":"asin:x","ignored":true,"approvedFor":"p"}', match_score: 0.5, confidence: 0.75,
    proposed_rel_path: n ? 'A/1' : null, diff: '{"changed":true}', structural: 1, cosmetic: 0, pending: n, approved: n, edited: n, lookup_error: n ? null : 'offline',
  }))),
  issue: [{ item_id: 10, code: 'missing_asin', severity: 'warning', label: 'No ASIN', ordinal: 0 }],
  skipped: [{ id: 1, scan_id: 1, rel_path: 'x', reason: 'why' }],
  metadata_cache: [{ provider: 'audnexus', key_type: 'id', key: 'B000000001', payload: '{}', not_found: 0, reason: null, match_score: null, fetched_at: '2026-01-01' }],
  move_batch: [{ id: 'b1', library_id: 1, created_at: '2026-01-01', reverses: null }],
  move: [{ id: 1, batch_id: 'b1', from_rel: 'a', to_rel: 'b', kind: 'folder', status: 'moved', reason: null, updated_at: '2026-01-01' }],
}

function before() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-v1-')), 'a.db')
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(MIGRATIONS[0])
  db.exec('PRAGMA user_version = 1')
  for (const [table, rows] of Object.entries(ROWS)) {
    for (const row of rows) db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row))
  }
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name)
  assert.deepEqual(tables.sort(), Object.keys(ROWS).sort(), 'every table there was')
  db.close()
  return file
}
function assertKept(db) {
  for (const [table, rows] of Object.entries(ROWS)) assert.deepEqual(db.prepare(`SELECT * FROM ${table}`).all().map(r => ({ ...r })), rows, table)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
}
const hasTable = db => db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'suggestion%'").get().n > 0

test('migration 2: everything in a version 1 database is kept, once and again', () => {
  const file = before()
  for (let i = 0; i < 2; i++) {
    const db = open(file)
    assert.ok(version(db) >= 2)
    assertKept(db)
    assert.equal(db.prepare('SELECT count(*) AS n FROM suggestion').get().n, i)
    if (i === 0) db.exec("INSERT INTO suggestion (item_id, kind, payload, reason, status, created_at) VALUES (10, 'approve', '{}', 'x', 'open', 'now')")
    db.close()
  }
})

test('migration 2: one that fails half way leaves version 1 as it was, and is done the next time', t => {
  const file = before()
  const whole = MIGRATIONS[1]
  t.after(() => { MIGRATIONS[1] = whole })
  MIGRATIONS[1] = `${whole}; INSERT INTO nowhere VALUES (1);`
  assert.throws(() => open(file), /nowhere/)
  const db = new DatabaseSync(file)
  assert.deepEqual([version(db), hasTable(db)], [1, false])
  assertKept(db)
  db.close()
  MIGRATIONS[1] = whole
  const after = open(file)
  assert.ok(hasTable(after))
  assertKept(after)
  after.close()
})

test('migration 2: nor does one whose process is killed', () => {
  const file = before()
  const script = `
    const db = new (require('node:sqlite').DatabaseSync)(${JSON.stringify(file)})
    db.exec('BEGIN'); db.exec(require(${JSON.stringify(path.join(__dirname, '../src/main/db/migrations'))}).MIGRATIONS[1]); db.exec('PRAGMA user_version = 2')
    console.log(db.prepare('PRAGMA user_version').get().user_version)
    process.kill(process.pid, 'SIGKILL')`
  const { stdout, status } = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' })
  assert.equal(stdout.trim(), '2', 'it got as far as that')
  assert.notEqual(status, 0)
  const db = new DatabaseSync(file)
  assert.deepEqual([version(db), hasTable(db)], [1, false])
  db.close()
  const after = open(file)
  assertKept(after)
  after.close()
})

test('migration 2: a database from a newer version is refused, and is not touched', () => {
  const file = before()
  const db = new DatabaseSync(file)
  db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`)
  db.close()
  assert.throws(() => open(file), err => err.code === 'SCHEMA_TOO_NEW')
  const after = new DatabaseSync(file)
  assert.deepEqual([version(after), hasTable(after)], [MIGRATIONS.length + 1, false])
  assertKept(after)
  after.close()
})
