# Snail Wrangler — plan of record

Expanding `abs-organizer` from a single-purpose AudioBookshelf tool into **Snail Wrangler**, a
multi-library media organizer covering Audiobooks, Movies, TV shows and Music.

Phases 0–9 and the drag-a-folder partial scan have shipped, and their write-ups have been taken out
of this file; `git log` is the record of how each one landed. What is left is the pre-release review
below and Phase 10. The suite stands at 1,641 tests, none failing, and every item here should leave it
green. Read **Decisions** and **Things that are easy to break** first: they are the load-bearing
choices and the facts a change is most likely to undo without noticing.

---

## Decisions locked in

| Question | Decision | Consequence |
|---|---|---|
| Name | **Snail Wrangler** | `package.json` name/productName/appId, CLAUDE.md, README, userData dir migration |
| Tagline | "A calmer home lab starts here" (from the mock) | Home screen copy |
| Storage | **SQLite** via Node's built-in `node:sqlite` | Requires Electron ≥ 40; no native modules |
| Electron | **33 → 44** (44.12, Node 24.23.0) | Verified: `node:sqlite` present, FTS5 + json1 compiled in |
| Renaming files | **Yes, per media type** — TV and Music need it; the mocks already show it | Becomes a declared capability, not a global rule |
| Movies/TV target layout | One organizer, Plex/Jellyfin conventions, selectable per library | Needs the path-template engine |
| Second media type | **Movies** (folder-per-movie) — keeps the folder-only invariant while the plugin seam is proven | Flat-file movies wait for Phase 7 |
| Metadata cache keys | Namespaced by provider | Fixes the `abbey road\|the beatles` collision before it can happen |

### Verified facts (don't re-litigate these)

- Electron 44.12 ships Node 24.23.0 and `require('node:sqlite')` works inside it — probed directly.
- `json_extract` and FTS5 are both compiled into that build.
- No native module, no `electron-rebuild`, no prebuilt download step. `git clone && npm install
  && npm start` stays true, which was a hard requirement.
- `node:sqlite` is still flagged **experimental** upstream: it emits a stability warning and the
  API could shift. Mitigation is the single `db/index.js` wrapper — if it ever breaks, swapping in
  `better-sqlite3` touches one file (at the cost of a native build step).
- `session.webRequest.onHeadersReceived` **does** fire for `file://` loads in Electron 44, and the
  CSP it sets is enforced there — probed in Dec 2026 with a page whose inline script the header
  blocked. So the header policy is what governs the packaged app. It lives in `src/shared/csp.mjs`,
  and the build writes the same policy into `dist/index.html`'s `<meta>`, so the two agree.
- Measured baselines, for noticing a regression: 1,097 real audiobooks — counts 10 ms, page 5 ms,
  duplicates 14 ms, one home card 10.6 ms. A generated 18,000-track music library — scan 2.1 s,
  enrichment 0.5 s, counts 32 ms, page 1–3 ms, duplicates 75 ms, search 44 ms, 25.0 MB per scan.

---

## Why a database

The app used to keep three JSON files plus `moves.log`, and each broke once there was more than one
library: `session.json` was rewritten whole on every flush, held one library and one scan, made the
renderer hold the entire library to count anything, and shared one cache key space across providers.
`snail-wrangler.db` (WAL, opened once in the main process) replaced them. **`moves.log` stays where it
is** — next to each library, append-only, and authoritative. The `move` / `move_batch` tables only
mirror it for the History screen.

---

## Things that are easy to break

Facts that were learned the hard way during Phases 0–9 and that CLAUDE.md does not already spell
out. Each was a bug or a deliberate deviation once; a refactor that "simplifies" one of these will
quietly bring the bug back.

- **`toItem` lets `extra` fill in what the name left unsaid** (`src/main/session.js`). An episode
  called `03.mkv` takes its season from the `Season 02` folder, and a track called `04.flac` takes
  almost everything from its tags; rebuilt from the name alone, the edit drawer re-proposed them
  into the wrong place. Neither the name nor `extra` may overwrite the core's own fields — `kind`
  decides which preflight guard applies.
- **Music's track pattern is `{{disc}-}{track:02}{ - {title}}`**, not `{disc?}{track:02} - {title}`.
  `{disc?}` drops its whole *segment*, and here the segment is the filename, so a single-disc album
  would have proposed no name at all. Same reason audiobooks write `{position:02 - }{title}`: the
  separator belongs to the number, or a standalone book is left with a stranded `" - "`.
- **Layout presets put their punctuation inside the braces** — `{title}{ ({year})}` — so a film
  with no year gets no stranded `()`. Every movie preset carries the edition, because two cuts of one
  film would otherwise propose one folder and preflight would refuse the pair.
- **The userData migration marker is a file, not a database row.** The `abs-organizer` copy has to
  happen before the database is opened, so its marker cannot live inside it. The JSON import's
  marker, by contrast, is an `app_setting` row written in the same transaction as the imported rows.
  Both copy; neither ever moves or deletes.
- **Partial scan scoping** (`library:scan-folder`): the scope is always the *top-level* folder the
  drop is in, never anything narrower, or one disc of an album gets classified as the whole album.
  The result is still a whole scan — rows outside the scope, and their skipped entries, are copied
  with proposals, approvals and hand edits intact. Classification runs over the whole library
  unless the type declares `classifiesLocally` (only music), and an outside item whose verdict
  changes, or that the last scan never finished, is proposed again. Every refusal (outside the
  library, the root itself, a hidden folder, a loose file, no full scan yet) happens *before* any
  running lookup is stopped.
- **One SQL fragment per filter answers both the tab's count and its list.** `test/filters.test.js`
  keeps the old JS predicates and asserts the SQL still agrees with them.
- **Preflight throws without the type's `looksLikeItemFolder`** rather than defaulting it — the
  default would quietly pass the one check that stops a book landing inside another book.
- **`src/shared/sidecars.mjs` uses no `node:path`** and takes the separator from the path it is
  given, because the renderer imports it too and must not promise a rename the executor won't do.
- **Movie folder-name heuristics:** a four-digit number is a year only inside film history (1888 to
  a few years out), which is what tells "Blade Runner 2049" from "Inception 2010". A trailing
  `-CAPS` is a release group only with no year to split on, in capitals, with more than one word
  surviving it — "Alien - Covenant", "Spider-Man" and "X-MEN" all have the shape of "x264-SPARKS".
  A year one out is a festival release, not a disagreement.
- **The release-noise and video-file rules are shared** by movies and TV (`media/release-noise.js`,
  `media/video.js`). Two copies would drift.
- **A TV show resolves once per folder name and a season's episode list once per season**, so two
  hundred episodes of one series cost two requests. `neverBulk` items are excluded from the bulk
  *counts* as well as the bulk actions, or "Select safe fixes (5)" turns out to mean three.
- **A case-only rename is not a collision.** On a case-insensitive volume both names stat as one
  entry; preflight, the executor and undo all allow it via `sameEntry`.

---

## Second review (22 Dec 2026)

Found after the pre-release review below was fully ticked. Items marked *verified* were reproduced
against temp fixtures. Work top to bottom; every bug fix lands with a regression test.

### Bugs, in order

