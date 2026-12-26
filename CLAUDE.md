# Snail Wrangler

A cross-platform Electron + Node.js tool for tidying self-hosted media libraries on a NAS. It scans
a library, fetches metadata from the relevant provider, and shows every proposed folder move — cover
art, current path, proposed path — before anything is touched on disk.

Formerly `abs-organizer`, which did this for AudioBookshelf libraries only. All four media types
ship today, built on the same machinery.

`TODO.md` is the plan of record for that build-out. Read it before starting work; it is sequenced
deliberately and the phase order carries real dependencies.

## Stack

- **Electron 44 + Node.js** — cross-platform desktop app (Mac/Windows/Linux). Electron 44 ships
  Node 24.23.0, which has `node:sqlite` with FTS5 and json1 built in — no native modules, so
  `git clone && npm install && npm start` is all it takes
- **Frontend**: React (in the renderer process)
- **Tags**: `music-metadata` (pure JS, ESM-only — the CJS main process pulls it in with a dynamic
  `import()`), so clone-and-run stays true
- **File ops**: Node `fs` — folder moves, plus file renames for the types that declare the capability
- **Package manager**: npm
- **Entry point**: `npm start`
- **Tests**: `npm test` (`node --test`, with everything the tests write in one temp folder that goes
  afterwards)
- **End-to-end**: `npm run e2e` builds the renderer and drives the real app on temp folders, with its
  own profile and no network. It needs a display, so it is not part of `npm test`. Isolation lives in
  `e2e/app.js`; nothing in `src/` knows about it
- **Agents**: an MCP server on the official SDK, pinned exactly and known to one file only
  (`src/agent/protocol.js`). `npm run headless` is that server with no window, in a sandbox

## Media types

