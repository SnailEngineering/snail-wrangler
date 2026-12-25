// How large a picture is, read from its first bytes: { width, height }, or null where it
// is not one of these or is cut short. Nothing is decoded.

function jpeg(b) {
  let at = 2
  while (at + 9 < b.length) {
    if (b[at] !== 0xff) return null
    const marker = b[at + 1]
    if (marker === 0xff) { at++; continue } // padding
    // The start of a frame: C0 to CF, but for three that are something else.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) }
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue }
    if (marker === 0xd9 || marker === 0xda) return null
    const length = b.readUInt16BE(at + 2)
    if (length < 2) return null
    at += 2 + length
  }
  return null
}

function webp(b) {
  const kind = b.toString('latin1', 12, 16)
  if (kind === 'VP8X') return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) }
  if (kind === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff }
  if (kind === 'VP8L') {
    const bits = b.readUInt32LE(21)
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) }
  }
  return null
}

function imageSize(bytes) {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let found = null
  try {
    if (b[0] === 0xff && b[1] === 0xd8) found = jpeg(b)
    else if (b.toString('latin1', 1, 4) === 'PNG') found = { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
    else if (b.toString('latin1', 0, 4) === 'GIF8') found = { width: b.readUInt16LE(6), height: b.readUInt16LE(8) }
    else if (b.toString('latin1', 0, 2) === 'BM') found = { width: b.readInt32LE(18), height: Math.abs(b.readInt32LE(22)) }
    else if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') found = webp(b)
  } catch { /* cut short */ }
  return found && found.width > 0 && found.height > 0 ? found : null
}

module.exports = { imageSize }
