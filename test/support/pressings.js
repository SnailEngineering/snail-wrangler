const http = require('../../src/main/http')

// One request a second is for MusicBrainz, and this one is made up. Loaded before the
// client is, which makes its own limiter as it loads.
http.rateLimiter = () => async () => {}

const { withProvider } = require('./providers')
const { scanned, id3, native } = require('./scanned')

const ARTIST = 'The Examples'
const idOf = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const songs = (n, from = 1) => Array.from({ length: n }, (_, i) => `Song ${from + i}`)

// One pressing as MusicBrainz has it. `discs` is how many tracks each has, or what
// they are called.
function pressing(n, { title = 'First Record', date = '1973-03-01', edition = '', country = 'GB', status = 'Official', discs = [10], artist = ARTIST } = {}) {
  let made = 0
  return {
    id: idOf(n), title, date, disambiguation: edition, country, status,
    'artist-credit': [{ name: artist, artist: { id: 'a', name: artist } }],
    'release-group': { id: idOf(900000), title },
    media: discs.map((disc, i) => {
      const titles = Array.isArray(disc) ? disc : songs(disc, made + 1)
      made += titles.length
      return { position: i + 1, format: 'CD', 'track-count': titles.length, tracks: titles.map((name, t) => ({ position: t + 1, number: `${t + 1}`, title: name, recording: { id: `r${n}-${i}-${t}` } })) }
    }),
  }
}

// What a search says of it: no tracks, no places for the discs, and not when the
// first of its group came out.
const asFound = ({ media, 'release-group': group, ...release }) => ({ ...release, 'release-group': { id: group.id, title: group.title }, score: 100, media: media.map(m => ({ format: m.format, 'track-count': m['track-count'] })) })

// Answers for the length of `fn`, from `releases`, which may be changed meanwhile.
// Every search lists them in another order. `asked.cannot` says which requests fail,
// by what is searched for or the id, while all others are answered.
async function musicbrainz(releases, fn) {
  const asked = { searches: 0, lookups: 0, probes: 0, down: false, cannot: () => false, urls: [] }
  let turn = 0
  await withProvider((req, res) => {
    const url = new URL(req.url, 'http://x')
    asked.urls.push(url)
    if (asked.down) { res.statusCode = 500; res.end('{}'); return }
    const query = url.searchParams.get('query')
    const called = query ? /release:"([^"]*)"/.exec(query)[1] : url.pathname.split('/').pop()
    if (url.searchParams.get('limit') === '1') { asked.probes++; res.end('{"releases":[]}'); return }
    if (asked.cannot(called)) { res.statusCode = 500; res.end('{}'); return }
    if (query) {
      asked.searches++
      const phrase = called.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
      const found = releases.filter(r => r.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').includes(phrase))
      const from = found.length ? turn++ % found.length : 0
      const listed = [...found.slice(from), ...found.slice(0, from)].slice(0, Number(url.searchParams.get('limit')))
      res.end(JSON.stringify({ count: found.length, releases: listed.map(asFound) }))
      return
    }
    asked.lookups++
    const release = releases.find(r => r.id === url.pathname.split('/').pop())
    if (!release) res.statusCode = 404
    res.end(JSON.stringify(release ?? {}))
  }, async () => {
    http.setOffline(false)
    try { await fn(asked) } finally { http.setOffline(true) }
  })
  return asked
}

const track = (title, more = {}) => id3({ TPE1: ARTIST, TALB: 'First Record', ...(title ? { TIT2: title } : {}), ...more })
// Files numbered by their names alone, so that they have to be looked up.
const album = (folder, numbers, { title = n => `Song ${n}`, tags = {}, file = n => String(n).padStart(2, '0') } = {}) =>
  numbers.map(n => [`${ARTIST}/${folder}/${file(n)}.mp3`, track(title(n), tags)])
const upTo = n => Array.from({ length: n }, (_, i) => i + 1)

const rel = item => item.relativePath.split('\\').join('/')
const folderOf = path => path.split(/[\\/]/).slice(1, -1).join('/')

module.exports = { ARTIST, idOf, songs, pressing, musicbrainz, track, album, upTo, scanned, id3, native, rel, folderOf }
