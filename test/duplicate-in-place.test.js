const test = require('node:test')
const assert = require('node:assert/strict')
const { shelf } = require('./support/shelf')

test('duplicates: a copy just moved into place is the one kept, not the one left behind', async () => {
  const h = await shelf(['Shelf/One [B000000001]', 'Books/One [B000000001]'])
  const [group] = await h.invoke('items:duplicates', h.scanId)
  const [first] = group.items
  await h.invoke('items:approve', h.scanId, first.path, true)
  const { results } = await h.invoke('proposals:execute', { scanId: h.scanId, approved: await h.invoke('items:approved', h.scanId) })
  const [after] = await h.invoke('items:duplicates', h.scanId)
  assert.deepEqual([after.suggested, after.occupied], [results[0].to, false])
})

test('duplicates: choosing a copy whose place is taken is reported, and bulk counts leave the group out', async () => {
  const { stoodDown } = await import('../src/shared/duplicates.mjs')
  const h = await shelf(['Ann Author/One [B000000001]', 'Books/One [B000000001]'])
  const [group] = await h.invoke('items:duplicates', h.scanId)
  await h.invoke('items:keep-copy', h.scanId, group.key, group.items[1].path)
  const [chosen] = await h.invoke('items:duplicates', h.scanId)
  assert.equal(chosen.occupied, true)
  const exclude = [...stoodDown([chosen])]
  const counts = await h.invoke('items:action-counts', h.scanId, { filter: 'all', exclude })
  assert.deepEqual([counts.fixable, counts.unselected], [0, 0])
})
