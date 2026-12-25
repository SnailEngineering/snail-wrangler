// The television review screen's filters, as SQL fragments over the `item`
// table and its `issue` rows.

const { diffFlag, anyIssue, needsAttention, NOT_IDENTIFIED } = require('../../filters')

// Issues that only say what an episode is. One with nothing else is filed correctly.
const REMARKS = ['special', 'multi_episode', 'episode_in_parts']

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
    help: 'Every episode found, including the ones already named correctly.',
    where: '1',
  },
  {
    id: 'file_name',
    label: 'Badly named',
    help: 'The file is not named for its episode — a scene release, or a bare S01E03.mkv.',
    where: anyIssue(['file_name']),
  },
  {
    id: 'season_folder',
    label: 'Season folder',
    help: 'Season1, S01, season 01 — anything that is not "Season 01".',
    where: anyIssue(['season_folder', 'no_season_folder']),
  },
  {
    id: 'wrong_show',
    label: 'Show name',
    help: "The show folder disagrees with the provider. Fixing it moves every episode of the series.",
    where: anyIssue(['wrong_show']),
  },
  {
    id: 'unnumbered',
    label: "Can't place",
    help: 'Nothing in the name or the folder says which episode this is. Never guessed.',
    where: anyIssue(['unnumbered']),
  },
  {
    id: 'episode_in_doubt',
    label: 'In doubt',
    help: 'It could be another episode, or another show of the same name. Individually approvable, never swept up in a bulk action.',
    where: anyIssue(['episode_in_doubt', 'show_in_doubt', 'shared_show_folder']),
  },
  {
    id: 'special',
    label: 'Specials',
    help: 'Season zero. Individually approvable, never swept up in a bulk action.',
    where: anyIssue(['special']),
  },
  {
    id: 'multi_episode',
    label: 'Multi-episode',
    help: 'Two or more episodes in one file. Individually approvable, never bulk-selected.',
    where: anyIssue(['multi_episode']),
  },
  {
    id: 'episode_in_parts',
    label: 'In parts',
    help: 'One episode in two files or more. Each keeps its number. Move them together: neither is swept up in a bulk action.',
    where: anyIssue(['episode_in_parts']),
  },
  {
    id: 'no_match',
    label: 'Not identified',
    help: 'TMDB has no such show, or the show has no such episode, or a number could be either of two. Use Edit to say which it is.',
    where: NOT_IDENTIFIED,
  },
  {
    id: 'title_differs',
    label: 'Title differs',
    help: "Correctly placed, but the episode title differs from the provider's.",
    where: `item.cosmetic = 1 AND ${diffFlag('episodeTitle')} = 1`,
  },
  {
    id: 'pending',
    label: 'Still looking up',
    help: 'Metadata lookup has not reached these yet.',
    where: 'item.pending = 1',
  },
]

// What no bulk action takes, beside what has an issue saying so: an episode placed by
// a number alone before the folder it is in was asked about. The next scan asks.
const NOT_BULK = `item.edited = 0 AND json_extract(item.extra, '$.absolute') IS NOT NULL
  AND item.metadata IS NOT NULL AND json_extract(item.metadata, '$.numberChecked') IS NULL`

module.exports = { FILTERS, REMARKS, NOT_BULK }