- [x] **Sidecar matching is a bare name prefix** (`src/shared/sidecars.mjs`, `sidecarsFor` and the
      `startsWith` in `fileMoves`). *Verified:* filing `Alien.mkv` also moved `Aliens.mkv`, as
      `Alien (1979)s.mkv`. Same for `S01E1`/`S01E10` and `Track 1`/`Track 10`. A companion must
      never be another primary media file, nor belong to a longer-named one beside it.
- [x] **A rescan inflates confidence** (`src/main/ipc.js`, `matchScore = cached ? 1 : 0`).
      *Verified:* a 0.55 match came back as 0.95 and was counted by "Select safe fixes". Carry the
      original score with the carried metadata.
- [x] **Scanning an unmounted or unreadable root stores an empty scan.** *Verified:* the library
      reads "Clean" with 0 items and its approvals are gone. Refuse before anything is stored, and
      treat a root that fails during the walk the same way.
- [x] **`moves.log` holds absolute paths**, so undo refuses everything once the mount path changes.
      *Verified.* Write library-relative paths; keep reading every older log format. Fixed with it:
      lines appended after a legacy JSON-array log made the whole file unreadable, and an append
      after a torn line lost the first new event.
- [x] **A folder of loose films with no subfolders is detected as one film**
      (`src/main/media/movies/detect.js`). *Verified* with `Action/` holding Heat and Ronin. Real
      multi-part films (cd1/cd2, part 1/part 2) must stay one item.
- [x] **A case-only change to a parent folder reports `moved` and does nothing** on a
      case-insensitive volume. *Verified* on APFS with `brandon sanderson/Book`. Undo has to work too.
- [x] **`src/main/http.js`: a response dropped mid-body never settles, and a multi-byte character
      split across chunks is corrupted.** Both *verified*.
- [x] **Enrichment and scan progress is not filtered by library** in `App.jsx`: another library's
      progress and "stopped early" notice show on the open one. *Verified* by injecting events.
- [x] **An exception during enrichment leaves the library "Scanning…"** with an unhandled
      rejection. *Verified* with an injected throw.
- [x] **`relocate` leaves the stored sidecar names stale**, so a second move without a rescan
      leaves subtitles behind. *Verified.*
- [x] **A name that merely starts with `..` counts as outside the library.** `isInsideRoot`
      (`src/main/paths.js`) and `relativeWithin` (`src/main/session.js`) test `startsWith('..')`, so
      a top-level `...And Justice for All.mkv` can be neither moved nor undone. Test for the `..`
      segment itself, and keep refusing real climbs.
- [x] **The parts of one film are separate items once loose films are filed**
      (`src/main/media/movies/detect.js`, `filesIn`). *Verified:* `Heat (1995) cd1.avi` and
      `Heat (1995) cd2.avi` both propose `Heat (1995)/Heat (1995).avi`. Preflight refuses the pair,
      but approving one alone files it without the other.
- [x] **Parts kept in `CD1` / `CD2` subfolders are two films** (`src/main/media/movies/detect.js`,
      `detectItem`). *Verified:* `Heat (1995)/CD1/heat.avi` beside `Heat (1995)/CD2/heat.avi` scans
      as two folder items named `CD1` and `CD2`.
- [x] **Cached Audible searches and misses ignore the region.** *Verified:* a US miss answered a UK
      library.
- [x] **A discarded scan's lookups write into the next one.** `scan.id` has no `AUTOINCREMENT`, so
      a deleted scan's id is handed out again, and a run left alive after "Discard current scan" or
      removing a library wrote into the new scan and marked it cancelled. *Verified.* Every
      unfinished run is discarded with its rows, one a rescan had already replaced included.
- [x] **An item nobody could identify reads as correct.** *Verified* in the running app: a library
      where all 12 lookups found nothing says "Clean" on the home screen. An unmatched item gets no
      issue, so `ItemCard.jsx` gives it the "Correctly filed" tick. (The "No match found" tab did
      list them, but nothing pointed there.) Say it was not identified, make those items findable,
      and do not bury a tidy library in warnings.
- [x] **A NAS's own folders are scanned as though they were the library**, for every media type
      (first filed as `@eaDir` stopping one film being one film). *Verified:* `Heat (1995)/heat.mkv`
      beside `Heat (1995)/@eaDir/heat.mkv/` gave no item, with `CD1/@eaDir/heat.avi/` offering `CD2`
      alone; `@eaDir` beside `CD1` / `CD2` split a book; and anything in `#recycle`, `#snapshot`,
      `@Recycle` or `$RECYCLE.BIN` was an item. `src/main/ignored.js` is now the one list, for the
      scan and preflight; the executor and undo still see everything. A harmless nested folder
      beside discs (`Scans/Covers/`) no longer splits a film either.
- [x] **Names that start with dots are never scanned**, folders as well as tracks
      (`src/main/scanner.js`, `audioFiles`). Every dot-leading name was skipped as hidden, so
      `...And Justice for All.flac`, and a whole album or film folder of that name, was neither listed
      nor reported. One leading dot is hidden; two or more is a title. `._` files stay ignored.
- [x] **A film beside an ordinary subfolder is reported as loose**
      (`src/main/media/movies/detect.js`, `detectItem`). *Verified:* `Heat (1995)/heat.mkv` with
      `Heat (1995)/Soundtrack/01.mp3` gives no item. Any folder that is not an extras folder by name
      makes its parent look like a shelf, even one holding no video.
      *Fixed:* a folder with its own video or disc rip is the film when its name says so (year, id,
      a file named for it, or the rip) and no folder in it holds a film. One that cannot be read or
      is too deep to see into behaves as before. Also covers `VIDEO_TS` beside `Scans`, which made
      `VIDEO_TS` the item.
- [x] **An AppleDouble file makes an author folder a book**
      (`src/main/media/audiobooks/detect.js`, `hasAudioFile`). *Verified:* `Author/._x.m4b` beside
      `Author/Book One/` and `Author/Book Two/` scans as one item, `Author`, and both books are lost
      from the list. Skip `._` files.
- [x] **A title that starts with dots is offered a new name without them** (`src/main/paths.js`,
      `sanitizeSegment`). A correct album folder `1988 - ...And Justice for All` is safe, but a name
      that opens with the title loses its dots, and an untouched folder reads as needing a rename.
      Newly reachable, because such items are now scanned. Check where the dots go for each type
      before choosing a fix; a name made only of dots must stay impossible.
      *Fixed:* dots are stripped from the assembled segment only, never from each value, so no name
      starts with a dot and a dots-only name is still impossible. The claim above that
      `1988 - ...And Justice for All` was safe was wrong: the value lost its dots wherever it sat. A
      TV or music file already named without them is not renamed; a film or folder name that opens
      with them still is, and says why.
- [x] **A duplicate already in place is stood down for the one left behind.** *Verified:* once a copy
      had been moved, the grouping suggested the other, and offered to move it onto the first. A copy
      sitting where another would go is the one kept, and while the kept copy's place is taken the
      group offers nothing.
- [x] **Undoing a batch made on another computer fails after putting the files back.** *Verified:*
      with a scan open, `history:undo` rejects with `FOREIGN KEY constraint failed`, because the
      batch is not in `move_batch`.

### UX

- [x] "Approve all visible" / "Clear visible" act on the whole filter, not what is loaded. Say so,
      with the count
