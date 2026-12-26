const crypto = require('crypto')
const path = require('path')
const { transaction, bool, nullable, json, parseJson } = require('../index')
const { whereFor, searchText, likePattern, anyIssue, ALL, IGNORED, DOUBTED } = require('../../filters')
const suggestionsRepo = require('./suggestions')

// One row per thing the scanner found. Everything here is relative to the
// library root — see migration 001.

const SELECT = `
  SELECT id, library_id, scan_id, parent_item_id, kind, rel_path, name, depth,
         classification, external_id, metadata, extra, match_score, confidence,
         proposed_rel_path, diff, structural, cosmetic, pending, approved, edited, lookup_error
  FROM item
`

function row(r, issues = []) {
  if (!r) return null
  return {
    id: r.id,
    libraryId: r.library_id,
    scanId: r.scan_id,
    parentItemId: r.parent_item_id,
    kind: r.kind,
    relPath: r.rel_path,
    name: r.name,
    depth: r.depth,
    classification: r.classification,
    externalId: r.external_id,
    metadata: parseJson(r.metadata),
    extra: parseJson(r.extra, {}),
    matchScore: r.match_score,
    confidence: r.confidence,
    proposedRelPath: r.proposed_rel_path,
    diff: parseJson(r.diff),
    structural: !!r.structural,
    cosmetic: !!r.cosmetic,
    pending: !!r.pending,
    approved: !!r.approved,
    edited: !!r.edited,
    lookupError: r.lookup_error,
    issues,
  }
}

function insertIssues(db, itemId, issues) {
  if (!issues?.length) return
  const stmt = db.prepare(`
    INSERT INTO issue (item_id, code, severity, label, ordinal) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(item_id, code) DO UPDATE SET severity = excluded.severity, label = excluded.label
  `)
  issues.forEach((issue, i) => stmt.run(itemId, issue.code, issue.severity, issue.label, i))
}

