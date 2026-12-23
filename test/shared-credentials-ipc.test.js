const test = require('node:test')
const assert = require('node:assert/strict')
const { shelf, temp } = require('./support/shelf')

test('shared key: it never reaches the window, whichever call is asked', async t => {
  const h = await shelf(['One [B000000001]'])
  const said = []
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, (...a) => said.push(a.join(' ')))
  const answers = []
  const ask = async (...args) => { const a = await h.invoke(...args); answers.push(a); return a }
  const { library: films } = await ask('libraries:add', {
    mediaType: 'movies', rootPath: temp('films'), options: { tmdbApiKey: 'SECRET-1' }, credentialScope: { tmdbApiKey: 'shared' },
  })
  const { library: shows } = await ask('libraries:add', { mediaType: 'tv', rootPath: temp('shows') })
  assert.deepEqual(shows.credentialsSet, ['tmdbApiKey'])
  await ask('libraries:update', films.id, { options: { tmdbApiKey: 'SECRET-2' }, credentialScope: { tmdbApiKey: 'own' } })
  await ask('libraries:update', shows.id, { options: { tmdbApiKey: 'SECRET-3' }, credentialScope: { tmdbApiKey: 'shared' } })
  await ask('libraries:list')
  await ask('libraries:cards')
  await ask('libraries:active')
  await ask('libraries:set-active', films.id)
  await ask('settings:get')
  assert.deepEqual(await ask('credentials:shared'), [{ id: 'tmdb', set: true, usedBy: [shows.name] }])
  await ask('credentials:forget-shared', 'tmdb')
  assert.ok(!JSON.stringify([answers, h.sent, said]).includes('SECRET'))
})