- [x] The confirm dialog lists only the first 40 moves; make all of them reviewable
- [x] Undo, drawer search and apply do not catch errors and can stay busy for good
- [x] Show the library's name on the review screen; move Export and Clear out of the crowded header
- [x] An approved card's button says "Skip" in red; show it as approved, with a way to undo that
- [x] Let other libraries be used while one is being walked or having its tags read
- [x] Warn before quitting during a move or an undo

### Engineering and longer term

- [x] CI: tests and a renderer build on macOS, Windows and Linux. *Done:*
      `.github/workflows/ci.yml` runs `npm test`, the build and `npm run e2e` on all three, with a
      read-only token and SHA-pinned actions. Windows and Linux passed on the first run
      (23 Dec 2026). **The macOS jobs have not run yet**: GitHub had no macOS runner free, twice.
      The same commit passes on a Mac locally
- [x] Renderer/end-to-end coverage: scan, approve, move, undo, on temp fixtures. *Done:*
      `npm run e2e` drives the real app through its window (`e2e/`): four tests covering adding a
      library, scanning, approving, moving, undoing, and quitting during a move. Not part of
      `npm test`, so the count above does not include them. Passes on a Mac
      locally, and on GitHub's Windows and Linux runners
- [x] Reconcile moves left `planned` by a crash. *Done:* `src/main/reconcile.js` asks the disk and
      appends what it says to `moves.log`; nothing is renamed or rewritten. What the disk cannot
      settle is recorded as not known. Checked at startup, before a scan or a move, and when Move
      history opens
- [x] A crash between an undo's rename and its log line is not reconciled: the move still reads
      `moved`, and undoing it again says it is no longer there. *Done:* an undo says `undoing` of
      each move before its first rename, then `undone` or `kept`, neither of which older builds take
      for an outcome. A cut-short one is judged from the disk like a move; nothing is renamed
- [x] Reconciliation stats entries synchronously, so a very large cut-short batch on a slow share
      could pause the app. *Done:* at startup, which is where a batch that was cut short is nearly
      always found, the disk is looked at first without holding the app up. The check itself is still
      one uninterrupted step, and passes over what was seen if the log changed or anything in the app
      moved a file meanwhile. 5,000 moved files at a simulated 1 ms a lookup held the app for 0.4 s,
      down from 31 s; a real share was not measured. A scan, a move, an undo or Move history that is
      first to find such a batch still checks it in one go, with a third of the lookups there were.
      Preflight does the same for every batch, and with more of them
- [x] Settling a batch in the database searched the whole batch for every move in it, at the end of
      every move and undo as well as in reconciliation. *Verified:* it was two thirds of the 1.5 s
      above, and 18,000 moves took 18.7 s to check; without it, 1.9 s
- [x] Remember which duplicate copy was chosen. *Done:* the choice is on the kept row, is carried by
      path across rescans, moves and undo, and lapses if that copy goes or stops being the same item
- [x] Keep hand edits and the "Edited" mark across a rescan. *Done:* an edit belongs to the item at
      its path, and follows a folder renamed outside the app only when the new name states the
      edit's own id, one folder alone does, nothing unedited had it and the old path is gone
- [x] "Ignore this item", remembered across scans. *Done:* the mark is on the row, by path, follows
      moves, undo and re-casing, and waits out a discarded scan. An ignored item cannot be approved
      or moved, and only the All and Ignored tabs list it
- [x] Split `src/main/ipc.js` by concern, with no behaviour change. *Done:* the handlers are in
      `src/main/ipc/`, moved as they were; `ipc.js` builds what they share and hands it to each
- [x] One TMDB key shared by movie and TV libraries. *Done:* sealed once for the app and never sent
      to the renderer; a library's own key still comes first. Keys saved before are shared at startup
      only where they all agree

### Found by a live run (23 Dec 2026)

A throwaway library, looked up with Audible and MusicBrainz for real. Movies and TV were not tried
(they need a key), nor was a NAS.

- [x] **A MusicBrainz record was kept without its tracks** when the search worked and the track list
      did not. *Verified live.* It is a failed lookup now, and records already kept like that are
      asked for again
- [x] **Which pressing of a record was picked was chance.** Every pressing of *The Dark Side of the Moon*
      scores the same, so the first listed won: a 2011 "Experience Edition", whose year and edition then went
      in the folder name. `music/pressing.js` picks the one that fits the files and leaves the folder's name as
      it is, and `own-pressing.js` keeps an album on one. At most 200 records a scan are asked about again
- [x] **A title was cut at its first colon.** "STAR TREK: THE EUGENICS WARS, VOLUME #2" was filed as
      `STAR TREK [B002UZN2BW]`, and so would volume one be. `audiobooks/title.js` decides what is cut now. A
      folder that has the short title keeps it unless a volume number is gone, so one cut to `Star Trek`
      before this is not offered the rest. Two such folders side by side would be a sign of it
- [x] **An ASIN the region does not sell was swapped for another edition's**, at 0.95, which "Select safe
      fixes" accepted: `[B003P2WO5E]` became `[B003ZWFO7E]`. The folder keeps its own now, the rest comes from
      the match, and it is looked at one at a time. Folders renamed that way before this look right, and only
      Move history shows both

### Found by the hunt (24 Dec 2026)

Made-up libraries of all four types, moved, scanned again, undone, and killed on the way. No file was lost or
changed. All of these were seen twice unless it says otherwise, and "safe" means "Select safe fixes" takes it.

A bulk action does the wrong thing:

- [x] **A book is filed inside another,** and undo cannot put both back. *Safe.* Layout without ids, a book `One`
      and a series `One` in one batch: preflight checks the disk and the batch's sources, not its other
      destinations (`preflight.js`)
- [x] **Loose tracks of different albums in one folder become one album.** *Safe.* `Unsorted/` goes to
      `Various Artists/1999 - Unsorted/`, against each file's own tags (`summarise` in `music/classifier.js`)
- [x] **"feat." makes an artist's album a compilation.** *Safe.* Three different track artists are enough
- [x] **AC/DC becomes AC.** *Safe.* An ID3v2.3 artist is split at the slash and the first part taken (`tags.js`)
- [x] **Albums called "Vol. 1" and "Volume 4" are taken for discs.** *Safe.* The album tag should win
- [x] **`S01E01-S01E02`, `S01E03 S01E04`, `S01E07+08` and `1x03-1x04` are filed as their first episode.** *Safe*
- [x] **`1280x720` is read as season 1280.** *Safe.* `CROSS_RE` in `tv/episode.js`
- [x] **An episode in two files, cd1 and cd2,** loses its part, and the other stays as a duplicate. *Safe*
- [x] **Two shows of one name are merged:** `Ghost House (2019)` and `(2021)`, `(UK)` and `(US)`. *Safe.* The
      layout has no year, and nothing notices two shows going to one folder
- [x] **The year or id in a show's folder does not choose the show.** *Safe*
- [x] **An id in a film's folder that disagrees with the match is replaced without a word.** *Safe* on a shelf
- [x] **A MusicBrainz id in tags is believed over the album and artist tags,** where files have no titles. *Safe*
- [x] **A loose film edited by hand** loses the edit once it is filed, and is offered the old name. *Safe*
- [x] **A real title loses a word that looks like an edition:** `Extended Stay`, where there is a film "Stay". *Safe*

The rest:

- [x] **One folder is listed twice** after a scan of one folder whose name is stored decomposed, as a Mac does.
      Moving that row fails after the files have moved (`inScope` in `scans.js` compares exact strings)