// The whole discovered set, written as one transaction. A scan that dies
// half-way leaves no half-scan behind.
function insertMany(db, { libraryId, scanId, items }) {
  return transaction(db, () => {
    const insert = db.prepare(`
      INSERT INTO item (
        library_id, scan_id, parent_item_id, kind, rel_path, name, depth,
        classification, external_id, metadata, extra, match_score, confidence,
        proposed_rel_path, diff, structural, cosmetic, pending, approved, edited, lookup_error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const ids = []
    for (const item of items) {
      const info = insert.run(
        libraryId, scanId, nullable(item.parentItemId), item.kind ?? 'folder',
        item.relPath, item.name, item.depth,
        nullable(item.classification), nullable(item.externalId),
        json(item.metadata), json(item.extra) ?? '{}',
        item.matchScore ?? 0, item.confidence ?? 0,
        nullable(item.proposedRelPath), json(item.diff),
        bool(item.structural), bool(item.cosmetic),
        bool(item.pending ?? true), bool(item.approved), bool(item.edited),
        nullable(item.lookupError)
      )
      const id = Number(info.lastInsertRowid)
      insertIssues(db, id, item.issues)
      ids.push(id)
    }
    return ids
  })
}

// Where an item goes, and what the files in it are to be called: all that an approval is
// of. The names are as they are stored, so that this and `enrichMany` spell them alike.
const GOES_TO = "(proposed_rel_path || COALESCE(json_extract(diff, '$.files'), ''))"

// The write path enrichment uses. One prepared statement reused across the
// batch, one transaction around the lot.
//
// This replaces the flush timer, the pendingWrites map and the tuned
// FLUSH_INTERVAL_MS / FLUSH_MAX_PENDING constants that used to live in ipc.js.
// All of that existed because persisting one book meant rewriting a
// multi-megabyte JSON file holding all of them; an indexed UPDATE does not
// care how many other rows there are.
function enrichMany(db, scanId, records) {
  if (!records.length) return 0
  return transaction(db, () => {
    const update = db.prepare(`
      UPDATE item SET
        external_id = ?, metadata = ?, match_score = ?, confidence = ?,
        proposed_rel_path = ?, diff = ?, structural = ?, cosmetic = ?,
        pending = ?, edited = ?, lookup_error = ?
      WHERE scan_id = ? AND rel_path = ?
    `)
    const find = db.prepare(`
      SELECT id, pending, edited, approved, json_extract(extra, '$.approvedFor') AS approved_for
      FROM item WHERE scan_id = ? AND rel_path = ?
    `)
    const approve = db.prepare("UPDATE item SET approved = ?, extra = json_remove(extra, '$.approvedFor') WHERE id = ?")
    const clearIssues = db.prepare('DELETE FROM issue WHERE item_id = ?')
    const leave = db.prepare("UPDATE item SET extra = json_set(extra, '$.lookupLeft', ?) WHERE scan_id = ? AND rel_path = ?")

    let written = 0
    for (const r of records) {
      const found = find.get(scanId, r.relPath)
      // Edited by hand since, which is not to be undone.
      if (!found || (found.edited && !found.pending)) continue
      update.run(
        nullable(r.externalId), json(r.metadata), r.matchScore ?? 0, r.confidence ?? 0,
        nullable(r.proposedRelPath), json(r.diff),
        bool(r.structural), bool(r.cosmetic),
        bool(r.pending), bool(r.edited), nullable(r.lookupError),
        scanId, r.relPath
      )
      if (r.lookupLeft) leave.run(r.lookupLeft, scanId, r.relPath)
      // Approved for somewhere else than this, which nobody has seen: see carryApprovals.
      if (found.pending) approve.run(bool(found.approved && r.proposedRelPath != null && found.approved_for === r.proposedRelPath + (r.diff?.files ? json(r.diff.files) : '')), found.id)
      clearIssues.run(found.id)
      insertIssues(db, found.id, r.issues)
      written++
    }
    return written
  })
}

// What a scan could not ask its provider about: how many items `kept` the match they
// had because the lookup failed, how many it put off till `later`, and whether it
// `gaveUp`. Noted on each item, so that a scan of one folder still says it of the rest.
function lookupsLeft(db, scanId) {
  const row = db.prepare(`
    SELECT count(CASE WHEN why IN ('failed', 'unasked') AND matched THEN 1 END) AS kept,
           count(CASE WHEN why = 'later' THEN 1 END) AS later,
           count(CASE WHEN why = 'unasked' THEN 1 END) AS unasked
    FROM (SELECT json_extract(item.extra, '$.lookupLeft') AS why, item.metadata IS NOT NULL AS matched
          FROM item WHERE item.scan_id = ? AND item.edited = 0 AND NOT (${IGNORED}))
  `).get(scanId)
  return { kept: row.kept, later: row.later, gaveUp: row.unasked > 0 }
}

// What would be moved into a top-level folder that is to hold one thing only, by the
// metadata `field` it is told apart by, and would hold two: each gets the issue, and
// loses it once that is no longer so. Answers the paths of those it changed.
//
// An approval made before that was known goes, and the issue says so. One given since
// is by somebody who could see it: `heldSeen` is on an item from the first time it is
// held, and goes with it from scan to scan.
const WITHDRAWN = ' — no longer approved'

function holdShared(db, scanId, { field, code, label }) {
  return transaction(db, () => {
    const rows = db.prepare(`
      SELECT id, rel_path, proposed_rel_path AS goes_to, json_extract(metadata, ?) AS is_of, approved,
             ${IGNORED} AS ignored, json_extract(extra, '$.heldSeen') AS seen, issue.item_id IS NOT NULL AS held
      FROM item LEFT JOIN issue ON issue.item_id = item.id AND issue.code = ?
      WHERE scan_id = ? AND proposed_rel_path IS NOT NULL AND metadata IS NOT NULL
    `).all(`$.${field}`, code, scanId)
    const folderOf = relPath => relPath.split(path.sep)[0]
    const key = folder => folder.normalize('NFC').toLowerCase()
    const inside = new Map()
    for (const row of rows) {
      if (row.is_of == null || row.ignored) continue
      const folder = key(folderOf(row.goes_to))
      if (!inside.has(folder)) inside.set(folder, new Set())
      inside.get(folder).add(row.is_of)
    }
    const release = db.prepare('DELETE FROM issue WHERE item_id = ? AND code = ?')
    const hold = db.prepare("INSERT INTO issue (item_id, code, severity, label, ordinal) VALUES (?, ?, 'warning', ?, 99)")
    const mark = db.prepare("UPDATE item SET approved = ?, extra = json_set(extra, '$.heldSeen', json('true')) WHERE id = ?")
    const changed = []
    for (const row of rows) {
      const folder = folderOf(row.goes_to)
      const shared = !row.ignored && row.goes_to !== row.rel_path && inside.get(key(folder))?.size > 1
      if (shared === !!row.held) continue
      changed.push(row.rel_path)
      if (!shared) { release.run(row.id, code); continue }
      const withdrawn = row.approved && !row.seen
      hold.run(row.id, code, label(folder) + (withdrawn ? WITHDRAWN : ''))
      mark.run(bool(row.approved && !withdrawn), row.id)
    }
    return changed
  })
}

// One parameter however many there are: SQLite has a limit on those.
function issuesFor(db, itemIds) {
  const byItem = new Map()
  if (itemIds.length === 0) return byItem
  const rows = db.prepare(`
    SELECT item_id, code, severity, label FROM issue
    WHERE item_id IN (SELECT value FROM json_each(?))
    ORDER BY item_id, ordinal
  `).all(json(itemIds))
  for (const r of rows) {
    if (!byItem.has(r.item_id)) byItem.set(r.item_id, [])
    byItem.get(r.item_id).push({ code: r.code, severity: r.severity, label: r.label })
  }
  return byItem
}

function listForScan(db, scanId) {
  const rows = db.prepare(`${SELECT} WHERE scan_id = ? ORDER BY rel_path`).all(scanId)
  const issues = issuesFor(db, rows.map(r => r.id))
  return rows.map(r => row(r, issues.get(r.id) ?? []))
}

function getByRelPath(db, scanId, relPath) {
  const r = db.prepare(`${SELECT} WHERE scan_id = ? AND rel_path = ?`).get(scanId, relPath)
  if (!r) return null
  return row(r, issuesFor(db, [r.id]).get(r.id) ?? [])
}

function getById(db, scanId, id) {
  const r = db.prepare(`${SELECT} WHERE scan_id = ? AND id = ?`).get(scanId, id)
  if (!r) return null
  return row(r, issuesFor(db, [r.id]).get(r.id) ?? [])
}

function listApproved(db, scanId) {
  return db.prepare('SELECT rel_path FROM item WHERE scan_id = ? AND approved = 1 ORDER BY rel_path')
    .all(scanId).map(r => r.rel_path)
}

// Approval is a set, not a stream of individual toggles: the renderer owns the
// selection and hands back the whole thing, exactly as it did when this was a
// JSON array.
function setApproved(db, scanId, relPaths) {
  return transaction(db, () => {
    db.prepare('UPDATE item SET approved = 0 WHERE scan_id = ? AND approved = 1').run(scanId)
    const approve = db.prepare(`UPDATE item SET approved = 1 WHERE scan_id = ? AND rel_path = ? AND NOT (${IGNORED})`)
    for (const relPath of relPaths ?? []) approve.run(scanId, relPath)
  })
}

// A hand edit from the drawer: an explicit instruction, so it is stored on the
// item and marked, never folded back into the shared metadata cache.
function applyEdit(db, scanId, relPath, patch) {
  return transaction(db, () => {
    db.prepare(`
      UPDATE item SET
        external_id = ?, metadata = ?, confidence = ?, proposed_rel_path = ?,
        diff = ?, structural = ?, cosmetic = ?, edited = 1, pending = 0,
        approved = CASE WHEN pending = 1 THEN approved = 1 AND json_extract(extra, '$.approvedFor') IS ? ELSE approved END,
        extra = json_remove(extra, '$.approvedFor')
      WHERE scan_id = ? AND rel_path = ?
    `).run(
      nullable(patch.externalId), json(patch.metadata), patch.confidence ?? 0,
      nullable(patch.proposedRelPath), json(patch.diff),
      bool(patch.structural), bool(patch.cosmetic), nullable(patch.proposedRelPath),
      scanId, relPath
    )
    db.prepare(`
      DELETE FROM issue WHERE code IN (SELECT value FROM json_each(?))
        AND item_id = (SELECT id FROM item WHERE scan_id = ? AND rel_path = ?)
    `).run(json(patch.settled ?? []), scanId, relPath)
    return getByRelPath(db, scanId, relPath)
  })
}

// After a folder actually moves on disk the item follows it: new path, no
// proposal, and whatever was wrong with its old location no longer applies.
// `issues` lets the caller say what replaces them — an undo puts the book back
// where it started, so its problems come back with it.
//
// `sidecars` is what a file item's companions are called now: they were
// renamed with it, and a second move finds them by the names stored here.
// Left out, as it is for a folder, the stored names stay as they are. `kind` is what it
// is there: a loose film that was scanned as its folder is a file again once put back.
function relocate(db, scanId, fromRel, toRel, { name, kind, issues = [], sidecars, renamed } = {}) {
  return transaction(db, () => {
    const found = db.prepare('SELECT id, extra FROM item WHERE scan_id = ? AND rel_path = ?').get(scanId, fromRel)
    if (!found) return null
    // Whatever was at that path has gone, or this could not be there now.
    db.prepare('DELETE FROM item WHERE scan_id = ? AND rel_path = ? AND id <> ?').run(scanId, toRel, found.id)
    // external_id is deliberately untouched: moving a folder changes where the
    // book is, not which book it is.
    db.prepare(`
      UPDATE item SET
        rel_path = ?, name = ?, depth = ?, kind = COALESCE(?, kind),
        proposed_rel_path = NULL, diff = NULL, structural = 0, cosmetic = 0, approved = 0
      WHERE id = ?
    `).run(toRel, name, toRel.split(/[/\\]/).length - 1, nullable(kind), found.id)
    if (sidecars) {
      db.prepare('UPDATE item SET extra = ? WHERE id = ?')
        .run(json({ ...parseJson(found.extra, {}), sidecars: sidecars.length > 0 ? sidecars : undefined }), found.id)
    }
    if (renamed) renameFilms(db, found, renamed)
    db.prepare('DELETE FROM issue WHERE item_id = ?').run(found.id)
    insertIssues(db, found.id, issues)
    suggestionsRepo.itemMoved(db, found.id)
    return found.id
  })
}

// The files in a film's folder, by the names they have now: `renamed` is [from, to] pairs.
function renameFilms(db, { id, extra }, renamed) {
  const { films, ...rest } = parseJson(extra, {})
  if (!films) return
  const now = new Map(renamed)
  const called = name => now.get(name) ?? name
  const versions = films.versions.map(v => ({ ...v, name: called(v.name), beside: v.beside.map(called).sort() }))
  db.prepare('UPDATE item SET extra = ? WHERE id = ?').run(json({ ...rest, films: { ...films, versions } }), id)
}

// What is in an item's folder is not what the scan found there: another cut was put in
// with it, or taken out, or its files have other names. `gone` is an item that was put in it.
function contentsChanged(db, scanId, relPath, { gone = null } = {}) {
  return transaction(db, () => {
    const found = db.prepare('SELECT id FROM item WHERE scan_id = ? AND rel_path = ?').get(scanId, relPath)
    if (!found) return false
    if (gone && gone !== relPath) db.prepare('DELETE FROM item WHERE scan_id = ? AND rel_path = ?').run(scanId, gone)
    db.prepare(`
      UPDATE item SET proposed_rel_path = NULL, diff = NULL, structural = 0, cosmetic = 0, approved = 0 WHERE id = ?
    `).run(found.id)
    db.prepare('DELETE FROM issue WHERE item_id = ?').run(found.id)
    insertIssues(db, found.id, [STALE])
    return true
  })
}

// What is put on an item an undo sent back: whatever was wrong with its
// location is wrong again, and only a re-scan re-derives the detail.
const STALE = { code: 'stale', label: 'Re-scan to re-check', severity: 'info' }

// A folder above some items was renamed by case alone, because one item under
// it was moved. The others were not approved, but they are under the new
// spelling now, and a partial scan compares these paths exactly.
//
// One that is now where it was proposed to go has nothing left to fix. One
// that was in place and no longer is — an undo — is marked for a re-scan,
// keeping whatever else was wrong with it.
function recaseFolder(db, scanId, fromRel, toRel) {
  const start = `${fromRel}${path.sep}`
  const under = 'scan_id = ? AND substr(rel_path, 1, length(?)) = ?'
  return transaction(db, () => {
    const rows = db.prepare(`SELECT id, rel_path, proposed_rel_path FROM item WHERE ${under}`)
      .all(scanId, start, start)
    const rename = db.prepare('UPDATE OR IGNORE item SET rel_path = ? WHERE id = ?')
    const settle = db.prepare('UPDATE item SET diff = NULL, structural = 0, cosmetic = 0, approved = 0 WHERE id = ?')
    const clearIssues = db.prepare('DELETE FROM issue WHERE item_id = ?')
    const unplace = db.prepare(`
      UPDATE item SET proposed_rel_path = NULL, diff = NULL, structural = 0, cosmetic = 0, approved = 0 WHERE id = ?
    `)
    for (const row of rows) {
      const relPath = toRel + row.rel_path.slice(fromRel.length)
      if (rename.run(relPath, row.id).changes === 0) continue
      if (row.proposed_rel_path === relPath) {
        settle.run(row.id)
        clearIssues.run(row.id)
      } else if (row.proposed_rel_path === row.rel_path) {
        unplace.run(row.id)
        insertIssues(db, row.id, [STALE])
      }
    }
    db.prepare(`UPDATE skipped SET rel_path = ? || substr(rel_path, length(?) + 1) WHERE ${under}`)
      .run(toRel, fromRel, scanId, start, start)
    return rows.length
  })
}

// Rows of a scan under the path the disk has for them, where that is only written
// otherwise. `pairs` is [before, now].
function respell(db, scanId, pairs) {
  if (pairs.length === 0) return
  transaction(db, () => {
    const rename = db.prepare('UPDATE OR IGNORE item SET rel_path = ?, name = ? WHERE scan_id = ? AND rel_path = ?')
    for (const [from, to] of pairs) rename.run(to, path.basename(to), scanId, from)
  })
}

const relPaths = (db, scanId) => db.prepare('SELECT rel_path FROM item WHERE scan_id = ?').all(scanId).map(r => r.rel_path)

// The rows whose path differs from this one by capitalisation alone.
function relPathsByCase(db, scanId, relPath) {
  const fold = p => p.normalize('NFC').toLowerCase()
  return db.prepare('SELECT rel_path FROM item WHERE scan_id = ?').all(scanId)
    .map(r => r.rel_path).filter(p => p !== relPath && fold(p) === fold(relPath))
}

function countForScan(db, scanId) {
  return db.prepare('SELECT count(*) AS n FROM item WHERE scan_id = ?').get(scanId).n
}

// --- Filtering, counting and paging -------------------------------------
//
// All three share one definition per filter, so a tab's count can never
// disagree with the list clicking it produces. The definitions belong to the
// media type and are handed in — this file knows the `item` table, not what
// `missing_asin` means. See src/main/filters.js.

// The narrower questions, for whoever has no tab to ask them with. Each is about
// work, so like every tab but "All" it passes over what the user has ignored;
// and only what was looked up and found has a confidence to compare.
const HAS_ISSUE = `EXISTS (SELECT 1 FROM issue WHERE issue.item_id = item.id AND issue.code = ?) AND NOT (${IGNORED})`
const MATCHED = `item.pending = 0 AND item.metadata IS NOT NULL AND NOT (${IGNORED})`

function conditions({
  filter = 'all', query = '', filters = [ALL], searchFields,
  issue = null, minConfidence = null, belowConfidence = null, fixableOnly = false, without = [], suggested = null,
} = {}) {
  const clauses = [`(${whereFor(filters, filter)})`]
  const params = []
  const q = String(query ?? '').trim()
  if (q) {
    clauses.push(`${searchText(searchFields)} LIKE ? ESCAPE '\\'`)
    params.push(likePattern(q))
  }
  if (issue != null) {
    clauses.push(`(${HAS_ISSUE})`)
    params.push(issue)
  }
  if (minConfidence != null) {
    clauses.push(`(${MATCHED} AND item.confidence >= ?)`)
    params.push(minConfidence)
  }
  if (belowConfidence != null) {
    clauses.push(`(${MATCHED} AND item.confidence < ?)`)
    params.push(belowConfidence)
  }
  if (fixableOnly) clauses.push(`(${FIXABLE})`)
  // A fragment, like a filter's.
  if (suggested != null) clauses.push(`(${suggested})`)
  // One parameter however many there are: SQLite has a limit on those.
  if (without.length > 0) {
    clauses.push('item.rel_path NOT IN (SELECT value FROM json_each(?))')
    params.push(json(without))
  }
  return { sql: clauses.join(' AND '), params }
}

// One row: the count for every filter tab. Deliberately ignores the search
// box, which is how the counts have always read — they say what the library
// holds, not what the current search happens to show.
function counts(db, scanId, filters = [ALL]) {
  const columns = filters.map(f => `SUM(CASE WHEN (${f.where}) THEN 1 ELSE 0 END) AS "${f.id}"`)
  const row = db.prepare(`SELECT ${columns.join(', ')} FROM item WHERE scan_id = ?`).get(scanId)
  const out = {}
  for (const f of filters) out[f.id] = row?.[f.id] ?? 0
  return out
}

// How many items have each issue, the commonest first.
function issueCounts(db, scanId) {
  return db.prepare(`
    SELECT issue.code, min(issue.severity) AS severity, count(*) AS count
    FROM issue JOIN item ON item.id = issue.item_id
    WHERE item.scan_id = ? AND NOT (${IGNORED})
    GROUP BY issue.code ORDER BY count DESC, issue.code
  `).all(scanId).map(({ code, severity, count }) => ({ code, severity, count }))
}

// How sure the matches are, in bands: each from its own floor up to the one
// above. The highest is what a "safe" fix needs.
function confidenceBands(db, scanId) {
  const floors = [SAFE_CONFIDENCE, 0.7, 0.5, 0]
  const columns = floors.map((from, i) =>
    `SUM(CASE WHEN item.confidence >= ${from}${i > 0 ? ` AND item.confidence < ${floors[i - 1]}` : ''} THEN 1 ELSE 0 END) AS b${i}`)
  const r = db.prepare(`SELECT ${columns.join(', ')} FROM item WHERE scan_id = ? AND ${MATCHED}`).get(scanId)
  return floors.map((from, i) => ({ from, below: i > 0 ? floors[i - 1] : null, count: r[`b${i}`] ?? 0 }))
}

// The visible slice, plus how many there are in total so the list can say
// "showing 60 of 812" and the keyboard can jump to the end. `after` starts the
// slice past that path, whether or not what is there still matches; the total is
// of everything all the same.
function page(db, scanId, { limit = 60, offset = 0, after = null, ...wanted } = {}) {
  const { sql, params } = conditions(wanted)
  const total = db.prepare(`SELECT count(*) AS n FROM item WHERE scan_id = ? AND ${sql}`)
    .get(scanId, ...params).n

  const rows = db.prepare(`
    ${SELECT} WHERE scan_id = ? AND ${sql}${after == null ? '' : ' AND rel_path > ?'} ORDER BY rel_path LIMIT ? OFFSET ?
  `).all(scanId, ...params, ...(after == null ? [] : [after]), limit, offset)

  const issues = issuesFor(db, rows.map(r => r.id))
  return { items: rows.map(r => row(r, issues.get(r.id) ?? [])), total, offset }
}

// An item is offerable when it would actually move somewhere, the user has not
// ignored it, and it is not a duplicate copy that has been stood down. `exclude` carries those copies; there
// is no column for them because which they are depends on the whole group.
const FIXABLE = `COALESCE(json_extract(item.diff, '$.changed'), 0) = 1 AND item.proposed_rel_path IS NOT NULL AND NOT (${IGNORED})`

// Some items are approvable one at a time but must never be swept up by a bulk
// action: a television special, or a file holding two episodes that cannot be
// renamed to one episode's name without losing the other. Which those are is
// the media type's answer, given as issue codes, and as a fragment like its filters'
// for what no issue says.
function bulkable(neverBulk, notBulk) {
  const held = [...(neverBulk?.length ? [anyIssue(neverBulk)] : []), ...(notBulk ? [`(${notBulk})`] : [])]
  // Unknown is not held: a condition over fields a row does not have is null.
  return held.length > 0 ? `NOT COALESCE(${held.join(' OR ')}, 0)` : '1'
}

// A fix is "safe" when the book was identified by an exact Audible ID
// round-trip or a near-certain title match, and the move is structural — a
// title rename is a matter of taste even when the identification is certain.
const SAFE_CONFIDENCE = 0.9
// `floor` is the owner's, who may ask for surer than that and not for less.
const sureFrom = floor => `item.structural = 1 AND item.confidence >= ${Math.max(SAFE_CONFIDENCE, Number(floor) || 0)}`

// Less whatever else the media type says is not, as a fragment like its filters'.
const sure = (notSafe, floor) => (notSafe ? `${sureFrom(floor)} AND NOT (${notSafe})` : sureFrom(floor))

function excludeClause(exclude) {
  if (!exclude?.length) return { sql: '', params: [] }
  return {
    sql: ' AND item.rel_path NOT IN (SELECT value FROM json_each(?))',
    params: [json(exclude)],
  }
}

// A number for where an item would go, which is another for any other place.
const placeOf = to => (to == null ? 0 : crypto.hash('sha1', to, 'buffer').readUIntLE(0, 6))

// Items to be approved or cleared, each by its id and by where it would go: what was
// counted for one place is not what is taken for another. In the order of their ids.
function takenOf(rows) {
  const taken = new Float64Array(rows.length * 2)
  rows.sort((a, b) => a.id - b.id).forEach(({ id, to }, i) => { taken[2 * i] = id; taken[2 * i + 1] = placeOf(to) })
  return taken
}

// Something that stands for exactly these items of a scan. When the scan was begun goes in
// as well: one that is discarded leaves its id and those of its items to the next.
function setOf(db, scanId, taken) {
  const { started_at: startedAt } = db.prepare('SELECT started_at FROM scan WHERE id = ?').get(scanId)
  return crypto.createHash('sha256').update(`${scanId}\0${startedAt}\0`).update(taken).digest('hex').slice(0, 32)
}

// The ids of those that would still go where they would have. Clearing is not of a place.
function stillSo(db, scanId, taken) {
  const places = new Map()
  for (let i = 0; i < taken.length; i += 2) places.set(taken[i], taken[i + 1])
  return db.prepare('SELECT id, ' + GOES_TO + ' AS "to" FROM item WHERE scan_id = ?').all(scanId)
    .filter(({ id, to }) => places.has(id) && (places.get(id) === 0 || places.get(id) === placeOf(to))).map(({ id }) => id)
}

// What the bulk buttons need to label themselves, and what each of them would take. The
// items are had by the one look at each that counting them takes.
function actions(db, scanId, { filter = 'all', query = '', filters, searchFields, exclude = [], neverBulk, notSafe, notBulk, safeFrom } = {}) {
  const { sql, params } = conditions({ filter, query, filters, searchFields })
  const ex = excludeClause(exclude)
  // Counted the way the buttons would actually select, so "Select safe fixes
  // (5)" never turns out to mean three. Each thing is asked once of an item, since there
  // can be twenty thousand, and they are counted again for as long as an agent goes on.
  const rows = db.prepare(`
    SELECT item.id, item.approved, ${GOES_TO} AS "to", (${sure(notSafe, safeFrom)}) AS safe, ${DOUBTED} AS doubted
    FROM item WHERE scan_id = ? AND ${sql}${ex.sql} AND ${FIXABLE} AND ${bulkable(neverBulk, notBulk)}
  `).all(scanId, ...params, ...ex.params)
  const free = rows.filter(row => !row.doubted)
  // What a button would take as well, had an agent not said that its match is wrong.
  const doubted = rows.filter(row => row.doubted && !row.approved)
  const unselected = free.filter(row => !row.approved)
  // Clearing takes in everything selected here, whatever put it there.
  const selected = db.prepare(`SELECT id FROM item WHERE scan_id = ? AND approved = 1 AND ${sql}`).all(scanId, ...params)
  const taken = { safe: takenOf(unselected.filter(row => row.safe)), fixable: takenOf(unselected), clear: takenOf(selected) }
  return {
    counts: {
      fixable: free.length,
      safe: free.filter(row => row.safe).length,
      unselectedSafe: taken.safe.length / 2,
      unselected: unselected.length,
      doubtedSafe: doubted.filter(row => row.safe).length,
      doubted: doubted.length,
      selected: selected.length,
    },
    sets: Object.fromEntries(Object.entries(taken).map(([mode, of]) => [mode, setOf(db, scanId, of)])),
    taken,
  }
}
const actionCounts = (...asked) => actions(...asked).counts

// How many items "Approve all" leaves out because an agent says they are matched wrongly:
// `doubted` above, of the whole scan. From the suggestions, of which there may be none.
// `exclude` answers the copies that are stood down, and is only asked if there are any.
function doubtedCount(db, scanId, { neverBulk, notBulk, exclude }) {
  const rows = db.prepare(`
    SELECT item.rel_path FROM suggestion CROSS JOIN item ON item.id = suggestion.item_id
    WHERE item.scan_id = ? AND suggestion.status = 'open' AND suggestion.kind = 'rematch'
      AND ${DOUBTED} AND item.approved = 0 AND ${FIXABLE} AND ${bulkable(neverBulk, notBulk)}
  `).all(scanId)
  if (rows.length === 0) return 0
  const down = new Set(exclude())
  return rows.filter(r => !down.has(r.rel_path)).length
}

// Bulk selection, done in SQL rather than by shipping the whole filtered list
// to the renderer and back. `mode` mirrors the three buttons: approve
// everything offerable, approve only the near-certain structural fixes, or
// clear the selection for what is on screen. `among` leaves out all but the items with
// those ids. Answers what it changed, as `takenOf`.
function takeMatching(db, scanId, { filter = 'all', query = '', filters, searchFields, exclude = [], mode = 'fixable', neverBulk, notSafe, notBulk, safeFrom, among = null } = {}) {
  const { sql: matching, params: matched } = conditions({ filter, query, filters, searchFields })
  const sql = among ? `${matching} AND item.id IN (SELECT value FROM json_each(?))` : matching
  const params = among ? [...matched, json(among)] : matched
  const ex = excludeClause(exclude)

  if (mode === 'clear') {
    return takenOf(db.prepare(`
      UPDATE item SET approved = 0
      WHERE scan_id = ? AND approved = 1 AND rel_path IN (
        SELECT rel_path FROM item WHERE scan_id = ? AND ${sql}
      ) RETURNING id
    `).all(scanId, scanId, ...params))
  }

  const predicate = mode === 'safe' ? `${FIXABLE} AND ${sure(notSafe, safeFrom)}` : FIXABLE
  return takenOf(db.prepare(`
    UPDATE item SET approved = 1
    WHERE scan_id = ? AND approved = 0 AND rel_path IN (
      SELECT rel_path FROM item
      WHERE scan_id = ? AND ${sql}${ex.sql} AND ${predicate} AND ${bulkable(neverBulk, notBulk)} AND NOT ${DOUBTED}
    ) RETURNING id, ${GOES_TO} AS "to"
  `).all(scanId, scanId, ...params, ...ex.params))
}
// The ids of the items a filter and a search show.
function idsMatching(db, scanId, wanted) {
  const { sql, params } = conditions(wanted)
  return db.prepare(`SELECT id FROM item WHERE scan_id = ? AND ${sql}`).all(scanId, ...params).map(r => r.id)
}
const approveMatching = (...asked) => takeMatching(...asked).length / 2

function setApprovedOne(db, scanId, relPath, approved) {
  db.prepare(`UPDATE item SET approved = ? WHERE scan_id = ? AND rel_path = ? AND (? = 0 OR NOT (${IGNORED}))`)
    .run(bool(approved), scanId, relPath, bool(approved))
  if (!approved) return
  db.prepare(`UPDATE issue SET label = replace(label, ?, '') WHERE label LIKE '%' || ?
    AND item_id = (SELECT id FROM item WHERE scan_id = ? AND rel_path = ? AND approved = 1)`).run(WITHDRAWN, WITHDRAWN, scanId, relPath)
}

function approvedCount(db, scanId) {
  return db.prepare('SELECT count(*) AS n FROM item WHERE scan_id = ? AND approved = 1').get(scanId).n
}

function listApprovedItems(db, scanId) {
  const rows = db.prepare(`${SELECT} WHERE scan_id = ? AND approved = 1 AND NOT (${IGNORED}) ORDER BY rel_path`).all(scanId)
  const issues = issuesFor(db, rows.map(r => r.id))
  return rows.map(r => row(r, issues.get(r.id) ?? []))
}

// Duplicate grouping is scan-wide by nature — the second copy of a book is
// rarely on the same page as the first — so it reads the whole scan, but only
// the handful of columns the grouping needs, and only in the main process.
function listForGrouping(db, scanId, { withExtra = false } = {}) {
  return db.prepare(`
    SELECT id, rel_path, name, external_id, metadata, extra, edited, diff, proposed_rel_path, pending,
           json_extract(extra, '$.keptFor') AS kept_for, ${IGNORED} AS ignored
    FROM item WHERE scan_id = ? AND pending = 0 ORDER BY rel_path
  `).all(scanId).map(r => ({
    id: r.id,
    relPath: r.rel_path,
    name: r.name,
    externalId: r.external_id,
    metadata: parseJson(r.metadata),
    extra: withExtra ? parseJson(r.extra, {}) : null,
    edited: !!r.edited,
    diff: parseJson(r.diff),
    pending: !!r.pending,
    proposedRelPath: r.proposed_rel_path,
    keptFor: r.kept_for,
    ignored: !!r.ignored,
  }))
}

// Which copy of a duplicate the user chose to keep: the group's key, on the row
// that is kept. One row per key, so a copy that has dropped out of the group for
// now cannot come back still claiming it. The row it is on moves with the item, and goes when it does. A
// copy whose identity changes is in another group, and the choice lapses.
function keepCopy(db, scanId, { key, relPath, others }) {
  return transaction(db, () => {
    db.prepare("UPDATE item SET extra = json_remove(extra, '$.keptFor') WHERE scan_id = ? AND json_extract(extra, '$.keptFor') = ?")
      .run(scanId, key)
    // A mark of the others' for this group under an older key goes as well.
    const standDown = db.prepare("UPDATE item SET approved = 0, extra = json_remove(extra, '$.keptFor') WHERE scan_id = ? AND rel_path = ?")
    for (const other of others) standDown.run(scanId, other)
    db.prepare("UPDATE item SET extra = json_set(extra, '$.keptFor', ?) WHERE scan_id = ? AND rel_path = ?")
      .run(key, scanId, relPath)
  })
}

function carryKept(db, fromScanId, toScanId) {
  const carry = db.prepare("UPDATE item SET extra = json_set(extra, '$.keptFor', ?) WHERE scan_id = ? AND rel_path = ?")
  const kept = db.prepare(`
    SELECT rel_path, json_extract(extra, '$.keptFor') AS key FROM item
    WHERE scan_id = ? AND json_extract(extra, '$.keptFor') IS NOT NULL
  `).all(fromScanId)
  for (const { rel_path: relPath, key } of kept) carry.run(key, toScanId, relPath)
  // Nor is what somebody has seen of it forgotten: see `holdShared`.
  db.prepare(`
    UPDATE item SET extra = json_set(extra, '$.heldSeen', json('true')) WHERE scan_id = ? AND rel_path IN (
      SELECT rel_path FROM item WHERE scan_id = ? AND json_extract(extra, '$.heldSeen') IS NOT NULL)
  `).run(toScanId, fromScanId)
}

// Items the user has set aside. Like the choice above, the mark is on the row,
// belongs to whatever is at that path, and moves with it. Ignoring one takes its
// approval away: nothing approved before may still be moved after.
function setIgnored(db, scanId, relPath, ignored) {
  const change = ignored ? "json_set(extra, '$.ignored', json('true')), approved = 0" : "json_remove(extra, '$.ignored')"
  return db.prepare(`UPDATE item SET extra = ${change} WHERE scan_id = ? AND rel_path = ?`).run(scanId, relPath).changes > 0
}

function ignoredPaths(db, scanId) {
  return db.prepare(`SELECT rel_path FROM item WHERE scan_id = ? AND ${IGNORED} ORDER BY rel_path`)
    .all(scanId).map(r => r.rel_path)
}

// Exactly these are ignored in this scan. A partial scan's copied rows bring the
// mark they had when the walk began, which may since have been taken back.
function setIgnoredPaths(db, scanId, relPaths) {
  return transaction(db, () => {
    db.prepare(`UPDATE item SET extra = json_remove(extra, '$.ignored') WHERE scan_id = ? AND ${IGNORED}`).run(scanId)
    for (const relPath of relPaths) setIgnored(db, scanId, relPath, true)
  })
}

// A few identified items spread across a scan, for previewing a layout
// against real data rather than an invented example.
//
// Spread, not the first few alphabetically: four consecutive folders are
// usually four books by one author, which shows a pattern's series handling
// not at all. One indexed row per sample, so this stays cheap on a library
// with eighteen thousand items in it.
function spread(db, scanId, limit = 4) {
  const total = db.prepare(
    'SELECT COUNT(*) AS n FROM item WHERE scan_id = ? AND metadata IS NOT NULL'
  ).get(scanId)?.n ?? 0
  if (total === 0) return []

  const take = Math.min(limit, total)
  const one = db.prepare(
    `${SELECT} WHERE scan_id = ? AND metadata IS NOT NULL ORDER BY rel_path LIMIT 1 OFFSET ?`
  )
  const out = []
  for (let i = 0; i < take; i++) {
    const r = one.get(scanId, Math.floor((i * total) / take))
    if (r) out.push(row(r, []))
  }
  return out
}

// A rescan re-discovers the same folders, and losing the selection every time
// made reviewing a large library in more than one sitting impossible. Carried
// approvals are matched on rel_path — but what was approved is a proposal, not
// a path, and the new scan's proposals do not exist yet when this runs. So the
// caller keeps `approvedProposals` from the old scan, and as each new proposal
// is written it revokes the approval of any that differs from the one the
// user saw (`approved: false` on the record handed to enrichMany). Losing an
// approval costs a click; keeping one for a proposal nobody looked at moves a
// folder somewhere nobody chose.
function approvedProposals(db, scanId) {
  const rows = db.prepare(`
    SELECT rel_path, CASE WHEN pending = 1 THEN json_extract(extra, '$.approvedFor') ELSE ${GOES_TO} END AS approved_for
    FROM item WHERE scan_id = ? AND approved = 1
  `).all(scanId)
  return new Map(rows.map(r => [r.rel_path, r.approved_for ?? null]))
}

// The approved ones that are still to be looked up.
const waitingApproved = (db, scanId) =>
  db.prepare(`SELECT rel_path FROM item WHERE scan_id = ? AND approved = 1 AND pending = 1 AND NOT (${IGNORED})`)
    .all(scanId).map(r => r.rel_path)

function carryApprovals(db, fromScanId, toScanId) {
  const carry = db.prepare(`
    UPDATE item SET approved = 1, extra = CASE WHEN pending = 1 THEN json_set(extra, '$.approvedFor', ?) ELSE extra END
    WHERE scan_id = ? AND rel_path = ?
  `)
  let carried = 0
  for (const [relPath, proposal] of approvedProposals(db, fromScanId)) carried += carry.run(proposal, toScanId, relPath).changes
  return carried
}

module.exports = {
  insertMany, enrichMany, holdShared, lookupsLeft, listForScan, getByRelPath, getById, listApproved,
  setApproved, applyEdit, relocate, contentsChanged, recaseFolder, respell, relPaths, relPathsByCase, STALE, countForScan,
  counts, issueCounts, confidenceBands, page, actions, actionCounts, setOf, stillSo, doubtedCount, takeMatching, idsMatching, approveMatching, setApprovedOne,
  approvedCount, waitingApproved, listApprovedItems, listForGrouping, spread, keepCopy, carryKept, setIgnored, ignoredPaths, setIgnoredPaths, carryApprovals, approvedProposals,
  SAFE_CONFIDENCE,
}