| Type | Provider | Status |
|---|---|---|
| Audiobooks | [Audnexus](https://api.audnex.us) (the API AudioBookshelf uses internally) | shipping |
| Movies | TMDB | shipping (renames a film loose in a flat library) |
| TV | TMDB TV (its own cache namespace) | shipping (episodes are files) |
| Music | file tags first, then MusicBrainz | shipping (tracks are files) |

Each type owns its own folder-name parsing, provider client, classifications and layout templates.
The scanner, diff, preflight, executor, move journal and undo are shared and media-agnostic.

The shared diff compares a path by the roles a type declares, plus two components the core owns for
what those roles leave unsaid. A type's **role ids and its name components must not collide** —
television reads a `show` and a `season` out of a file name and has folders of those names above it,
and flattening the two would silently lose the folder comparison. `describeLocation` keeps them
apart for comparing and merged for reading; a conformance test pins the rest — and both exist because a movie has one role where an audiobook has
three:

- **`location`** — it is somewhere else and no path role explains it. A film on a genre shelf would
  otherwise compare as identical to the same film at the library root.
- **`name`** — the folder is called something else and no parsed part of the name explains it. A
  parser reads past exactly what it discards, so `Inception.2010.1080p.BluRay.x264-SPARKS` and
  `Inception (2010)` come apart into the same title and year.

Each is suppressed when a role or a parsed part already accounts for it, so nothing is reported
twice. Whether `name` is structural is the type's call: release noise is what a film library needs
tidying of, while a book's reworded title is a matter of taste.

`src/main/media/` is the registry — one directory per type, and the core requires nothing under any
of them. A type has two halves:

- **What it is:** name, icon, the noun for one item, its provider, the settings it needs from the
  user, its path `roles` (audiobooks are author / series / book), and `status` —
  `ready` | `beta` | `coming-soon`. A type can have this and nothing behind it yet, and then renders
  as "coming soon" rather than being special-cased.
- **What it does:** `detectItem`, `classifyAll`, `identify`, `propose`, `computeIssues`, its
  `filters` (SQL fragments over the `item` table), its layout `templates` and `tokens`, and a parser
  and comparer for the item folder's own name. Only a `ready` type has these. `mediaTypes.ready(id)`
  is the single place the app says "that type cannot do this yet".
- **What the review screen shows:** `card` (which metadata fills the title, the pill and the byline,
  and what to draw without a cover), `editFields` (the edit drawer's form, including the shape of a
  valid value and which field another depends on), `searchWith`, `dupeFields` (what identifies one
  item when no provider id is known) and `searchFields`. All of it names fields, never values, which
  is why the same card renders a book and a film.

Some declarations exist because the core got it wrong without them. Each is optional, and the core
asks for it by name and never for the type:

- **What may be done in bulk.** `neverBulk` is issue codes, `notBulk` the same as SQL for what no
  issue says, and both are left out of every bulk action and its count. `notSafe` is only kept out of
  "Select safe fixes"
- **`remarks`** — issues that say what an item *is* (a special, a live album) and not that something
  is wrong. Without it, everything filed correctly but remarked on reads as needing attention
- **`stillHolds`** — whether a match carried over from the last scan would still be made. Without it a
  bad match lasts for ever, since a rescan does not ask again. If nobody answers, the old match stays
- **`outdated`** — why preflight refuses a move an earlier version proposed and somebody approved
- **`dupeId`** — the id of one item, where `idField` is of something larger. Music's is the release,
  and every track on a record would be a duplicate of the others
- **`folderOfOne`** — a folder that may only hold one of something: two shows of one name go to one
  folder, and are held for a person. It is asked of the whole scan again after an edit or an ignore
- **`isAllIn`** — whether a loose film that was filed is all its folder holds. The folder is the item
  from then on, and takes over the hand edit made to the file
- **`record.beside`** — what a picked record changes that the form does not show, so that a suggestion
  can say all that accepting it does
- **`notForAgents`** — see Agents

Adding a media type means adding a directory and one line in `media/index.js`.

## Layout templates

Where an item ends up is a pattern, not code. `src/main/templates.js` renders one into path
segments; the media type supplies the tokens and what one item is worth to each:

```
{author}/{series?}/{position:02 - }{title}{ [asin]}
```

- `/` is a folder boundary — one segment per path role
- `{token:02}` zero-pads a whole number; a decimal position is written as it is
- `{token?}` drops its **whole segment** when the value is empty, which is why a standalone book
  gets no empty series folder
- Literal text **inside** the braces belongs to the token and vanishes with it — ` [asin]` leaves
  nothing behind for a book with no ASIN. The same characters written outside the braces are
  literal and stay, so `{title} ({position})` really does produce `Warbreaker ()`. The live preview
  in library settings exists so that is seen before it is saved
- Values are sanitized twice: once on their own, and again once the segment is assembled. A
  separator arriving through a hand-typed ASIN can never become a directory boundary
- A segment with nothing optional in it that still renders empty is **refused**, not dropped:
  dropping it would file the item a level up. The scan reports it as `layout_unfillable`, and
  `validate` refuses a `?` in the last segment, which is the item itself

A media type declares `templates` (presets) and `tokens` (what a pattern may use, with the fallback
for an empty value). `library.layout` holds a preset id or a pattern of the user's own;
`mediaTypes.patternFor` resolves it, and a pattern is validated before it is stored, so one that
cannot render never reaches the database. Adding a Plex or Jellyfin convention is a row in
`templates`, not a new kind of library.

## Audiobooks: target directory structure

```
Author First Last/
  Series Name/          ← omit if standalone book
    ## - Book Title [AudibleASIN]/
  Standalone Title [AudibleASIN]/
```

Examples:
```
Brandon Sanderson/
  The Stormlight Archive/
    1 - The Way of Kings [B003P2WO5E]/
    2 - Words of Radiance [B00IWLBIWG]/
  Warbreaker [B003EZYDBO]/

Rachel Aaron/
  Heartstrikers/
    01 - Nice Dragons Finish Last [B00OINDP7O]/
```

Rules:
- **Author**: first-listed author from Audnexus, `First Last` format
- **Series folder**: only created if the book is part of a series
- **Book folder name**: `## - Title [ASIN]` — zero-padded number from Audnexus series position; ASIN appended if known
- **A set of several books** has a position like `1-3` and is filed as `1-3 - Title`, which is read back as it is.
  It is not book one
- **Multi-author books**: use first author for folder path; all authors stored in metadata
- **Standalone books**: go directly under author folder with `[ASIN]` suffix

## Library location

The user's libraries live on a NAS mounted under `/Volumes`. Every configured library root is
real data, not a fixture — never point an execute, undo or destructive filesystem operation at
one, and build scan and move fixtures in a temp directory instead. Library roots are configurable
per library in app settings; the real volume and paths are deliberately not written down here, so
do not add them back.

## Known problem patterns to detect and fix (audiobooks)

### 1. `_ep6` / `_ep7` folders
Old Audible exports — CamelCase run-together title with `_ep#` suffix. No author subfolder.
```
StarTrekTheEugenicsWarsTheRiseandFallofKhanNoonienSinghVolume2_ep6
```
**Fix**: strip `_ep#` suffix, split CamelCase into words, fuzzy-search Audnexus by title, present match for user confirmation.

### 2. Flat `/Books/` folder
Books dumped without an author subfolder. Most have Audible ASINs in their folder name `[BXXXXXXXXX]`.
```
/Books/Galaxy in Flames [B076B516QM]
/Books/Know No Fear [B076B2VQQH]
```
**Fix**: look up each ASIN via Audnexus, get author + series + position, propose proper path.

### 3. Duplicate entries
Same book appears in multiple places (e.g. once at author root with ASIN, again inside a series subfolder without number prefix).
**Fix**: detect duplicates by ASIN or normalized title+author, flag for user to choose which copy to keep.

### 4. Missing series numbers
Book is in a series folder but has no `## -` prefix.
```
Will Wight/Cradle/Bloodline
Katherine Arden/Winternight Trilogy/The Bear and the Nightingale
```
**Fix**: look up via Audnexus, get series position, propose rename of the folder.

### 5. Lowercase / run-together anomalies
```
theemporersblades
FreetheDarknessKingsDarkTidingsBook1
```
**Fix**: same CamelCase split + fuzzy search pipeline as `_ep6` books.

### 6. Books at author root that belong in a series
```
Brent Weeks/Shadow's Edge [B002V8DLIM]   ← should be in Night Angel series
```
**Fix**: Audnexus lookup reveals series membership; propose moving into series subfolder.

### 7. An ASIN that cannot be taken at its word
Neither of these is ever taken in bulk.
`different_edition`: the folder's ASIN was not found and a title search matched another one. The folder
**keeps its own ASIN** (`folderAsin`) and takes the rest from the match, because swapping it filed a book
under another edition's id with nothing to show for it. `another_book`: the ASIN was found, and the
record's title has next to nothing in common with the folder's.

What of a title goes in the folder's name is decided in `title.js`. It is cut at a colon only where the
book does not lose its name or its volume number with it.

## Movies: target directory structure

```
Movie Title (Year)/
Movie Title (Year) {edition-Director's Cut}/
Movie Title (Year) - Director's Cut/      ← the Jellyfin preset
Movie Title (Year) {imdb-tt1234567}/      ← the id preset
```

Films sit directly under the library root — one path role, which is why a film on a genre shelf is
reported as a move the roles cannot name. Rules:

- **Year**: from TMDB's release date. It is what a media server matches on, so a folder without one
  is structurally ambiguous — three films are called "The Mummy"
- **Edition**: the *folder's*, not the provider's. TMDB holds one record per film and a library may
  hold two cuts of it; without the edition in the name both propose the same destination. `{edition-…}` is
  Plex's own; Jellyfin and Emby have it behind a dash, where it is only read if it says that it is a cut
  (`editionAfterDash`), since a director or a release group may stand there too
- **Extras** (`Featurettes`, `Behind The Scenes`, `Deleted Scenes`, …), samples and trailers are not
  films. A ripped disc (`VIDEO_TS`, `BDMV`) has no video file of its own and the folder above it is
  the film
- **Loose files** are reported and left alone unless the library turns on `foldFlatFiles` (see
  File operations): giving a flat film a folder means moving a file. The scanner asks each type's
  `filesIn` hook which loose files in a folder are items
- **A film in parts** is one item, filed as `Title (Year) - cd1.ext`, `- cd2.ext` (`parts.js`). A folder
  per disc is one film too, and nothing inside it is renamed (`discs.js`)
- **A folder of videos** is one film unless its files clearly name different ones (`shelf.js`)
- **An id in the folder's name** is that film, whatever a title search finds. Where the match is another,
  the folder keeps its id and the item is held from bulk as `different_film` (`ids.js`)

## TMDB API

Base URL: `https://api.themoviedb.org/3`, key in the query string. Movie and TV
libraries share one key unless a library has its own (see Storage).

- `GET /search/movie?query={title}&primary_release_year={year}` — a year-qualified search that finds
  nothing is retried without the year: the year in a folder name is often the thing that is wrong
- `GET /movie/{id}?append_to_response=credits` — the IMDb id and the director, which a search result
  does not carry. Cached under the id, so later scans pay for it once
- `GET /find/{imdb id}?external_source=imdb_id` — for a folder that names its film by an IMDb id

TMDB's terms do not allow its data to be used with AI. That is what `notForAgents` is for.

## Audnexus API

Base URL: `https://api.audnex.us`

Key endpoints:
- `GET /books/{asin}` — full book detail (title, authors, series, series position, cover image URL)

A title search goes to Audible itself, at the configured region's own host (`audible.js`), since
Audnexus answers by ASIN only. Searches and misses are cached per region; a book found by ASIN is
shared between them.

No API key required. Rate-limit politely (1 req/s is fine).

## App workflow

0. **Home** — the app opens on a card per library: media-type icon, name, root path, a status pill
   (`never scanned` · `scanning` · `needs attention` · `clean` · `not configured` · `coming soon`)
   and four metrics. Adding one is: pick a media type, pick its root, name it, fill in whatever the
   type declares it needs
1. **Scan** — walk the library root, build a tree of item-level folders. Refused when the root is
   missing, unreadable or unexpectedly empty. Hidden folders and the ones a NAS keeps for itself are
   never looked in (`src/main/ignored.js` is the one list). A folder dropped onto the
   review screen is a **partial scan** (`library:scan-folder`): only the top-level folder it is in
   is walked — the artist, author, show or film, since that is the unit a type's cross-item
   reasoning stays inside — and every other item is copied from the latest scan unchanged, so the
   result is still a whole scan. Classification still runs over the whole library, because a
   duplicate is a fact about two folders; a type whose classification never looks past one
   top-level folder declares `classifiesLocally` (music, so the rest of the library's tags are not
   read again)
2. **Classify** — tag each item from its folder name and depth alone. Audiobook classifications are
   `clean`, `needs_number`, `flat_books`, `ep_export`, `duplicate`, `deep_nesting`, `anomaly`. Issues are
   a separate, richer layer computed once metadata is in hand (`root_level_series_book`, `wrong_author`,
   `missing_asin`, `deep_nesting`, …) and are what the filter bar is built on
3. **Fetch metadata** — query the type's provider (id lookup where an id is embedded in the name,
   title search otherwise), through the shared cache