- [ ] **Artwork, `.cue`, `tvshow.nfo` and `Subs/` stay behind** when an album or a show moves. Decide what goes along
- [ ] **One loose audio file beside an author's books hides them all,** and nothing says so
- [ ] **A book folder named like its series blocks the whole series** for good, and is counted as safe
- [ ] **An item inside a folder that has its right name already** is refused for good, and is counted as safe
- [ ] **Titles taken for samples or noise:** `Proof`, `The Trailer`, `Preview`; a show "Trailer Park Kids"; `Cam (2018)`
- [ ] **`CD1` and `CD2` beside an `Artwork` folder are two books,** and so are `Part One` and `Part Two`
- [x] **`S01E05 - 24 Hours.mkv` reads as episodes 5 to 24.** Never bulk
- [x] **Two shows of one name could not both be filed,** since the layout had no year. The year is on the show's
      folder by default now, as the owner wants it. Two of one name and one year are still held for a person,
      and so are any two in a library that is set to have no year
- [ ] **Try case and accents on a real NAS.** The rules for a disk where `One` and `one` are two folders are tested
      on a stubbed one only. Library roots are still compared exactly
- [ ] **A mixed folder already filed as `Various Artists/1999 - Unsorted`** by an earlier version stays there
- [ ] **An IMDb id is not used where the title search finds nothing at all**
- [ ] Small: a one-disc record kept as two is named `1-01` and then `01`; tracks whose year tags differ go to two
      folders, *safe*, seen once; a name over 255 bytes is offered again as safe, seen once; a filed loose film
      that is undone keeps a row until the next scan; a refused move leaves an empty folder; an agent is not told
      which "fixable" items no bulk action takes

### Found while building agent access (24 Dec 2026)

- [x] **Tracks of one album were duplicates of each other.** *Verified:* `idField` for music is the release,
      and grouping used it. A type now declares `dupeId`, one item's own id. Two cuts of a film are
      apart as well, and a choice of copy saved under an older key still counts
- [x] **"Select safe fixes" could give a file another song's title.** *Verified:* a track number was believed
      over the file's own title tag, and an unknown disc was taken for disc 1. A match whose title is not
      the file's is shown at 40% and never safe, in scans stored before this too
- [ ] **A selection made before this outlives it.** A match now held at 40% that an older "Select safe fixes"
      ticked stays ticked across a rescan, since its proposal has not changed. Clear and select again once,
      or drop an approval nobody gave by hand when its match stops being safe
- [ ] **Titles, small things.** "X!" and "X?" are the same, and so is a title cut short with "..." where an
      ordinary word was lost. "No. IV" and "No. 4", and "ft" and "feat." before a version, are not.
      Tens of thousands of spaces in one title take seconds
- [ ] **Two items a layout sends to one path are both offered,** and preflight refuses both: two cuts of a film
      where the layout has no edition, two discs where it has no disc. The presets all have them
- [ ] **A track matched by release id and a tagged copy without one are not grouped,** so both are offered
- [ ] **An album with no titles in its tags and a hidden first track** is numbered one song out, and is safe.
      More files in the folder than on the record would show it

- [x] **The edit drawer changed what nobody edited.** *Verified,* four ways: a picked music record's name went
      into the track title and blanked its number; any edit dropped a film's edition known only from its folder,
      and an episode pair's second half; and an unidentified item's fields all started as the file's name.
      The drawer sends only what changed now, and typing makes nothing safe that was not
- [x] **A decision could be lost during lookups.** *Reproduced:* an edit or approval on a card just shown as looked
      up was overwritten by the batch still to be written, and an approval was lost when a scan was replaced
      before its lookups finished. Typing in the edit drawer went to the search box while a scan ran
- [ ] **Agent access has only run on macOS:** not on Windows or Linux, nor from an AppImage. The packaged launcher
      was run on its own, never against the packaged app
- [ ] **A folder re-cased by a move or undo while an item in it is still to be looked up** leaves that item pending
      until the next scan. From reading the code
- [x] **A hidden library's root reached through a link** was not known for the same folder, so a book or music
      library over it showed an agent the names of its skipped folders. *Reproduced.* The real paths are compared
- [x] **"Approve all matching" during lookups took both copies of a duplicate,** since the window hears of copies
      only once lookups end. *Reproduced,* in main too. With one destination preflight refused both; with two
      file types both were moved
- [ ] **An id typed over a safe match is not marked `unconfirmed`,** so once the item is moved and scanned again,
      with that id in its name, it counts as sure though nobody looked it up
- [ ] **An id cleared or changed and then typed back** leaves the item at 50% until its record is picked
- [ ] **A harmless edit of a book or film matched by title, or of any episode, drops it to 40-60%:** the match
      score is not used when an edited item is proposed again
- [x] **A track with no number was named with a dash in front,** and correcting only the title of an untagged track in a
      lone folder took that folder for the artist and the album: `loose/loose/- Oil.mp3`. *Reproduced,* in main too
- [ ] **A numbered track with no tags in a lone folder** may still be filed by a scan as `X/X/01 - …` when the provider
      finds nothing. From reading the code
- [ ] **A layout that gives the disc a folder of its own** loses that folder where a track has no number
- [ ] **A pair of episodes the old drawer cut to one** cannot be put back in the drawer
- [ ] Tests: typing another id over a picked record, `trackTotal` from one, a required field that began empty
- [x] **A bare number ignored its season folder.** *Verified:* `Season 2/01.mkv` was proposed as S01E01 at 90%.
      The folder decides now, in more languages than one. A number that could be read two ways is shown "In
      doubt" and taken by no bulk action, or reported. Files already moved that way state the wrong episode
      and cannot be found by a scan, only in Move history
- [x] **What was filed correctly could read as "No fix found"** for having only a remark, and counted as needing
      attention. Each type declares which of its issues are remarks
- [x] **A show can be cached without its seasons** for 90 days, when TMDB answers the search and not the request
      after it. Return the error and do not cache, as music does. About ten lines in `tmdb-tv.js`
- [x] **An episode in a season TMDB does not have loses the title in its own name,** and is safe; so does one
      matched during an outage before this, for good. Keep the title, and ask again where it is empty
- [ ] **A season half filed and scanned again** leaves the rest unidentified: `S02Exx` beside them is no evidence yet
- [x] **`S01E05-E44` reads as correct** though there is no episode 44: only the first number is checked
- [ ] **A season folder at the library's root,** `Staffel 2` or `S2`, is read as the show as well
- [x] **Titles in other alphabets compare as equal** for films, television and music: `compact()` in `match.js`
      drops every letter that is not Latin, so a wrong folder passes as correct. Audiobooks have their own
      `key` in `title.js`. Match scores rest on `compact()` too, so it needs a change of its own
- [x] **"Approve all matching" took offers where only the wording of a title differs.** Films leave those out now,
      as audiobooks do and as both tabs say. Television and music promise nothing, and a title there is part of
      a file's name, so they are left as they are
- [ ] **A series spelt two ways** can re-case its folder on every scan, as an author's could
- [ ] **A season TMDB did not have** is remembered as missing for 90 days, and numbers counted through a show go by
      the season lengths it had when it was cached
