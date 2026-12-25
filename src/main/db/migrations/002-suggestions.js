// Migration 002 — what an agent suggests, for the owner to accept or dismiss.
//
// On the item's row, so that it follows the item and goes when the item does. An id is
// never given out twice (AUTOINCREMENT): it is what the owner accepts by, and one that
// was replaced a moment ago must not be answered with what replaced it.
module.exports = `
CREATE TABLE suggestion (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    INTEGER NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,         -- approve | rematch | keep_copy
  payload    TEXT NOT NULL,         -- JSON: { fields } of a rematch; of a duplicate group its { key, copies }
  basis      TEXT,                  -- the item's proposed path when it was made
  basis_id   TEXT,                  -- and its external id
  result     TEXT,                  -- where a rematch would have it go
  reason     TEXT NOT NULL,
  agent      TEXT,                  -- what the agent called itself
  status     TEXT NOT NULL,         -- open | accepted | dismissed
  created_at TEXT NOT NULL
);
CREATE INDEX suggestion_item ON suggestion(item_id);
CREATE UNIQUE INDEX suggestion_open ON suggestion(item_id, kind) WHERE status = 'open';
`