4. **Review UI** — a list of proposed changes: current path → new path, with cover art, metadata and
   a confidence score. The filter tabs, the path roles, the layout presets and the words for what a
   move fixes all come from the media type over IPC, so the review screen renders a TV library
   without being changed
5. **Approve / edit / skip** — user acts on each proposal; bulk-approve by filter. What an agent
   suggested is on the item's card, to accept or dismiss
6. **Execute** — move in a single pass, writing a `moves.log` journal alongside the library
7. **Summary** — what moved, what was skipped, what failed

## Key constraints

- **Never rename or touch files inside a book folder** — ABS uses content hashes to re-identify
  moved folders, so renaming internal files breaks re-identification. This is now a per-type
  permission rather than a global rule: `capabilities.renamesFiles`, enforced in **two** places —
  preflight refuses a file operation from a type that has not declared it, and the executor refuses
  it again, so no path in can get past both. **Audiobooks will never declare it**, and two tests
  pin that: one at preflight, one that walks a whole audiobook scan and shows it produces no file
  item even when the caller claims otherwise. Movies declares it for one purpose only (below); TV
  and Music declare it because their items *are* files
- **System files are the one exception, and the only thing the app deletes.** "Clean up system files" removes
  what an OS leaves in folders (`src/main/os-junk.js` is the one list), inside book folders too. It takes only
  what it listed, by a token and never by a path from the window, and looks at each file again first. A `._` file
  has to say it is AppleDouble, or be empty. Artwork, `.nfo` and subtitles are never on that list