- [ ] **One file's album artist names a whole album** where no other file has one
- [x] **An ASIN that is found is believed, whatever the folder is called.** *Verified:* a folder with another
      book's ASIN is offered that book's author and title at 100%, and is safe. Flag it and hold it from bulk
      where the two titles have next to nothing in common: below 0.2, and neither begins the other, a trial
      held no right book of 20,000 made up and 74% of the wrong ones. Try it on real folder names first
- [x] **An album is split where only some of its files are fully tagged,** or where one has a track the release
      does not: those have no year from anywhere, and go to `X/` beside `1973 - X/`, safe at 90%
- [x] **Files numbered straight through two discs** are not placed on a record of two
- [ ] **An album put off to the next scan** can be approved by hand, or by "Approve all matching", while its files
      disagree about the pressing. "Select safe fixes" passes over it
- [x] **One author spelt two ways re-cases the shared folder on every scan:** "Ann Author" and "ann author"
- [ ] **Undoing past a rescan leaves a row for a folder that is gone,** where a loose film had been given one
- [ ] The summary offers no Undo when the only film in a batch was parted from its files. Move history does

- [ ] **TMDB is not credited.** Its terms ask for its name and "This product uses the TMDB API but is not
      endorsed or certified by TMDB". Neither the app nor the README has it
- [ ] **TMDB records can be kept too long.** Its terms allow six months. An entry is refreshed after 90 days,
      but only when it is asked for again, and nothing removes one that never is

### Cleaning up (25 Dec 2026)

One at a time, in this order. Nothing here is ever automatic, and an agent can do none of it.

- [x] **Files an operating system left behind:** `.DS_Store`, `Thumbs.db`, `desktop.ini`, `._*`. A screen per
      library, for every type, that counts them, lists every one and deletes those and no others once confirmed.
      They are deleted outright and not kept: nothing in them is the owner's. It looks inside book folders too,
      which is the one exception to never touching what is in one. *Done:* `os-junk.js`, `operations/clutter.js`.
      Tried on temp folders only, not yet on a NAS
- [x] **Album art, a report:** which albums have art inside every track, which have only an image file, how
      large either is, and which have neither. It reads and changes nothing. *Done:* `media/music/art.js`,
      `operations/art.js`. 500 pixels on the shorter side is what counts as good
- [ ] **Album art, acting on it.** Wait for the report's numbers from a real library. A poor image is removed only
      where every track has better art inside it, and otherwise replaced from the Cover Art Archive. Scans of
      booklets and back covers stay. What is removed goes to a folder the owner empties, since a deletion cannot be
      undone. Nothing is written into an audio file: Picard does that well

Needs the owner, so not for an unattended session: signing and notarization, anything in Phase 10
that needs another machine, media-server integration, update notices, dependency majors, releases.

---

## Pre-release review (Dec 2026)

A read of the whole app before signed installs: main process, IPC, every media type, the renderer,
the tests and the build config. Each item below was checked against the code, and the ones marked
*verified* were reproduced against a temp-directory fixture. Release-readiness gaps that belong to
packaging are folded into Phase 10 instead of being listed twice.

### Must fix before release

- [x] **[Reliability] On macOS, closing the window and reopening it from the Dock leaves an app that
      cannot scan, browse or execute.** `registerHandlers(win, db)` runs once (`src/main/index.js:145`)
      and every handler closes over that first window; `activate` creates a new one
      (`index.js:153-155`) without re-binding. After that, `win.webContents.send` in scan progress
      (`src/main/ipc.js:462`) and execute progress (`ipc.js:850`) throw "Object has been destroyed",
      and `dialog.showOpenDialog(win)` (`ipc.js:182`) has a dead parent. Execute is the worst case:
      it has already appended `planned` events to `moves.log` (`ipc.js:834`) before the first send
      throws. Fix: resolve the target window at call time (`BrowserWindow.fromWebContents(event.sender)`
      or a `currentWindow()` getter) and guard every send with `isDestroyed()`.
- [x] **[Reliability] "Cancel scan" during the walk or tag read does not cancel — it produces a
      finished-looking scan where everything unresolved reads as "no match".** *Verified.* Cancel
      sets the placeholder run's flag and the provider's module-wide `_cancelled`
      (`ipc.js:617-627`), but `startScan` never checks `cancelled()` after `classifyAll`
      (`ipc.js:498-595`): it stores the scan and starts a fresh run with `cancelled: false`. Every
      `identify` then returns `{ metadata: null, error: null }` at once (`audnexus.js:96`, and the
      same line in `tmdb.js`, `tmdb-tv.js`, `musicbrainz.js`), so items are written as
      `pending: false` with no metadata and often no issue, and the scan is `done`, not
      `cancelled`. For music, a cancelled tag read also drops the unread tail (`pool.js`), so the
      stored scan silently holds part of the library. Fix: check `cancelled()` after the walk and
      after `classifyAll`; on cancel, either discard the scan or store it `cancelled` with every
      unvisited item left `pending`.
- [x] **[Reliability] Cancelling one library's lookups silently ruins another library's of the
      same type.** The `_cancelled` flag is per provider module, not per run, so cancelling
      audiobook library A while audiobook library B is enriching turns the rest of B into
      unmatched, un-flagged items and marks B `done` — which contradicts the "another library's
      scan is none of this one's business" comment at `ipc.js:434`. Fix: pass the run's own
      `isCancelled` into `identify` instead of a module flag, and keep the module flag only for
      aborting the request in flight.
- [x] **[Security/UX] Dropping a file or folder anywhere except the review list navigates the
      packaged app's window to it.** `will-navigate` allows any `file://` URL in production
      (`index.js:96-99`), and only `LibraryView` handles drops (`LibraryView.jsx:273-306`; even
      there, not while `scanning`). Dropping a folder on the home or settings screen replaces the
      app with a directory listing and no way back; dropping an `.html` file loads it **with the
      preload attached**, so it gets the whole `window.electron` bridge — execute, undo, update a
      library's root. Fix: allow navigation only to the exact `dist/index.html` URL, and add a
      document-level `dragover`/`drop` `preventDefault` in the renderer. *(The renderer half was
      already in `src/renderer/index.jsx` from the partial-scan commit; the main-process half is now
      `src/main/navigation.js`, which also stops a prefix match letting `localhost:51730` in dev.)*
- [x] **[Reliability] Undo refuses to reverse a case-only rename.** *Verified* on APFS:
      `brandon sanderson` → `Brandon Sanderson` moves, and its undo plan says "original location
      is occupied". `checkOne` uses a bare `fs.existsSync(undoTo)` (`src/main/history.js:43`) where
      preflight and the executor already use `sameEntry`. Fixing capitalisation is the commonest
      thing this tool does, so it is the commonest thing to want to undo. Fix: the same
      `existsSync && !sameEntry` test, plus a test beside the executor's.
- [x] **[Security/Release] Ship on patched dependencies.** The lockfile pins Electron **44.0.0**,
      which has a high advisory (compromised eMudhra intermediates, fixed in 44.9.1) and several
      moderate ones; 44.12 is current. `music-metadata` 11.15.0 has four DoS advisories (memory
      exhaustion and a parser loop, fixed in 11.16.0) — and it parses every file in a music
      library, in the main process. `npm audit` also flags vite 6.4.3 (dev server) and
      `concurrently`'s `shell-quote`, which only matter to developers but are one `npm audit fix`
      away. Fix: bump all of them and re-run the suite before the first signed build.
      *(Done within each major: Electron 44.12.0 (Node 24.23.0, `node:sqlite` with FTS5 and json1
      re-probed), music-metadata 11.16.1 (its dynamic `import()` re-checked inside Electron), vite
      6.4.6, concurrently 9.2.5, plus `npm audit fix`. Seven advisories remain, all in `minimatch`
      and `tar` under `electron-builder`; they are build-time only and clearing them needs
      `npm audit fix --force`, which changes electron-builder's major. Revisit with Phase 10's dist
      work.)*

