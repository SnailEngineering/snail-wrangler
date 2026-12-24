const assert = require('node:assert/strict')
const { startOf, editFrom, pickedFrom, validate } = require('../../src/shared/fields.mjs')
const { native } = require('./scanned')

// The edit drawer without its window: opened on an item of a library that was
// scanned by `scanned`, typed in, and applied. It is the same functions in the same
// order as EditDrawer.jsx, and the real operations behind them.
function openDrawer(h, rel) {
  const item = h.item(rel)
  assert.ok(item, `no ${rel}`)
  const type = h.operations.getMediaType(h.library.id)
  const start = startOf(item, type.editFields)
  let values = { ...start }
  let picked = null
  const ask = () => ({ scanId: h.scanId, itemPath: item.path, overrides: editFrom(start, values, picked) })

  const drawer = {
    get values() { return values },
    get edit() { return ask().overrides },
    get errors() { return validate(values, type.editFields, start) },
    type(more) { values = { ...values, ...more }; return drawer },
    pick(record) {
      picked = pickedFrom(record, item, type)
      values = { ...values, ...picked.fields }
      return drawer
    },
    preview: () => h.operations.previewProposal(ask()).proposedRelativePath,
    // Answers the item as it is stored, having held it to what was on show.
    apply() {
      assert.deepEqual(drawer.errors, {})
      const shown = drawer.preview()
      const applied = h.operations.rebuildProposal(ask())
      assert.equal(applied.proposedRelativePath, shown)
      assert.deepEqual(h.item(rel).metadata, applied.metadata)
      return applied
    },
  }
  return drawer
}

// Scanned again, everything edited is as it was left, wherever it is now.
async function rescanned(h, { moved = false } = {}) {
  const edits = () => h.items().filter(item => item.edited)
    .map(item => [moved ? item.folderName : item.relativePath, item.metadata, item.proposedRelativePath])
  const before = edits()
  assert.ok(before.length > 0)
  h.scanId = await h.scan()
  assert.deepEqual(edits(), before)
}

module.exports = { openDrawer, rescanned, native }