- **The album art report only reads.** `media/music/art.js` says which albums have art inside every track, in an
  image file, or neither, and how large. Only images named like a cover are judged; any other may be a scan of
  the booklet. Nothing acts on it yet: see TODO. A type has such a report if it declares `surveyArt`
- **Dry run first** — always show the full proposed change list before any fs operation
- **Removing a library never touches disk** — it forgets the library and its scans. `moves.log`
  stays next to the library, so past moves survive the removal and can still be undone
- **Moves log** — `moves.log` (JSON, appended per batch) is written next to each library after every
  run, so moves can be undone even if the app's own database is lost. The log stays authoritative
- **One thing at a time per library** — while it is being walked, a library refuses moves, undo and a
  new root; while its files are moving, it refuses a scan, a discard and removal. Other libraries
  carry on
- **Only a sure match is safe.** "Select safe fixes" takes 90% and up. An edit makes nothing surer than
  it was: unless a record was picked, one that was not safe before is marked `unconfirmed` and stays at
  50% at most, and a match accepted from an agent always is. A book found by a title search is held at 85% unless
  the folder's name is that title (`isTitled`): two volumes differ by one character. A track matched by its number to a title that
  is not its own is held at 40%
- **A bulk click takes only what its button counted.** `items:action-counts` answers `sets`, a hash per
  button of the items *and where each would go*, and the click gives it back as `expected`. If that is no
  longer the set, nothing is taken; with `orFewer`, which the window uses, it takes those that were
  counted and still go to the same place. Agents and lookups change the list under the pointer, and
  a count that is recomputed on click would approve what nobody saw