### Should fix

- [x] **[Reliability] A scan interrupted by quitting shows a progress bar forever.** Quitting during
      a first scan's lookups — which take tens of minutes — leaves the scan row `enriching`.
      `scanSummary` reports that as `enriching: true` (`src/main/session.js:238`), so the review
      screen shows "Looking up metadata — 0 of N" with a "Stop looking up" button that has no run
      to stop (`LibraryView.jsx:361-372`), and never offers "Finish the lookups". Fix: at startup,
      mark any `scanning`/`enriching` scan `cancelled`, which the existing notice already handles.
- [x] **[Reliability] Carried approvals are not re-checked against the proposal the user saw.**
      `carryApprovals` matches on `rel_path` alone (`src/main/db/repo/items.js:396-405`), and
      preflight's "proposal changed since scan" compares the database with itself — the renderer
      sends what `items:approved` just read. So approve, change the layout, rescan, and the new
      proposal is approved without being looked at. The confirm dialog does list the moves, but
      the comment at `ipc.js:572-574` promises more than the code does. Fix: carry an approval only
      where `proposed_rel_path` is unchanged (one more condition in the subquery).
      *(Not in the subquery: the new scan has no proposals yet when approvals are carried. Each
      approval is instead revoked as enrichment writes a proposal that differs from the one
      approved.)*
- [x] **[Reliability] Execute and undo never yield the main thread.** Every rename is synchronous
      (`executor.js:142-245`, `history.js:119-147`) and `await executor.move()` resolves as a
      microtask, so a batch of hundreds of moves on a NAS holds the browser process for its whole
      length: the window stops responding and the progress bar has nothing to paint with. Fix:
      `await new Promise(setImmediate)` between moves (or move to `fs.promises`), and give undo a
      progress event too.
- [x] **[Reliability] The rate limiter lets concurrent callers through together.** *Verified:* four
      simultaneous callers of `rateLimiter(1000)` fire at 1, 1001, 1001, 1001 ms
      (`src/main/http.js:65-72`) — each computes its wait from the same `last`. Concurrency happens:
      an edit-drawer search during enrichment, or `refreshStale` running behind a new scan. For
      MusicBrainz, exceeding one a second is how a client gets blocked. Fix: chain the throttle on a
      promise so callers queue, and retry once on 429/503 honouring `Retry-After` instead of
      recording "HTTP 503" as a lookup failure.
- [x] **[Reliability] Stale cache entries are only ever refreshed for audiobooks.** The stale set is
      keyed on `enriched.metadata?.asin` (`ipc.js:330`), so a TMDB, TMDB TV or MusicBrainz entry
      past 90 days is served stale on every scan and `refreshById` — which all four types
      implement — is never called for it. Fix: key on `type.externalIdOf(enriched.metadata)`.
      *(Done, which fixes movies. TV and music are a separate gap, added under Nice to have: they
      never report a hit as stale at all, and their `externalIdOf` is an episode or track id while
      `refreshById` takes a show or release id.)*
- [x] **[Reliability] The journal can lose a whole undo, and a failed append can abort a batch.**
      `executeUndo` writes every `undone` event once, at the end (`history.js:145`), so a crash
      or a dropped NAS mid-undo leaves reversed folders the log still calls `moved`. In the
      executor, a `record()` that throws inside a `catch` (`executor.js:166-168`) escapes `move()`
      and rejects the whole `proposals:execute`, skipping the scan relocation and the DB mirror
      (`ipc.js:870-890`) for moves that did land. Fix: append per operation in undo, and catch
      journal failures in the executor and report them as the move's result.
- [x] **[Reliability] `sameEntry` trusts the inode alone.** It is the only thing standing between a
      rename and an existing file it would overwrite (POSIX `rename(2)` replaces a file silently),
      yet it answers "same" for any two paths with equal `ino`/`dev` (`src/main/preflight.js:45-53`)
      — hard links, and any filesystem that reports `ino` 0 (possible over SMB on Windows; not
      verified). Fix: accept it only when the two paths differ by case alone, and treat `ino === 0`
      as unknown.
- [x] **[Reliability/Release] No single-instance lock, and no handling of a database that will not
      open.** Two instances share the database and can run two executes over one library.
      `open(dbPath)` throwing (corrupt file, full disk) rejects `whenReady` and leaves a Dock icon
      with no window (`index.js:115-125`). `migrate` also proceeds happily on a database from a
      *newer* build (`db/migrations/index.js:17`). Fix: `app.requestSingleInstanceLock()` and focus
      the existing window; wrap startup in `dialog.showErrorBox`; refuse a `user_version` above
      `MIGRATIONS.length`.
- [x] **[UX] Errors arrive wrapped in Electron's IPC prefix.** "Error invoking remote method
      'library:scan': Error: …" is shown as-is on the home screen (`App.jsx:106`), after execute
      (`App.jsx:204`) and in library settings; only the partial scan strips it (`App.jsx:126`).
      Changing a root to one that already has a library of that type surfaces a raw
      "UNIQUE constraint failed" (`LibrarySettings.jsx:46`). Fix: unwrap once in the preload, and
      have `libraries:update` reuse `inspectRoot` and say "That folder is already X".
- [x] **[UX] What a scan skipped is counted but never shown.** The header says "12 folders skipped"
      (`LibraryView.jsx:329`) and nothing lists them, though `describeScan` sends every path and
      reason. That list is where CLAUDE.md says loose films, unplaceable episodes, unreadable
      folders and over-deep nesting are "reported". Fix: make the count a link to a simple list,
      and say "folders and files", since many of them are files.
- [x] **[UX] Wording that still assumes folders or audiobooks.** The confirm dialog says "Move N
      folders?" and "renames and relocates folders" for episodes and tracks
      (`ConfirmMoves.jsx:44,49,88`); the executing screen says "Moving folders…" (`App.jsx:277`);
      the search box says "Search title, author, path…" (`LibraryView.jsx:339`); the plan export's
      columns are `author, series, position, asin` for every type (`ipc.js:931-942`). Fix: take
      the noun from `type.unit`/`capabilities.moves`, the placeholder from `searchFields`, and the
      CSV columns from the type's `editFields`.

### Nice to have

- [x] **[Reliability] TV and music cache entries never go stale.** `tmdb-tv.js` and
      `musicbrainz.js` serve a cached hit without passing on its `stale` flag, so a show's or
      record's metadata is never refreshed however old it is. Wiring it in needs the id that was
      cached (show id, release id) rather than `externalIdOf`, which is the episode's or track's:
      have `identify` return the id to refresh alongside `stale`.
