const { transaction, nullable } = require('../index')

// A mirror of `moves.log`, which stays the authoritative record.
//
// The log lives next to the library, so it survives losing this database, or
// the app entirely — that is the whole point of it, and undo reads it directly.
// What the log cannot do is answer "how many batches has this library had, and
// when" across four libraries without parsing four files, which is what the
// History screen will want. So the events are mirrored here as they are
// written, and paths are stored relative to the library root like everything
// else.

function batchExists(db, batchId) {
  return !!db.prepare('SELECT 1 FROM move_batch WHERE id = ?').get(batchId)
}

function recordBatch(db, { batchId, libraryId = null, createdAt = new Date().toISOString(), reverses = null }) {
  db.prepare(`
    INSERT INTO move_batch (id, library_id, created_at, reverses) VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO NOTHING
  `).run(batchId, nullable(libraryId), createdAt, nullable(reverses))
  return batchId
}

// Announced before the batch runs, exactly as the log does, so a crash
// mid-batch still leaves a record of what was attempted.
function plan(db, { batchId, libraryId = null, reverses = null, moves }) {
  const now = new Date().toISOString()
  return transaction(db, () => {
    recordBatch(db, { batchId, libraryId, createdAt: now, reverses })
    const insert = db.prepare(`
      INSERT INTO move (batch_id, from_rel, to_rel, kind, status, updated_at)
      VALUES (?, ?, ?, ?, 'planned', ?)
    `)
    for (const m of moves) insert.run(batchId, m.fromRel, nullable(m.toRel), m.kind ?? 'folder', now)
  })
}

// Finds its rows by reading the batch once. Nothing indexes `from_rel`, so an
// UPDATE that looked for one searched the whole batch for every move in it.
function settle(db, batchId, results) {
  const now = new Date().toISOString()
  return transaction(db, () => {
    const rows = new Map()
    for (const { id, from_rel: from } of db.prepare('SELECT id, from_rel FROM move WHERE batch_id = ?').all(batchId)) {
      rows.set(from, [...(rows.get(from) ?? []), id])
    }
    const update = db.prepare('UPDATE move SET status = ?, to_rel = ?, reason = ?, updated_at = ? WHERE id = ?')
    const insert = db.prepare(`
      INSERT INTO move (batch_id, from_rel, to_rel, kind, status, reason, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    for (const r of results) {
      const known = rows.get(r.fromRel) ?? []
      for (const id of known) update.run(r.status, nullable(r.toRel), nullable(r.reason ?? null), now, id)
      // An undo settles moves that were never planned under its own batch id.
      if (known.length === 0) {
        const info = insert.run(batchId, r.fromRel, nullable(r.toRel), r.kind ?? 'folder', r.status, nullable(r.reason ?? null), now)
        rows.set(r.fromRel, [info.lastInsertRowid])
      }
    }
  })
}

function listForBatch(db, batchId) {
  return db.prepare(`
    SELECT from_rel, to_rel, kind, status, reason, updated_at
    FROM move WHERE batch_id = ? ORDER BY id
  `).all(batchId).map(r => ({
    fromRel: r.from_rel, toRel: r.to_rel, kind: r.kind,
    status: r.status, reason: r.reason, updatedAt: r.updated_at,
  }))
}

// One row per batch with its status counts — what the History screen lists,
// without reading a move log per library.
function listBatches(db, libraryId) {
  const batches = db.prepare(`
    SELECT id, created_at, reverses FROM move_batch
    WHERE library_id IS ? ORDER BY created_at DESC
  `).all(nullable(libraryId))

  const counts = db.prepare(`
    SELECT b.id AS batch_id, m.status, count(*) AS n
    FROM move_batch b JOIN move m ON m.batch_id = b.id
    WHERE b.library_id IS ? GROUP BY b.id, m.status
  `).all(nullable(libraryId))

  const byBatch = new Map()
  for (const c of counts) {
    if (!byBatch.has(c.batch_id)) byBatch.set(c.batch_id, {})
    byBatch.get(c.batch_id)[c.status] = c.n
  }

  return batches.map(b => ({
    batchId: b.id,
    createdAt: b.created_at,
    reverses: b.reverses,
    counts: { moved: 0, failed: 0, skipped: 0, planned: 0, undone: 0, ...(byBatch.get(b.id) ?? {}) },
  }))
}

// The rows of a library's batches the end of an execute never reached, counted
// by batch. A move whose outcome could not be told stays `planned` with the
// reason why, and is not one.
function unsettled(db, libraryId) {
  const rows = db.prepare(`
    SELECT m.batch_id AS id, count(*) AS n FROM move m JOIN move_batch b ON b.id = m.batch_id
    WHERE b.library_id = ? AND b.reverses IS NULL AND m.status = 'planned' AND m.reason IS NULL GROUP BY m.batch_id
  `).all(libraryId)
  return new Map(rows.map(r => [r.id, r.n]))
}

// The same for undos, a row at a time and in every library: what each was
// putting back, and where.
function unsettledUndos(db) {
  return db.prepare(`
    SELECT m.batch_id, b.library_id, b.reverses, m.from_rel, m.to_rel, m.kind
    FROM move m JOIN move_batch b ON b.id = m.batch_id
    WHERE b.reverses IS NOT NULL AND m.status = 'planned' AND m.reason IS NULL
  `).all().map(r => ({
    batchId: r.batch_id, libraryId: r.library_id, reverses: r.reverses,
    fromRel: r.from_rel, toRel: r.to_rel, kind: r.kind,
  }))
}

// The library a batch was run in; null when this database does not know.
function libraryOf(db, batchId) {
  return db.prepare('SELECT library_id FROM move_batch WHERE id = ?').get(batchId)?.library_id ?? null
}

module.exports = { recordBatch, batchExists, libraryOf, unsettled, unsettledUndos, plan, settle, listForBatch, listBatches }