- **Only a library's newest scan can be changed.** An agent may have scanned it again while somebody was
  looking at the last one, so approving, editing or moving from an older scan is refused in words
- **Quitting never cuts a single move short** — `disk-work.js` knows what is running and
  `quit-guard.js` asks: finish, stop after the current one, or stay
- **NAS access** — assumes the library path is locally mounted; no SFTP layer
- **Theme** — `system` | `light` | `dark`, in global settings. `system` is stored as `system`, so
  the app keeps following the OS. `src/shared/theme.mjs` is the one place the two background
  colours live, because the main process has to hand one to the `BrowserWindow` before there is a
  renderer to ask

## TV: target directory structure

```
Show Name (Year)/
  Season 01/
    Show Name - S01E01 - Episode Title.mkv
    Show Name - S01E02-E03 - Two Parter.mkv    ← one file, two episodes
  Season 00/                                    ← specials
```

An **episode is a file**, not a folder — the one place this app's shape differs most from the
others. The show and season folders are path roles, and an episode's own move corrects them: moving
every episode of `Last of Us/season 01/` into `The Last of Us/Season 01/` renames both folders as a
side effect, and the executor prunes the emptied ones. Rules:

- **The year is on the show's folder and nowhere below it** (the first preset). Where TMDB has no year the
  folder keeps the one it states (`yearInFolder`), and an issue is worded from the folder that is proposed:
  compared with the bare name, every folder that has its year would be reported as wrong
- **The show comes from the folder, not the file.** A scene release abbreviates it to
  `Star.Trek.SNW` where the folder spells it out
- **The season comes from the file's name where it has one, the folder otherwise** — `03.mkv` in
  `Season 02` is placed, and `S03E01.mkv` in `Season 02` is believed over its folder
- **Anything that cannot be placed is reported, never guessed.** An episode filed as the wrong
  episode is worse than one left alone
- **A number standing alone is placed by the folder it is in** (`number.js`): `Season 2/01.mkv` was once
  offered as S01E01. One that could be read two ways is `episode_in_doubt`
- **What a show's folder says in brackets** — a year, a country, an id — chooses between shows of one name
  (`show-name.js`)
- **An episode in several files** keeps its part number (`parts.js`), or the second half would look like a
  copy of the first
- **`neverBulk`** — specials, multi-episode files, episodes in parts and anything in doubt are approvable
  one at a time and never swept up by a bulk action. A file holding two episodes cannot be renamed for one
  without losing the other
- **`parent_item_id` is unused.** The hierarchy is the path roles; show and season rows would be
  items that never move

## Music: target directory structure

```
Album Artist/
  1969 - Album Name/
    01 - Track Title.flac
    2-04 - Track Title.flac            ← a record with more than one disc
  Various Artists/
    1997 - Compilation [Deluxe]/
```

A **track is a file**, as an episode is. The artist and album folders are path roles and a track's
own move corrects them; the executor prunes the ones it empties. A multi-disc set's `CD2` folder is
deliberately *not* a role — both media servers read "2-04" out of one album folder, so the disc
travels in the file name and the disc folder is flattened away by the move.

What makes this type different from every other one here is **where the truth lives**. An audiobook
folder's name is the only signal there is. A track carries its artist, album, number and title
inside the file, written there once by whatever ripped the disc and untouched by the twenty years of
copying between drives that mangled the path. So:

- **Tags first, the provider second.** A track that knows its album, its artist, its number and its
  title needs nothing from anybody — and that is the only reason a library of eighteen thousand
  tracks ever finishes, since one request a second would be five hours
- **Tags are read during the scan**, not after it. `classifyAll` is awaited and reports progress for
  exactly this reason; eight reads are in flight at a time (`src/main/pool.js`). That has nothing
  to do with a provider's rate limit, which each provider client sets for itself and which is
  properly one request at a time
- **Classification is an album-level question wearing a track's clothes.** Whether a record is a
  compilation, a box set or a live album is invisible in one track and obvious in twenty of them
  agreeing or disagreeing about who they are by, so tracks are grouped by the folder they share
  before any of them is labelled. That grouping is also what makes one lookup do for a whole record
