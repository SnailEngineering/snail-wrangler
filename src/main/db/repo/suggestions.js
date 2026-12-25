const { json, nullable, parseJson } = require('../index')
const { suggestionState, onRecord, SUGGESTION_STATES, STILL_ABOUT } = require('../../filters')

// What agents have suggested about items. Nothing in here changes an item.
//
// `standing` is what no column says of the open ones: see `suggestionState`.

const select = standing => `
  SELECT suggestion.*, item.rel_path, ${suggestionState(standing)} AS state
  FROM suggestion JOIN item ON item.id = suggestion.item_id
`

const row = r => (r ? {
  id: r.id,
  itemId: r.item_id,
  relPath: r.rel_path,
  kind: r.kind,
  payload: parseJson(r.payload, {}),
  result: r.result,
  reason: r.reason,
  agent: r.agent,
  status: r.status,
  state: r.state,
  createdAt: r.created_at,
} : null)

const get = (db, scanId, id, standing) =>
  row(db.prepare(`${select(standing)} WHERE suggestion.id = ? AND item.scan_id = ?`).get(id, scanId))

// The open ones of each of these items, and if asked for, the ones that were dismissed and
// still are, the newest of those first.
function openFor(db, itemIds, standing, { withDismissed = false } = {}) {
  const byItem = new Map()
  if (itemIds.length === 0) return byItem
  const rows = db.prepare(`
    ${select(standing)} WHERE ${withDismissed ? onRecord(standing) : "suggestion.status = 'open'"} AND suggestion.item_id IN (SELECT value FROM json_each(?))
    ORDER BY suggestion.status = 'dismissed', CASE WHEN suggestion.status = 'dismissed' THEN -suggestion.id ELSE suggestion.id END
  `).all(json(itemIds))
  for (const r of rows) byItem.set(r.item_id, [...(byItem.get(r.item_id) ?? []), row(r)])
  return byItem
}

// Every open one of a scan, by where its item is, and how it stands.
const standings = (db, scanId, standing) =>
  db.prepare(`${select(standing)} WHERE suggestion.status = 'open' AND item.scan_id = ? ORDER BY suggestion.id`).all(scanId).map(row)

// How many of a scan's stand in each way.
function tallies(db, scanId, standing) {
  const rows = db.prepare(`
    SELECT ${suggestionState(standing)} AS state, count(*) AS n
    FROM suggestion CROSS JOIN item ON item.id = suggestion.item_id
    WHERE item.scan_id = ? AND ${onRecord(standing)} GROUP BY state
  `).all(scanId)
  return { ...Object.fromEntries(SUGGESTION_STATES.map(state => [state, 0])), ...Object.fromEntries(rows.map(r => [r.state, r.n])) }
}

// The open ones that depend on which copies of an item there are, and if asked for, the
// dismissed ones that do. From the suggestions to the items, of which there are far more.
const aboutCopies = (db, scanId, { withDismissed = false } = {}) => db.prepare(`
  SELECT suggestion.id, suggestion.kind, suggestion.payload, item.rel_path
  FROM suggestion CROSS JOIN item ON item.id = suggestion.item_id
  WHERE item.scan_id = ? AND ((suggestion.status = 'open' AND suggestion.kind IN ('approve', 'keep_copy'))
    ${withDismissed ? "OR (suggestion.status = 'dismissed' AND suggestion.kind = 'keep_copy')" : ''})
`).all(scanId).map(r => ({ id: r.id, kind: r.kind, ...parseJson(r.payload, {}), relPath: r.rel_path }))

// How many there are in a scan: `rows` of any kind, and `open`, whatever has become of them.
const countAll = (db, scanId) => ({ ...db.prepare(`
  SELECT count(*) AS rows, count(CASE WHEN suggestion.status = 'open' THEN 1 END) AS open
  FROM suggestion CROSS JOIN item ON item.id = suggestion.item_id WHERE item.scan_id = ?
`).get(scanId) })

// How many the owner has still to decide about, now or once they are looked up.
const countUndecided = (db, scanId, standing) => db.prepare(`
  SELECT count(*) AS n FROM suggestion CROSS JOIN item ON item.id = suggestion.item_id
  WHERE suggestion.status = 'open' AND item.scan_id = ? AND ${suggestionState(standing)} IN ('open', 'waiting')
`).get(scanId).n

