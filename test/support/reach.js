const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

// Every file `entry` can load, by the `require` and `import` calls written in it,
// relative to `src/`.
function reach(entry) {
  const seen = new Set()
  const visit = file => {
    if (seen.has(file)) return
    seen.add(file)
    if (!/\.m?js$/.test(file)) return
    const source = fs.readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, '')
    assert.doesNotMatch(source, /\b(?:require|import)\s*\(\s*(?!['"])/, `${file} loads something by a name worked out as it runs`)
    for (const [, name] of source.matchAll(/(?:\brequire\s*\(|\bimport\s*\(|\bfrom|\bimport)\s*['"]([^'"]+)['"]/g)) {
      if (name.startsWith('.')) visit(require.resolve(path.resolve(path.dirname(file), name)))
    }
  }
  visit(entry)
  return [...seen].map(file => path.relative(path.join(__dirname, '../../src'), file).split(path.sep).join('/'))
}

module.exports = { reach }