- **Nothing is guessed that would file a track as another track.** A number places a track, and the
  file's own title is then held against the record's (`title.js`): if it is another song's the match is
  shown and never safe. A title finds a track by itself only when nothing numbered it at all, and then
  only against a record already identified
- **What is true of an album is decided once for the album.** Which pressing it is (`pressing.js`, and
  `own-pressing.js` for one it already has), what its folder is called (`album-folder.js`) and who it is by
  (`credits.js`). Asked track by track, the answers differ and the move splits the album in two
- **A dumping ground is not an album** (`loose.js`). Files of several albums in `Unsorted/` each go by
  their own tags. Any other folder of several albums may be somebody's own selection and stays whole
- **`neverBulk`** — `untagged`, `box_set`, `artist_in_doubt` and `album_in_doubt`. An untagged track is
  placed from its path alone, and a box set's disc folders are a shape somebody chose on purpose

Classifications: `clean`, `unnumbered`, `no_album_folder`, `untagged`, `box_set`, `multi_disc`,
`various_artists`, `live`, `remaster`.

## MusicBrainz API

Base URL: `https://musicbrainz.org/ws/2`, no key — but a **contactable `User-Agent` is required by
their policy** and `src/main/http.js` sends one. Rate-limited to one request a second; exceeding it
gets a client blocked.

- `GET /release/?query=release:"…" AND artist:"…"&fmt=json&limit=100` — the search. Every pressing of a
  record scores the same, so many are asked for and `pressing.js` picks by what the files say. The query
  is Lucene, so a quote inside an album name is escaped before it can end a term and turn the rest into
  syntax
- `GET /release/{mbid}?inc=recordings+artist-credits+release-groups` — the track list, which a
  search result does not carry. If it cannot be fetched the lookup has failed: a record without its
  tracks is never cached as an answer. Resolved once per record and cached, so a hundred-track box set is
  one search and one lookup rather than two hundred of either
- A MusicBrainz release id written into the file by Picard skips the search entirely
- Cover art comes from `https://coverartarchive.org/release/{mbid}/front-250`, which is derivable
  from the id and costs no request

## File operations

Whether an item is a folder or a file is the media type's answer. An audiobook and a film are
folders; an episode and a track are files, and moving one renames it.

- **Opt-in per library.** `foldFlatFiles` on a movie library is off by default. Off, a loose film is
  reported in the scan's skipped list and left alone; on, it becomes an item with `kind: 'file'`,
  classified `no_folder`, proposing `Title (Year)/Title (Year).mkv`
- **A film's files follow its folder** if the library turns on `renameFiles` (`media/movies/versions.js`), off by
  default. The folder stays the item: `item.films` is what the scan found in it, `diff.files` the renames,
  and an approval is of both. Files that cannot be told apart keep their names (`files_unclear`)
- **Cuts of one film share a folder** with `cutsTogether` on top of that. The first makes the folder and what
  is in the others is moved into it; preflight refuses a file both have. In `moves.log` they are one `group`
  each, with no entry for a folder that was not renamed itself, and undo takes them out before the folder goes back
- **What is beside the files follows them** (`followers.js`), where items are files and the type declares `follow`:
  an album's cover and `.cue`, a show's `tvshow.nfo`, `Subs/`. Only out of a folder that everything the scan
  knows of is leaving, only where it is plain where to, and never over anything. Not out of a dumping ground
  (`dump.js`), nor from above an album where that is not the artist's own folder. `planExtras` is shown in the
  confirm dialog and `executeProposals` takes along nothing that was not in it. Each is an entry of its own in
  `moves.log`, moved last, and only once all it follows has landed
- **Sidecars move as one operation.** A film's subtitles, `.nfo`, artwork and chapter files share
  its name and are renamed with it. `src/shared/sidecars.mjs` holds that rule — shared with the
  renderer, so the review screen cannot promise a rename the executor will not perform. If any
  rename in the set fails, the ones that landed are put back: a film renamed without its subtitles
  is worse than one left alone, because the server matched them by name
- **Preflight checks a file move** for the type's permission, the source still being a file, the
  extension surviving, every destination in the set being free, and no rename across a filesystem
  boundary (`rename(2)` cannot). It deliberately does *not* apply the "would nest inside another
  item" rule that folders get — for a file, landing inside the item folder is the point
- **The executor acts on the record, not the request.** What gets moved is the item as the scan
  stored it; preflight already refuses anything not in the scan. Otherwise a caller could ask for a
  file operation by saying `kind: 'file'` and reach a different guard from the one that approved it
