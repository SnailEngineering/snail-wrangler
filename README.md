# Snail Wrangler

A calmer home lab starts here.

Snail Wrangler tidies self-hosted media libraries. It scans a library on your NAS, looks each item
up with the relevant metadata provider, and shows you every proposed move — cover art, current
path, proposed path, confidence — before anything is touched on disk.

Four media types ship today, all on the same machinery: Audiobooks and Movies and TV against
[Audnexus](https://api.audnex.us) (the API AudioBookshelf uses internally) and TMDB, Music against
your files' own tags first and [MusicBrainz](https://musicbrainz.org) for whatever they leave
unsaid.

## Why it exists

A library that grew over years is a museum of every tool that ever wrote to it: old Audible exports
with run-together names and an `_ep6` suffix, a flat `Books/` folder with no author subfolders,
series with no numbers, the same book in two places. Snail Wrangler finds those, proposes a
consistent layout, and lets you approve it item by item.

For audiobooks that layout is:

```
Brandon Sanderson/
  The Stormlight Archive/
    1 - The Way of Kings [B003P2WO5E]/
    2 - Words of Radiance [B00IWLBIWG]/
  Warbreaker [B003EZYDBO]/
```

Movies have the same problem in a different shape — `Inception.2010.1080p.BluRay.x264-SPARKS`, a
genre folder Plex never asked for, two cuts of one film colliding — and the same layout is:

```
Inception (2010)/
Blade Runner (1982) {edition-Final Cut}/      ← for Plex
Blade Runner (1982) - Final Cut/              ← the layout for Jellyfin and Emby
```

A movie library can also have the film files renamed to match their folders, and every cut of a film kept
in one folder. Both are off until you turn them on in the library's settings, and both can be undone.

Television is the same idea one level deeper, and the episode is a file rather than a folder:

```
The Last of Us/
  Season 01/
    The Last of Us - S01E03 - Long, Long Time.mkv
```

Music inverts the whole problem: the file already knows its artist, album, track number and title —
tags written once by whatever ripped the disc, untouched by twenty years of copying between drives
that mangled the path. So Snail Wrangler reads those tags during the scan and only asks MusicBrainz
about what they leave unsaid, which is also the only way a library of eighteen thousand tracks ever
finishes:

```
Brian Eno/
  1977 - Before and After Science/
    01 - No One Receives.flac
    02 - Backwater.flac
```

None of these layouts is fixed. They are patterns you can change in the library's settings,
previewed against real items before you save.

## Settings

**Settings** on the home screen, or Cmd/Ctrl+comma, has what holds for the whole app:

- **General**: light or dark, and which media server you use. New libraries start with the layout it reads best.
- **Libraries**: every library with its layout, a suggestion where your server reads another one better, and
  the way to its own settings.
- **Scanning and review**: how sure a match has to be for "Select safe fixes" (90% at the least), how many scans
  are kept, and when saved lookups are refreshed.
- **Accounts**: the TMDB key that movie and TV libraries share.
- **AI agents**: whether an agent may connect.
- **Storage**: how much is saved, clearing it by type, and compacting the database.

## The safety model

This tool moves folders and files inside a library you care about, so:

- **Nothing moves without a dry run.** Every proposal is shown, and every item is approved
  individually or through a filter you chose. There is no "just fix everything" button.
- **Files inside an audiobook folder are never touched.** AudioBookshelf re-identifies moved folders
  by hashing their contents; renaming what's inside breaks that. Only the folder itself moves. This
  is not a setting you can turn on for an audiobook library, and it is not a default waiting to be
  flipped — it is refused twice over, once before a batch is planned and once inside the code that
  does the renaming.
- **Undo never replaces a file either.** If something new is where a file was, that one stays where it is and you are told.
- **An album or a show takes what is beside it along.** Covers, `.cue` sheets, `tvshow.nfo` and `Subs` folders
  follow once everything else leaves their folder. They are listed before you confirm, never replace a file
  that is there, and are put back by the same undo.
- **Cleaning up is only for system files.** "Clean up system files" in a library's settings lists every
  `.DS_Store`, `Thumbs.db`, `desktop.ini` and `._` file there, and deletes those once you confirm. It is the one
  thing here that cannot be undone, and the one time a file inside an audiobook folder is touched.
- **The album art report changes nothing.** For a music library it lists which albums have good art inside every
  track, which rely on a small image file, and which have none.
- **Renaming files is opt-in, per media type.** Audiobooks never does it. Movies does it for one
  job: a film sitting loose in a library, which cannot be filed without moving the file — off until
  you switch it on, and when you do, the film's subtitles, `.nfo` and artwork are renamed with it,
  all of them or none of them, because a film renamed away from its subtitles is worse than one left
  alone. TV and Music do it because an episode and a track *are* files — moving one both files it and
  corrects the show/season or artist/album folders around it, and any folder left empty by that is
  pruned.
- **Preflight re-checks everything** immediately before executing: the source still exists, the
  destination is free, the proposal hasn't gone stale.

### How undo works

Every run writes to `moves.log`, a plain JSON file next to the library, appended to and never
rewritten in place — so a crash mid-run can't erase what already happened. It's the portable,
authoritative record of every move: what moved, from where, to where, when, and (for a file move
with sidecars) which other renames belong to it as one group. Removing a library from Snail Wrangler
only forgets its scans; `moves.log` stays on disk next to the library, so past moves can still be
undone long after the app has stopped tracking that library at all.

The History screen reads that log to undo a batch, or one grouped move, at a time. Undo puts a file
back with the rest of its group or not at all — a film is never left with its video in one place and
its subtitles in another — and if undoing a move recreates a folder the original move had emptied,
that folder comes back too.

## Running it

```
git clone https://github.com/SnailEngineering/snail-wrangler
cd snail-wrangler
npm install
npm start
```

Needs Node 22.13 or newer (for `npm test`; the app itself runs on Electron's own Node). There are
no native modules and no build step beyond `npm install` — SQLite comes built into Electron 44's
Node runtime. If `npm start` says Electron's binary isn't installed, npm skipped its install
script; `node node_modules/electron/install.js` fetches it.

There is no auto-update. A new version is installed by hand, the same way as the first: pull and
`npm install` from a clone, or download the new release. Your libraries, scans and history live in
the app's data folder and in `moves.log` beside each library, so they carry across.

```
npm test        # node --test
npm run e2e     # builds the window, then drives the real app on temp folders
npm run dist    # packaged app for macOS / Windows / Linux
```

## Letting an AI agent help

An agent such as Claude Code can go through a library with you and point out what the app has wrong
or is unsure of. It talks to the running app over MCP. This is **off until you turn it on**.

An agent can:

- **look** at what was found, what it was matched to, what is wrong and which moves are proposed;
- **scan** a library or one folder of it, and look titles up online;
- **suggest**, with a reason, that a move is right, that an item is something else, or which of
  several copies to keep.

It cannot approve, move, undo, edit or ignore anything, change a setting, or add or remove a library.
A suggestion waits on the item's card on the review screen until you accept or dismiss it. Accepting
another match corrects the match and approves nothing: you see where the item would go, and decide.
One thing a suggestion does do by itself: an item that an agent says is matched wrongly is left out
when you approve many at once.

Film and TV libraries are hidden from agents altogether. They are looked up on TMDB, whose terms do
not allow its data to be used with AI.

### Turning it on

Press **Agent access…** on the home screen and tick **Let AI agents on this computer connect**. The
dialog then has a command to copy, and the same as JSON. Either one goes on working after a restart,
as long as the app is open, this is turned on, and neither the app nor the clone has been moved.

From a clone, the command looks like this:

```
node /path/to/snail-wrangler/src/agent/launcher.js --endpoint '/path/to/the app data folder/agent-access.json'
```

An installed app gives one that starts the app's own program instead. On Windows it gives only the
JSON.

**[Claude Code](https://code.claude.com/docs/en/mcp)** and
**[Codex](https://learn.chatgpt.com/docs/extend/mcp)** take the command after a `--`:

```
claude mcp add --scope user snail-wrangler -- <the copied command>
codex mcp add snail-wrangler -- <the copied command>
```

**[Claude Desktop](https://modelcontextprotocol.io/docs/develop/connect-local-servers)** (Settings →
Developer → Edit Config, then restart it),
**[Gemini CLI](https://geminicli.com/docs/tools/mcp-server)** (`~/.gemini/settings.json`) and many
others take the JSON. If the file has an `mcpServers` already, add the `snail-wrangler` part to it:

```json
{
  "mcpServers": {
    "snail-wrangler": {
      "command": "node",
      "args": [
        "/path/to/snail-wrangler/src/agent/launcher.js",
        "--endpoint",
        "/path/to/the app data folder/agent-access.json"
      ]
    }
  }
}
```

If the agent cannot find `node`, give its full path instead.

So far this has only been run on macOS.

### What the agent's model sees

If your agent uses a cloud model, whatever the agent reads is sent there. For audiobook and music
libraries that is the libraries' names, file and folder names with their paths inside the library,
what an item was matched to (which for music is often the file's own tags), what is wrong with it,
what a scan skipped and when it ran, what agents have suggested, and what you decided: what you have
approved, edited, ignored, dismissed or chosen to keep.

It is never given your API keys, where on your computer or NAS a library is, what is in your files
beyond those tags, your move history, or that you have film and TV libraries at all.

### Trying it without your libraries

`npm run headless` is the same server with no window, on an empty profile and a temp folder of its
own: a sandbox, for seeing what an agent does and for testing the app by driving it. There an agent can
also add libraries, move, undo and decide about suggestions, because nothing outside that folder can
be written to. Your own libraries and settings are not in it.

```
npm run headless -- --offline
```

That says where the sandbox is and waits for an agent. Ctrl+C ends it and deletes the sandbox. An
agent has to start it itself, so for Claude Code, in the folder of the clone:

```
claude mcp add snail-wrangler-sandbox -- node src/agent/headless.js --offline
```

Then ask for something like "make a few badly named music folders in the sandbox, scan them, move them
and undo it". `--offline` asks no provider anything, so music is filed from its tags alone; leave it
out to have books and records looked up. `--keep` leaves the sandbox there afterwards, and
`--dir <sandbox>` opens it again. Films and TV are never looked up here either.

## License

MIT
