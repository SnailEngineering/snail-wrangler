// The audiobook review screen's filters, as SQL.
//
// These used to be a JS predicate per filter, evaluated in the renderer over
// every book in the library — which meant the renderer held every book, and
// the counts on the filter tabs were a full pass over all of them on every
// keystroke. Both are the same fragment now: the tab count is
// `SUM(CASE WHEN <where> THEN 1 ELSE 0 END)` and the list is
// `WHERE <where>`, so a count can never disagree with what clicking it shows.
//
// The fragments run against the `item` table and its `issue` rows, which are
// media-agnostic; what the codes mean is not, which is why the list lives here.

const { diffFlag, anyIssue, needsAttention, NOT_IDENTIFIED } = require('../../filters')

// Names whose word boundaries are gone, books outside any author folder, old
// exports, and folders nested past the walk limit. Grouped because they are
// all "this folder name or location is broken" rather than a metadata
// disagreement, and a book usually has more than one of them at once.
const BAD_STRUCTURE = ['ep_export', 'flat_books', 'anomaly', 'deep_nesting']

// In the right place, and only its title is worded otherwise.
const TITLE_DIFFERS = `item.cosmetic = 1 AND ${diffFlag('title')} = 1`

// The folder names one ASIN and its match has another: said in the match itself, or,
// in what was stored before that was noted, seen by comparing the two. Not where
// somebody gave the ASIN, or cleared it. `ASIN_BODY` as GLOB can say it, which has no
// way to ask for a digit anywhere but in each place in turn.
const LETTER = '[0-9A-Z]'
const SHAPES = [
  ...Array.from({ length: 9 }, (_, i) => `B${LETTER.repeat(i)}[0-9]${LETTER.repeat(8 - i)}`),
  `${'[0-9]'.repeat(9)}[0-9X]`,
]
const NAMES_ONE = SHAPES.map(shape => `upper(item.name) GLOB '*[[]${shape}[]]*'`).join(' OR ')
const MATCHED_ASIN = "json_extract(item.metadata, '$.asin')"
const DIFFERENT_EDITION = `json_extract(item.metadata, '$.folderAsin') IS NOT NULL OR (
  item.metadata IS NOT NULL AND json_extract(item.metadata, '$.asinGiven') IS NULL
  AND (item.edited = 0 OR ${MATCHED_ASIN} IS NOT NULL)
  AND instr(upper(item.name), '[' || upper(COALESCE(${MATCHED_ASIN}, '')) || ']') = 0
  AND (${NAMES_ONE}))`

// The folder's own ASIN was found, by a version that did not ask whether the record is of
// that book: see another-book.js. SQL cannot tell how alike two titles are. It can tell
// that the first letters of the record's are nowhere in the folder's name, which is so of
// nearly every wrong one, and of a few right ones, until the next scan. A title that opens
// with "The", or in other letters, says too little to go by.
const letters = text => [' ', "'", '’', '-', '.', ',', ':', '_', '!', '&'].reduce((sql, mark) => `replace(${sql}, '${mark.replace("'", "''")}', '')`, `lower(${text})`)
const OPENING = `substr(${letters("COALESCE(json_extract(item.metadata, '$.title'), '')")}, 1, 4)`
const TITLE_UNHELD = `json_extract(item.metadata, '$.asinGiven') IS NULL AND json_extract(item.metadata, '$.titleTyped') IS NULL AND json_extract(item.extra, '$.titleHeld') IS NULL
  AND instr(upper(item.name), '[' || upper(${MATCHED_ASIN}) || ']') > 0
  AND ${OPENING} GLOB '[a-z0-9][a-z0-9][a-z0-9][a-z0-9]' AND ${OPENING} NOT GLOB 'the*'
  AND instr(${letters('item.name')}, ${OPENING}) = 0`

// What no bulk action takes. How a title is worded is a judgement about one book, and
// so is whether a record of another edition is of this one.
const NOT_BULK = `(${TITLE_DIFFERS}) OR ${DIFFERENT_EDITION} OR (${TITLE_UNHELD})`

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
    help: 'Every book found, including the ones already filed correctly.',
    where: '1',
  },
  {
    id: 'location',
    label: 'Wrong location',
    help: 'Would end up in a different author or series folder. The broadest placement filter.',
    // The question the other structural filters only answer in pieces:
    // whichever issue caused it, would this book end up somewhere else?
    where: `${diffFlag('author')} = 1 OR ${diffFlag('series')} = 1`,
  },
  {
    id: 'missing_asin',
    label: 'Missing ASIN',
    help: 'No Audible ID in the folder name, though one was found for the book.',
    where: anyIssue(['missing_asin']),
  },
  {
    id: 'wrong_author',
    label: 'Wrong author',
    help: "The author folder doesn't match the book's first credited author.",
    where: anyIssue(['wrong_author']),
  },
  {
    id: 'multi_author',
    label: 'Multi-author path',
    help: 'Folder names two or more authors. The target layout files under the first.',
    where: anyIssue(['multi_author']),
  },
  {
    id: 'needs_number',
    label: 'Missing series #',
    help: 'Part of a series, but the folder carries no position number.',
    where: anyIssue(['needs_number']),
  },
  {
    id: 'wrong_number',
    label: 'Wrong series #',
    help: 'The position in the folder name disagrees with the series.',
    where: anyIssue(['wrong_number']),
  },
  {
    id: 'root_level_series_book',
    label: 'Belongs in series',
    help: 'Sits directly under the author but belongs inside a series folder.',
    where: anyIssue(['root_level_series_book']),
  },
  {
    id: 'bad_structure',
    label: 'Bad structure',
    help: 'Old _ep# exports, books outside any author folder, names with no word breaks, and folders nested too deep.',
    where: anyIssue(BAD_STRUCTURE),
  },
  {
    id: 'duplicate',
    label: 'Duplicate',
    help: 'The same book found in more than one place. Pick which copy to keep.',
    where: anyIssue(['duplicate']),
  },
  {
    id: 'different_edition',
    label: 'Other edition',
    help: "The Audible ID in the folder was not found, so the match came from its title and has another ID. The folder keeps its own. Never bulk-selected.",
    where: anyIssue(['different_edition']),
  },
  {
    id: 'another_book',
    label: 'Another book',
    help: 'The Audible ID in the folder is of a book with quite another title. One of the two is wrong. Never bulk-selected.',
    where: anyIssue(['another_book']),
  },
  {
    id: 'no_match',
    label: 'Not identified',
    help: 'Nothing on Audible matched confidently, so there is no proposal. Use Edit to search by hand.',
    where: NOT_IDENTIFIED,
  },
  {
    // Split from `number_style` because they are different decisions. Changing
    // a title is a judgement about one book; restyling a number is a
    // convention across a series. Bundled, approving one meant approving both.
    id: 'title_differs',
    label: 'Title differs',
    help: "Correctly filed, but the folder title differs from Audible's. Never bulk-selected.",
    where: TITLE_DIFFERS,
  },
  {
    id: 'number_style',
    label: 'Number style',
    help: 'Right position, different formatting — 1 versus 01, or [01] versus 01 -.',
    where: `item.cosmetic = 1 AND ${diffFlag('title')} = 0 AND ${diffFlag('padding')} = 1`,
  },
  {
    id: 'pending',
    label: 'Still looking up',
    help: 'Metadata lookup has not reached these yet.',
    where: 'item.pending = 1',
  },
]

module.exports = { FILTERS, BAD_STRUCTURE, NOT_BULK }