- **`moves.log` entries carry `kind` and `group`.** `group` ties one item's several renames
  together so undo reverses the set or none of it. Entries written before any of this have no
  `kind` and read as `'folder'`, which is what all of them were
- **Its paths are relative to the library**, so a log outlives a remount. Undo writes `undoing`, then
  `undone` or `kept`, under the batch it reverses
- **A batch cut short by a crash is settled from the disk.** `src/main/reconcile.js` compares what was
  planned with what is there, appends what it finds and never moves anything. `reconcile` is one
  uninterrupted step and must not await; `lookAhead` reads the disk for it beforehand, at startup
  only, and is dropped if the log changed or the app moved a file meanwhile
- **Every write of a move, an undo or `moves.log` goes through `src/main/disk-writes.js`.** The sandbox
  confines a process there. A plain `fs.renameSync` in the executor would work, pass in the app, and let
  an agent out of the sandbox

## Agents

An agent reaches the running app over MCP, off by default and turned on in "Agent access…". It may look,
scan, ask the provider and suggest. **It may not approve, move, undo, edit or set anything**, and
everything below exists to keep that so.

- **What it may reach is a list.** `AGENT_OPERATIONS` in `src/agent/server.js` names the operations its
  tools are handed, and `src/main/operations/agent.js` writes each one out for the app.
  `test/agent-reach.test.js` holds the exact lists: every operation is in "may" or "may not", every file in
  `src/agent/` is accounted for, and so is what each may `require`. It fails when something is
  added and nobody thought about it. **Never loosen it to have it pass**: ask whether an agent may do that
  to a real library
- **`notForAgents`** hides a type's libraries from agents, in lists, by id, in events and in what another
  library's scan skipped. Films and television have it, for TMDB's terms. It is decided once, before an
  operation is called, so that no tool has to remember it
- **Moving is for the sandbox.** `src/agent/sandbox.js` makes a folder in the temp folder with a profile
  and libraries of its own, or opens one it made before, and refuses `/Volumes` and network paths whatever
  they are called. `createSandboxMoves` takes nothing else, known by a `WeakSet` and not by how it looks,
  and the server adds its tools only for what that made (`genuine.js`). Nothing `index.js` loads can
  reach these files
- **The way in is a socket, not a port** (a named pipe on Windows), so no web page can reach it.
  `listener.js` says nothing until it has the token, which is new at each start and, with the socket's
  address, in `agent-access.json` in `userData`, readable by this user only. The agent's client starts
  `launcher.js`, which copies bytes and may load nothing but Node's own modules. That file's path is all
  a client's settings hold, so nothing secret is in them and they outlive a restart
- **An item is named by a reference** (`refs.js`): scan, row and a hash of the scan's start and the item's
  path, checked each time. SQLite hands ids out again, and paths are cleaned before an agent sees them, so
  neither finds the item reliably. Cursors are made the same way
- **Text goes out through `shape.js` only**, and every tool names the fields it gives; a row is never spread
  into a result. Names and tags are written by strangers and may be written *for* the agent, so unseen
  characters go, lengths are capped, and library roots and keys are taken out
- **Limits** (`limits.js`) keep an agent going in circles from getting its owner blocked by a provider or
  the share read over and over. The sandbox has none

**Suggestions** are rows of their own (migration 002), on the item's row, and are copied by path to the next
scan. Moving or undoing an item settles them: only what was dismissed is kept, and follows it.

- `status` is what was decided. How one *stands* is worked out when asked, from the item as it is now
  (`suggestionState` in `filters.js`): `outdated` once the item goes elsewhere or is matched to something
  else, `waiting`, `ignored`, `done`. One that is not `open` is refused, but for
  a `done` one, where there is nothing left to do
- Accepting does what the card's own button does and is refused where that would be. A `rematch` corrects
  the match and approves nothing
- What was dismissed stays so when the same is suggested again, whatever the reason given
- An open `rematch` holds its item from bulk actions, and nothing on the agents' tab is approved in bulk:
  an agent would be choosing what one click approves
- It is accepted by its id, which is never used twice, so a click cannot land on what took its place
- **Nothing an agent does may move the list, the cursor or the focus.** It can suggest something every
  second. What is new is said beside the list and comes in when the owner asks (`useSuggestions.js`);
  otherwise a click or a key lands on another item than the one that was read

## Storage