- [x] **[UX/Reliability] Emptied folders survive a move when the OS has left junk in them.**
      `pruneEmptyAncestors` needs `readdirSync(dir).length === 0` (`executor.js:183`), so a folder
      holding only `.DS_Store`, `._*`, `Thumbs.db` or `desktop.ini` — routine on a NAS browsed from a
      Mac — is left behind. It also climbs only two levels, so a track moved out of
      `Artist/Album/CD1/` leaves an empty `Artist/`. Fix: ignore that junk list when deciding
      "empty", and prune up to the type's role depth.
- [x] **[Reliability] `cache:stats` and `cache:clear` throw `ReferenceError: PROVIDER is not
      defined`** for a library id that no longer exists (`ipc.js:956`). *Verified.* Fix: return
      empty stats.
- [x] **[Security] The IPC surface trusts the renderer more than it needs to.** `libraries:update`
      writes `rootPath` and even `mediaType` with no main-side check (`ipc.js:91-102`,
      `db/repo/libraries.js:50-56`); `libraries:ensure` creates a library without `inspectRoot` and
      nothing in the renderer calls it (`preload.js:36`). Fix: drop `ensure` from the bridge,
      refuse `mediaType` in a patch, and re-inspect a changed root in the handler.
- [x] **[Security] API keys are stored in plain text and sent to the renderer.** The TMDB key lives
      in `library.options` and rides along in every home card (`session.js:48-58`). Fix: encrypt
      with `safeStorage` and send the renderer only whether a key is set.
- [x] **[Security] Plan export is open to CSV formula injection.** A folder name or provider title
      starting with `=`, `+`, `-` or `@` becomes a formula when the CSV is opened in a spreadsheet
      (`ipc.js:926-929`). Fix: prefix those cells with `'`. Also drop the leading `#` comment line,
      which spreadsheets read as the first data row.
- [x] **[Security] Tidy the CSP.** The header policy is the one enforced (see Verified facts), but
      `index.html`'s `<meta>` still allows `'unsafe-inline'` scripts and any `https:` image. Make
      them say the same thing so nobody relies on the weaker one.
- [x] **[Reliability] Preflight does not check name length.** A long title plus subtitle and ASIN
      can pass 255 bytes and fail with `ENAMETOOLONG` mid-batch. Fix: check every proposed segment's
      UTF-8 byte length in preflight.
- [x] **[Reliability] A custom layout can render without the item's own folder.** `validate` checks
      the last segment *has* a token, not that it can be non-empty (`templates.js:141-170`), so
      `{author}/{asin}` proposes a book with no ASIN as its author folder. Preflight usually refuses
      it as "destination already exists", but not always. Fix: refuse a proposal whose segment count
      is short of the pattern's non-optional segments.
- [x] **[UX] History says how many, never what.** A batch row is counts only
      (`HistoryView.jsx:56-77`), and a partial undo says "Reverted 3 of 5" with no reasons. Fix:
      expandable rows with each move's from/to, and the undo failures listed.
- [x] **[UX] The add-library flow is not a proper dialog.** No `role="dialog"`, no Escape, and a
      stray click on the backdrop throws away the whole flow (`AddLibrary.jsx:66-67`).
- [x] **[UX] Buttons that say where they don't go.** Summary's "Library config" and the review
      screen's back button ("Back to library config") both go to the home screen
      (`SummaryView.jsx:78`, `LibraryView.jsx:323`).
- [x] **[UX] The TMDB key's help text names themoviedb.org but does not link to it.** The window
      already routes `https:` links to the browser; give the setting a link.
- [x] **[Reliability] The global `concurrency` setting is stored and never read**
      (`session.js:28`). Remove it, or wire it to something, and update CLAUDE.md either way.

---

## Phase 10 — Ship

- [ ] DMG background for the new name
- [ ] Verify `git clone && npm install && npm start` on a clean machine — the whole point. The three
      known trip-ups below are handled; what is left is doing it on a machine that has never seen
      the repo:
  - [x] `vite.config.js` has `port: 5173` without `strictPort: true`. If 5173 is taken, Vite moves
        to 5174 while `wait-on` keeps waiting on 5173 — or worse, connects to whatever is there
  - [x] `engines` says `node >= 22`, but `node:sqlite` is only unflagged from 22.13, so `npm test`
        fails on an older 22. Say `>=22.13` (or `>=24`, which is what Electron runs)
  - [x] npm's install-script approvals can skip Electron's own `install.js`, which is what
        downloads the binary. Bumping Electron here left `node_modules/electron/dist` missing and
        `npm start` broken until `node node_modules/electron/install.js` was run by hand, with no
        error from `npm install`. A fresh clone hitting the same thing fails at the first step.
        Either document the approval or check for the binary in `prestart` and say what to run
- [x] Bump Electron and `music-metadata` first (see the review above) — signing a build on 44.0.0
      bakes the advisories in
- [ ] **macOS signing and notarization.** Nothing in `build` configures it yet. Add an explicit
      `build/entitlements.mac.plist` (Electron needs `allow-jit` and
      `allow-unsigned-executable-memory` under the hardened runtime), `hardenedRuntime: true`,
      `notarize` with the team id, and keep the Apple credentials in the environment, never the repo
- [ ] **Signing and the `runAsNode` fuse.** An installed app's agent launcher is the app's own binary with
      `ELECTRON_RUN_AS_NODE=1` (`agent-setup.js`), which Electron only heeds with that fuse on. It is on in
      44.12 (read with `electron-fuses`), and `build` has no `electronFuses`, so it stays so. Hardening
      guides turn it off, since with it on any program of the same user can run its own code as the signed
      app, with whatever access to the disk macOS gave that. Decide before the first signed build: keep it, and set
      `electronFuses.runAsNode: true` so that nobody turns it off unawares, or turn it off and ship the launcher
      as a program of its own. Fuses are set before signing. Then run the launcher from the signed build
- [ ] **macOS privacy prompts.** The whole app is reading `/Volumes`. The usage strings
      (network and removable volumes, Documents, Desktop, Downloads) are in `mac.extendInfo` now.
      Still to do: check on a clean Mac, with a signed build, that the prompt appears and that a
      denial gives a readable error rather than an empty scan
- [ ] **Windows signing.** Unsigned NSIS installers hit SmartScreen. Decide on a certificate (or
      Azure Trusted Signing, which electron-builder 26 supports) before the first public build
- [ ] **Linux.** Launch the AppImage on Ubuntu 24.04: its AppArmor restriction on unprivileged user
      namespaces stops many Electron AppImages at the sandbox. Decide whether to ship a `.deb` too
- [ ] **Agent access on Windows and Linux.** Its tests pass on Linux (in a container, 25 Dec 2026), and on Windows all but
      two did on GitHub, both corrected since and not run again there. No real client has been tried. On each, from a clone and installed: turn it
      on, set up a real client with what the dialog gives, scan, suggest, restart the app and connect again
  - [ ] Windows: the named pipe, that another account gets nothing from it, and that the JSON alone is
        enough to set a client up, since an installed app has no one-line command there
  - [ ] Linux: the socket's folder is `0700`, and a long profile path falls back to the temp folder
  - [ ] AppImage: the launcher found from inside the mount after the image is mounted somewhere else, with and
        without unprivileged user namespaces, which decides who adds `--no-sandbox`
- [ ] **Smoke-test the packaged build, not just the dev one.** The things only a packaged build
      exercises: the renderer's module script loading from `file://`, the header CSP, and
      `music-metadata` arriving through a dynamic `import()` from inside `app.asar`. Scan a small
      music fixture in a `--dir` build and confirm tags are read