// What the owner has said no to, of the item as it is now.
const dismissedOf = (db, itemId, kind) => db.prepare(`
  SELECT suggestion.id, suggestion.payload FROM suggestion JOIN item ON item.id = suggestion.item_id
  WHERE suggestion.item_id = ? AND suggestion.kind = ? AND suggestion.status = 'dismissed' AND ${STILL_ABOUT}
`).all(itemId, kind).map(r => ({ id: r.id, payload: parseJson(r.payload, {}) }))

// In place of any there was of its kind, but for those that were dismissed. One that
// is the same to the letter stays, and is answered with.
function put(db, itemId, { kind, payload, result, reason, agent }) {
  const same = db.prepare(`
    SELECT suggestion.id FROM suggestion JOIN item ON item.id = suggestion.item_id
    WHERE suggestion.item_id = ? AND suggestion.kind = ? AND suggestion.payload = ? AND suggestion.result IS ?
      AND suggestion.reason = ? AND suggestion.agent IS ? AND suggestion.status = 'open' AND ${STILL_ABOUT}
  `).get(itemId, kind, json(payload), nullable(result), reason, nullable(agent))
  if (same) return same.id
  db.prepare("DELETE FROM suggestion WHERE item_id = ? AND kind = ? AND status <> 'dismissed'").run(itemId, kind)
  return Number(db.prepare(`
    INSERT INTO suggestion (item_id, kind, payload, basis, basis_id, result, reason, agent, status, created_at)
    SELECT id, ?, ?, proposed_rel_path, external_id, ?, ?, ?, 'open', ? FROM item WHERE id = ?
  `).run(kind, json(payload), nullable(result), reason, nullable(agent), new Date().toISOString(), itemId).lastInsertRowid)
}

const settle = (db, id, status) => db.prepare('UPDATE suggestion SET status = ? WHERE id = ?').run(status, id)

// All but the newest that were dismissed of an item, of one kind. By their ids: one that is
// carried to another scan gets a new one, in the same order.
const forgetDismissed = (db, itemId, kind, most) => db.prepare(`
  DELETE FROM suggestion WHERE id IN (
    SELECT id FROM suggestion WHERE item_id = ? AND kind = ? AND status = 'dismissed' ORDER BY id DESC LIMIT -1 OFFSET ?)
`).run(itemId, kind, most)

// Takes away as many that are over and done with: what was accepted, then what was
// dismissed and is about something the item no longer is, then the oldest dismissed.
const makeRoom = (db, scanId, most, standing) => db.prepare(`
  DELETE FROM suggestion WHERE id IN (
    SELECT suggestion.id FROM suggestion CROSS JOIN item ON item.id = suggestion.item_id
    WHERE item.scan_id = ? AND suggestion.status <> 'open'
    ORDER BY CASE WHEN suggestion.status = 'accepted' THEN 0 WHEN item.pending = 0 AND NOT ${onRecord(standing)} THEN 1 ELSE 2 END, suggestion.id
    LIMIT ?)
`).run(scanId, most)

const withdraw = (db, itemId, kind) =>
  db.prepare("DELETE FROM suggestion WHERE item_id = ? AND kind = ? AND status = 'open'").run(itemId, kind).changes > 0

// The item has been moved, or put back, which settles what was suggested of it. What
// was dismissed is remembered.
const itemMoved = (db, itemId) =>
  db.prepare("DELETE FROM suggestion WHERE item_id = ? AND status <> 'dismissed'").run(itemId)

// To whatever is at the same path in another scan, whatever became of each. Whether it
// still fits is known once that has been looked up.
const carry = (db, fromScanId, toScanId) => db.prepare(`
  INSERT INTO suggestion (item_id, kind, payload, basis, basis_id, result, reason, agent, status, created_at)
  SELECT there.id, suggestion.kind, payload, basis, basis_id, result, reason, agent, status, created_at
  FROM suggestion CROSS JOIN item AS here ON here.id = suggestion.item_id
    CROSS JOIN item AS there ON there.scan_id = ? AND there.rel_path = here.rel_path
  WHERE here.scan_id = ? ORDER BY suggestion.id
`).run(toScanId, fromScanId)

module.exports = { get, openFor, standings, tallies, aboutCopies, countAll, countUndecided, dismissedOf, put, settle, forgetDismissed, makeRoom, withdraw, itemMoved, carry }