Vocabulary: the core says **item** throughout — `session.toItem`, `ItemCard`, `metadata:item`.
Audiobook words (book, author, series, ASIN) live inside `media/audiobooks/`.

One SQLite database, `snail-wrangler.db`, in `app.getPath('userData')`, opened once in the main
process. The renderer never sees it and talks over IPC. `src/main/db/index.js` is the only place
`node:sqlite` is spoken to directly; `db/migrations/` holds the schema, versioned with
`PRAGMA user_version`, and a build refuses a database from a newer one; `db/repo/*` is one module per
table group.

A stored `diff` holds its flags and **not** both sides of its own comparison. `diffLocation` hands
back `current` and `proposed` in full because the issue rules read them to word an issue ("No year
in the folder name" rather than "Wrong year"); that happens once, as the diff is made, and nothing
reads them back — the review screen renders from the two paths and a rebuild makes a fresh diff.
Kept, they were the largest thing in the database: 14 MB on an 18,000-track library. `storedDiff`
in `src/main/structure.js` is where that is decided, for every type at once.

Paths are stored relative to `library.root_path`, so remounting the NAS elsewhere does not
invalidate a scan. `src/main/session.js` answers "which library, which scan" and translates a row
into the object shape the renderer works in.

The renderer never holds a library. It asks for a page (`items:page`), the filter counts
(`items:counts`) and the duplicate groups (`items:duplicates`), and bulk selection is one statement
(`items:approve-matching`). The filters live in `src/main/filters.js` as SQL fragments — the same
fragment answers a tab's count and its list, so the two cannot disagree. Every operation on library
state takes a library id or the id of one of its scans; the app's own settings live in
`app_setting` and per-library settings in `library.options` — which fields those are is declared by the media type,
so the Audible region and a TMDB key are rendered by the same component and neither the add flow
nor the settings screen knows what an audiobook library wants.

`src/shared/app-settings.mjs` declares each of the app's own settings with every value it may have: the settings
page is made from it, nothing else is saved, and a stored value that is not a choice reads as the default.
**What keeps files safe is not a setting.** `safeConfidence` can ask for more than 90% and never for less, which
`items.js` holds to by itself. `mediaServer` only picks the layout a new library starts with, from the
`servers` of a type's templates; an existing library is offered it and never changed.

A field the type marks `credential` is sealed with `safeStorage` on the way into the database
(`src/main/secrets.js`; stored as given where no keychain exists) and **never sent to the
renderer**. Every library that crosses IPC goes through `session.forRenderer`, which replaces the
credentials with `credentialsSet`, and a blank credential in a settings save means "keep it". One
declared `shared: '<name>'` can be held once for the app, sealed the same way in `app_setting`; a
library's own key comes first, and the shared one goes with the last library that could use it.

What the user decided about an item belongs to the item at that path and survives a rescan: hand
edits, which duplicate to keep (`keptFor`), and being ignored (`item.extra.ignored`). An ignored item
is never approved, moved or counted as work.

What the app can be asked to do is in `src/main/operations/`, one file per concern, as plain functions
that share `context.js`. `src/main/ipc.js` is only a table of channel to operation, so the window and the
agents go through the same guards. **Nothing in `operations/` may require Electron**: the headless server
runs it in plain Node. What a window provides comes in as `host`, and progress goes out as `events`. A new
operation needs its line in the table and its place in `test/agent-reach.test.js`.

Two paths that differ only in case or in how an accent is encoded can be one place on disk.
`src/main/spelling.js` is where that is asked; comparing the strings files one folder twice.

The home screen's cards come from `librariesRepo.overview` — one query per library for the newest
scan, its item count and how many of those items need attention (an issue that is not a remark, or a
move). Whether a scan is *running* is not in that query: it lives in the main process's enrichment map, because a crash
mid-scan would otherwise leave a row saying `enriching` for good.

`moves.log` is a plain append-only file next to each library and stays the authoritative, portable
undo record: it survives losing the database, or the app. The `move` / `move_batch` tables mirror it
for the History screen.

Two one-time migrations run at startup, both copy-only: `user-data-migration.js` brings an
`abs-organizer` install's files into the renamed userData directory, and `db/import-json.js` folds
`settings.json`, `session.json` and `metadata-cache.json` into the database and renames them
`*.migrated`.

Renaming the app orphaned the old `abs-organizer` userData directory, so `user-data-migration.js`
copies an old install's `settings.json`, `session.json` and `metadata-cache.json` across on first
launch. It copies; it never moves or deletes.

## Repo

https://github.com/SnailEngineering/snail-wrangler
License: MIT