- [x] **App menu.** With no menu set, the default one ships, including Toggle Developer Tools and a
      Reload that, after any accidental navigation, reloads the wrong page. Set a minimal menu
- [x] **Auto-update: decide, and say so.** There is none. If 0.2.0 ships without it, the README
      should say updates are manual
- [ ] Try a real drag of a folder onto the review screen in the running app — the partial scan is
      covered by the ipc and scanner tests but has never been driven by hand
- [ ] `npm run dist` for macOS / Windows / Linux under the new appId
- [ ] Bump to `0.2.0`

---

## Appendix A — Schema (migration 001)

```sql
CREATE TABLE app_setting (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL              -- JSON
);

CREATE TABLE library (
  id          INTEGER PRIMARY KEY,
  media_type  TEXT NOT NULL,       -- 'audiobooks' | 'movies' | 'tv' | 'music'
  name        TEXT NOT NULL,       -- user-facing display name
  root_path   TEXT NOT NULL,
  layout      TEXT,                -- template id or a custom pattern
  options     TEXT NOT NULL DEFAULT '{}',  -- JSON: region, credentials, per-type flags
  created_at  TEXT NOT NULL,
  archived_at TEXT
);
CREATE UNIQUE INDEX library_root ON library(root_path, media_type);

CREATE TABLE scan (
  id          INTEGER PRIMARY KEY,
  library_id  INTEGER NOT NULL REFERENCES library(id) ON DELETE CASCADE,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  status      TEXT NOT NULL,       -- scanning | enriching | done | cancelled | failed
  discovered  INTEGER NOT NULL DEFAULT 0,
  analysed    INTEGER NOT NULL DEFAULT 0,
  api_calls   INTEGER NOT NULL DEFAULT 0,
  api_errors  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX scan_library ON scan(library_id, started_at DESC);

CREATE TABLE item (
  id                INTEGER PRIMARY KEY,
  library_id        INTEGER NOT NULL REFERENCES library(id) ON DELETE CASCADE,
  scan_id           INTEGER NOT NULL REFERENCES scan(id) ON DELETE CASCADE,
  parent_item_id    INTEGER REFERENCES item(id) ON DELETE CASCADE,  -- season → show, track → album
  kind              TEXT NOT NULL,          -- 'folder' | 'file'
  rel_path          TEXT NOT NULL,          -- relative to library.root_path
  name              TEXT NOT NULL,          -- basename
  depth             INTEGER NOT NULL,
  classification    TEXT,
  external_id       TEXT,                   -- ASIN / TMDB id / MBID
  metadata          TEXT,                   -- JSON, provider-normalized
  match_score       REAL NOT NULL DEFAULT 0,
  confidence        REAL NOT NULL DEFAULT 0,
  proposed_rel_path TEXT,
  diff              TEXT,                   -- JSON
  structural        INTEGER NOT NULL DEFAULT 0,
  cosmetic          INTEGER NOT NULL DEFAULT 0,
  pending           INTEGER NOT NULL DEFAULT 1,
  approved          INTEGER NOT NULL DEFAULT 0,
  edited            INTEGER NOT NULL DEFAULT 0,
  lookup_error      TEXT,
  UNIQUE (scan_id, rel_path)
);
CREATE INDEX item_scan      ON item(scan_id);
CREATE INDEX item_pending   ON item(scan_id, pending);
CREATE INDEX item_approved  ON item(scan_id, approved);
CREATE INDEX item_external  ON item(library_id, external_id);
CREATE INDEX item_parent    ON item(parent_item_id);

CREATE TABLE issue (
  item_id  INTEGER NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  code     TEXT NOT NULL,
  severity TEXT NOT NULL,           -- info | warning | error
  label    TEXT NOT NULL,
  PRIMARY KEY (item_id, code)
) WITHOUT ROWID;
CREATE INDEX issue_code ON issue(code);

CREATE TABLE skipped (
  id       INTEGER PRIMARY KEY,
  scan_id  INTEGER NOT NULL REFERENCES scan(id) ON DELETE CASCADE,
  rel_path TEXT NOT NULL,
  reason   TEXT NOT NULL
);

CREATE TABLE metadata_cache (
  provider    TEXT NOT NULL,        -- audnexus | audible | tmdb | tvdb | musicbrainz
  key_type    TEXT NOT NULL,        -- 'id' | 'search'
  key         TEXT NOT NULL,
  payload     TEXT,                 -- JSON; NULL for a confirmed miss
  not_found   INTEGER NOT NULL DEFAULT 0,
  reason      TEXT,
  match_score REAL,
  fetched_at  TEXT NOT NULL,
  PRIMARY KEY (provider, key_type, key)
) WITHOUT ROWID;
CREATE INDEX metadata_cache_age ON metadata_cache(fetched_at);

-- Mirror of moves.log for the History screen. The log on disk stays authoritative.
CREATE TABLE move_batch (
  id         TEXT PRIMARY KEY,      -- existing batchId format
  library_id INTEGER REFERENCES library(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  reverses   TEXT
);

CREATE TABLE move (
  id         INTEGER PRIMARY KEY,
  batch_id   TEXT NOT NULL REFERENCES move_batch(id) ON DELETE CASCADE,
  from_rel   TEXT NOT NULL,
  to_rel     TEXT,
  kind       TEXT NOT NULL,         -- 'folder' | 'file'
  status     TEXT NOT NULL,         -- planned | moved | failed | skipped | undone
  reason     TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX move_batch_idx ON move(batch_id);
```

Two columns were added during Phase 1, both to keep behaviour identical rather than to add anything:

- `item.extra` (JSON) — the scan facts with no column of their own. Today that is `multiDisc` /
  `discCount` and `notInAuthorFolder`; every media type will have its own, so a generic column beats
  adding one per fact.
- `issue.ordinal` — `computeIssues` emits issues in a deliberate order (structural first, derived
  last) and the badges are rendered in that order. `PRIMARY KEY (item_id, code)` would have
  re-sorted them alphabetically on read.

Deferred to a later migration: an FTS5 `item_fts` table for search. Phase 2's `LIKE`-based query is
enough until a music library makes it slow — and Phase 9 measured it at 44 ms over 18,000 tracks,
so that is still not the case.

---

## Appendix B — Open questions

None at the moment.

Answered questions are removed once acted on. So far: the TMDB key (shared, unless
a library has its own), the repo rename (done in Phase 10), scan
retention (three per library), the add-library flow's display name (prefilled with the media
type's), and Plex vs Jellyfin (one organizer with a preset per library — a second convention is a
row in `templates`, not a second kind of library).
- [x] **Space or Enter on a focused button acted on another item,** the one with the list's cursor. *Reproduced,* in main
      too. A press on a card half out of view scrolled the list and was lost, and music covers were blocked,
      since `coverartarchive.org` was not among the image hosts. No live cover has been looked at in the window
- [x] **The list jumped back to the cursor's card** when more items loaded while scrolling with the wheel.
      *Reproduced,* from 8,846 pixels down to the top. It is scrolled to the cursor only when that has moved
- [ ] **Counts can be some seconds old while an agent goes on suggesting,** 4 to 5 at 20,000 items: counting them
      holds up the main process, so it rests in between. A bulk click takes only what was counted
- [ ] **Suggestions have not been tried with a real screen reader**
