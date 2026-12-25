const test = require('node:test')
const assert = require('node:assert/strict')
const { contentSecurityPolicy } = require('../src/shared/csp.mjs')
const { coverFor } = require('../src/main/media/music/musicbrainz')
const films = require('../src/main/media/movies/tmdb')
const shows = require('../src/main/media/tv/tmdb-tv')

// The page draws a cover only from where its policy lets it, and says nothing of one that
// it may not: there is just no picture. So wherever a type has them come from is in there,
// and wherever that sends the page on to.

const COVERS = {
  audiobooks: ['https://m.media-amazon.com/images/I/1.jpg', 'https://images-na.ssl-images-amazon.com/images/I/1.jpg'],
  movies: [`${films.IMAGE_BASE}/a.jpg`],
  tv: [`${shows.IMAGE_BASE}/a.jpg`],
  // The address the app makes, and the two it is sent on to from there.
  music: [coverFor('0b8a6a1c-0000-4000-8000-000000000000'), 'https://archive.org/download/mbid/a.jpg', 'https://dn710101.ca.archive.org/0/a.jpg'],
}

for (const dev of [false, true]) {
  const images = contentSecurityPolicy({ dev }).split('; ').find(rule => rule.startsWith('img-src')).split(' ')
  const lets = address => {
    const { origin, hostname } = new URL(address)
    return images.some(host => host === origin || (host.startsWith('https://*.') && hostname.endsWith(host.slice('https://*'.length))))
  }
  for (const [type, addresses] of Object.entries(COVERS)) {
    test(`covers: the page may draw those of ${type}${dev ? ', in development' : ''}`, () => {
      assert.deepEqual(addresses.filter(address => !lets(address)), [])
    })
  }
}
