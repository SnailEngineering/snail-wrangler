// The movie review screen's filters, as SQL fragments over the `item` table and
// its `issue` rows. One fragment answers both a tab's count and its list, so
// the two cannot disagree.

const { diffFlag, anyIssue, needsAttention, NOT_IDENTIFIED } = require('../../filters')

// In the right place and with the right year, and only its title is worded otherwise.
const TITLE_DIFFERS = `item.cosmetic = 1 AND ${diffFlag('title')} = 1`

const FILTERS = [
  {
    id: 'issues',
    label: 'Needs attention',
    help: 'Everything with something wrong. The default working list.',
    where: needsAttention(),
  },
  {
    id: 'all',
    label: 'All',
    help: 'Every film found, including the ones already filed correctly.',
    where: '1',
  },
  {
    id: 'missing_year',
    label: 'Missing year',
    help: "No year in the folder name. Two films share a title more often than you'd think.",
    where: anyIssue(['missing_year']),
  },
  {
    id: 'wrong_year',
    label: 'Wrong year',
    help: 'The year in the folder name disagrees with TMDB — a server will match the wrong film.',
    where: anyIssue(['wrong_year']),
  },
  {
    id: 'no_folder',
    label: 'No folder',
    help: 'A film sitting loose in the library. Fixing one moves files, so it is off until switched on.',
    where: anyIssue(['no_folder']),
  },
  {
    id: 'release_noise',
    label: 'Release junk',
    help: 'The folder is named for the file — resolution, source, codec, release group.',
    where: anyIssue(['release_noise']),
  },
  {
    id: 'shelved',
    label: 'On a shelf',
    help: 'Inside a genre or downloads folder rather than directly under the library root.',
    where: anyIssue(['shelved']),
  },
  {
    id: 'edition_in_title',
    label: 'Edition in title',
    help: "The cut is part of the title, or not written the way the library's layout has it.",
    where: anyIssue(['edition_in_title']),
  },
  {
    id: 'file_names',
    label: 'File names',
    help: 'The film file is not called what its folder is. Only looked at in a library that has film files renamed.',
    where: anyIssue(['file_names']),
  },
  {
    id: 'missing_id',
    label: 'Missing ID',
    help: 'The layout asks for a provider ID and the folder name carries none.',
    where: anyIssue(['missing_id']),
  },
  {
    id: 'bad_name',
    label: "Can't read the name",
    help: 'Nothing but resolution, codec and release group — no title to search on.',
    where: anyIssue(['anomaly']),
  },
  {
    id: 'duplicate',
    label: 'Duplicate',
    help: 'The same film found in more than one place. Pick which copy to keep.',
    where: anyIssue(['duplicate']),
  },
  {
    id: 'different_film',
    label: 'Different film',
    help: 'The ID in the folder name is not of the film it was matched to, or is of a film that is called something else. Say which it is with Edit.',
    where: anyIssue(['different_film']),
  },
  {
    id: 'no_match',
    label: 'Not identified',
    help: 'Nothing on TMDB matched confidently, so there is no proposal. Use Edit to search by hand.',
    where: NOT_IDENTIFIED,
  },
  {
    id: 'title_differs',
    label: 'Title differs',
    help: "Correctly filed, but the folder title differs from TMDB's. Never bulk-selected.",
    where: TITLE_DIFFERS,
  },
  {
    id: 'pending',
    label: 'Still looking up',
    help: 'Metadata lookup has not reached these yet.',
    where: 'item.pending = 1',
  },
]

// Matched to another film than the ID in its name by a version that did not say so. The
// next scan does.
const matched = field => `json_extract(item.metadata, '$.${field}')`
const named = field => `lower(item.name) GLOB '*[^0-9a-z]' || ${matched(field)} || '[^0-9]*'`
const DIFFERENT_FILM = `item.edited = 0 AND ${matched('idsGiven')} IS NULL AND (
  (${['tmdb', 'tmdbid'].flatMap(tag => ['', '[-=: ]'].map(by => `lower(item.name) GLOB '*[[{(]${tag}${by}[0-9]*'`)).join(' OR ')}) AND IFNULL(NOT ${named('tmdbId')}, 0)
  OR lower(item.name) GLOB '*[[{(]*tt[0-9][0-9][0-9][0-9][0-9][0-9]*' AND IFNULL(NOT ${named('imdbId')}, 0))`

// What no bulk action takes: how a title is worded is a judgement about one film.
module.exports = { FILTERS, NOT_BULK: `(${TITLE_DIFFERS}) OR (${DIFFERENT_FILM})` }
