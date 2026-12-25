// The music review screen's filters, as SQL fragments over the `item` table
// and its `issue` rows.

const { diffFlag, anyIssue, needsAttention, NOT_IDENTIFIED } = require('../../filters')

// Issues that only say what a track is, or where what is known of it came from. One
// with nothing else is filed correctly.
const REMARKS = ['tags_only', 'multi_disc', 'box_set', 'various_artists', 'live', 'remaster']

const FILTERS = [
  {
    id: 'issues',
    label: 'Needs attention',
    help: 'Everything with something wrong. The default working list.',
    where: needsAttention(REMARKS),
  },
  {
    id: 'all',
    label: 'All',
    help: 'Every track found, including the ones already named correctly.',
    where: '1',
  },
  {
    id: 'file_name',
    label: 'Badly named',
    help: 'The file is not named for its track — "Track 04.mp3", or a number and nothing else.',
    where: anyIssue(['file_name']),
  },
  {
    id: 'album_folder',
    label: 'Album folder',
    help: 'The album folder disagrees with the record. Fixing it moves every track on it.',
    where: anyIssue(['album_folder']),
  },
  {
    id: 'wrong_artist',
    label: 'Artist folder',
    help: 'The artist folder disagrees. Fixing it moves an entire discography.',
    where: anyIssue(['wrong_artist']),
  },
  {
    id: 'untagged',
    label: 'No tags',
    help: 'Nothing was written inside these files, so everything comes from the path.',
    where: anyIssue(['untagged', 'unreadable']),
  },
  {
    id: 'unnumbered',
    label: "Can't place",
    help: 'Nothing says which track this is. Never guessed.',
    where: anyIssue(['unnumbered', 'no_album_folder']),
  },
  {
    id: 'various_artists',
    label: 'Compilations',
    help: 'Records by more than one artist, filed under Various Artists.',
    where: anyIssue(['various_artists']),
  },
  {
    id: 'multi_disc',
    label: 'Multi-disc',
    help: 'Sets and box sets. The disc folders are flattened into the track names.',
    where: anyIssue(['multi_disc', 'box_set']),
  },
  {
    id: 'in_doubt',
    label: 'In doubt',
    help: 'The artist may be one or several, or the folder an album or not. Individually approvable, never swept up in a bulk action.',
    where: anyIssue(['artist_in_doubt', 'album_in_doubt']),
  },
  {
    id: 'no_match',
    label: 'Not identified',
    help: 'Nothing on MusicBrainz matched and the tags said too little. Use Edit to search by hand.',
    where: NOT_IDENTIFIED,
  },
  {
    id: 'title_differs',
    label: 'Title differs',
    help: "Correctly placed, but the track title differs from the provider's.",
    where: `item.cosmetic = 1 AND ${diffFlag('trackTitle')} = 1`,
  },
  {
    id: 'pending',
    label: 'Still looking up',
    help: 'Metadata lookup has not reached these yet.',
    where: 'item.pending = 1',
  },
]

// What is never taken as a safe fix, whatever its confidence: a match stored before
// the title was held against it (see `scoreConfidence`), unless the title is the
// file's own. Only as good as SQL can compare them: case, spaces and the punctuation
// below. Another spelling of one title is left out too, until the next scan. One with
// no title is left out where its disc is in doubt.
const plain = field => ["'", '’', '‘', '"', '.', '…', ',', '!', '?', '-', '_', '(', ')', ' ']
  .reduce((sql, mark) => `replace(${sql}, '${mark.replace("'", "''")}', '')`, `replace(lower(COALESCE(${field}, '')), '&', 'and')`)
const extra = field => `json_extract(item.extra, '$.${field}')`
const matched = field => `json_extract(item.metadata, '$.${field}')`
const OWN = plain(extra('trackTitle'))
const DISC_IN_DOUBT = `COALESCE(${extra('folderDisc')}, ${extra('disc')}, -1) <> COALESCE(${matched('disc')}, 1) AND COALESCE(${matched('discTotal')}, 1) > 1
    OR COALESCE(${extra('folderDisc')}, ${matched('disc')}, 1) <> COALESCE(${matched('disc')}, 1)
    OR COALESCE(${extra('disc')}, ${matched('disc')}, 1) <> COALESCE(${matched('disc')}, 1)
    OR ${['cd', 'disc', 'disk'].map(word => `COALESCE(${extra('albumFolder')}, '') LIKE '%${word}%'`).join(' OR ')}
    OR item.name GLOB '[BDFHbdfh][0-9]*'`

const TITLE_UNCHECKED = `${matched('titleChecked')} IS NULL
  AND CASE WHEN ${OWN} = '' THEN (${DISC_IN_DOUBT}) ELSE ${OWN} <> ${plain(matched('title'))} END`

// Nor is a match the last scan let go of and could not ask about: it is not the one that
// would be made now, and an album may be on two pressings until it has been.
const NOT_SAFE = `item.edited = 0 AND COALESCE(${matched('source')}, '') = 'musicbrainz'
  AND (${extra('lookupLeft')} IS NOT NULL OR (${TITLE_UNCHECKED}))`

module.exports = { FILTERS, REMARKS, NOT_SAFE }
