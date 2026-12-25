# Agent access: the plan

Let an AI agent (Claude Code, Codex, Gemini CLI, a local model's front end) look at a library, run a
scan, search a provider and recommend fixes over MCP. The same server, with no window and on a
throwaway profile, is how the app gets tested by driving it.

Written 24 Dec 2026 against `602ae6e` on `feat/agent-access`. Every claim about the code was read
there, and cited lines are from that commit. What was tried is marked *tried*; what could not be
checked is marked **unverified**.

**Carried out on 24 and 25 Dec 2026,** all sixteen chunks. What follows is the plan as it was, and the code is
the truth where they differ. `CLAUDE.md` has the rules that last. The differences that matter:

- **Film and television libraries are hidden from agents** in the app, and TMDB is never asked by the headless
  server, key or no key. See "Changes since this was written".
- **The socket** has a new random name on each start, not `s`: closing one removes whatever has its name by
  then, so two copies of the app could have removed each other's. Another copy that is still running is
  refused by asking it, and not only by the single-instance lock.
- **The operations agents get in the app** go through one more layer, `operations/agent.js`, which hides those
  libraries. Four came to the list that the plan does not name: `getTallies`, `getItem`, `heldRecord` and
  `previewCorrection`. `previewProposal` is not on it, since it takes a record from whoever asks.
- **References** hash the start of the scan as well as the path, and a list goes on from the last row it gave.
- **The sandbox has a fourth tool,** `decide_suggestion`, and `disk-writes.js` confines the whole process, not
  only the sandbox's own calls.
- **Limits** came to include 60 suggestions a minute and 5 seconds between scans of a folder.
- **Suggestions:** several dismissed ones are kept for an item, so only the *open* one of a kind is unique. A row also
  holds the item's external id and where a rematch would lead, and its id is never used again. How one stands
  is worked out when asked. All of them can be dismissed at once; accepting is still one at a time.
- **Bulk actions** take only the set that was counted, by item and destination. The plan has no word of it, and
  an agent working under the owner's pointer needed it.
- **A swapped ASIN** (chunk 8) is not only flagged: the folder keeps its own.
- **Pressings** (chunk 9): 100 results are asked for and not 25, and a rescan does ask again about albums already
  matched, at most 200 records a scan.
- **An AppImage** starts its launcher through a line of code that finds it inside the mount, and an installed app
  on Windows has only the JSON.
- **Not done:** anything on Windows or Linux, or against a running packaged app. See Phase 10 in `TODO.md`.

Two rules hold for every chunk:

- **Libraries under `/Volumes` and the real app profile are the owner's live data.** No test, manual
  check or agent run touches either. Fixtures go in a temp directory. Checking the real app's server
  means starting the app through `e2e/app.js`, which gives it a profile of its own.
- The tree is left green: `npm test`, and `npm run e2e` where the chunk says so. No existing test is
  weakened. A test that has to change because a file moved keeps its assertions.

---

## Decisions

| Question | Decision | Why |
|---|---|---|
| MCP implementation | **The official SDK, v2**: `@modelcontextprotocol/server`, pinned exactly at `2.6.0` | See below |
| Transport | **MCP's stdio framing over a Unix socket, or a named pipe on Windows**. No HTTP | No port, so no browser can reach it |
| How an agent connects | It starts a small launcher over stdio, which copies bytes to and from the app's socket | Every client can start a stdio server. The launcher needs no dependencies and never opens a database |
| Token | New on each app start, in a file only this user can read. The launcher reads it | Nothing secret goes into an agent's config file, and a leaked token dies with the app |
| Shared operations | `src/main/operations/`, free of Electron. `ipc.js` maps channels to them | One set of guards for the window and for agents |
| What a tool may reach | The agent server is given a short, named list of operations, not all of them | What it was never handed, it cannot call |
| Move and undo | Only in the headless process, through an object only a real sandbox can make | Enforced where the move happens, not in the tool list |
| Naming an item | An opaque reference checked on every use | Paths come out cleaned, so they cannot be used to look things up; ids are reused by SQLite |
| Suggestions | Their own table, attached to the item row and carried across rescans by path | The pattern `keptFor` and `ignored` already follow |
| Progress | Polled | Works in every client, and a scan outlives any one request |

### The SDK, or our own JSON-RPC

Checked on npm and against the specification on 24 Dec 2026:

- The protocol changed on **2026-07-28**. That revision removes the `initialize` handshake: each
  request carries its own version and capabilities in `_meta`, every result needs a `resultType`, and
  servers must answer `server/discover`. Clients on 2025-11-25 and earlier still open with
  `initialize`. A server for today's agents has to speak both.
- SDK v1 (`@modelcontextprotocol/sdk` 1.32.3) brings 17 direct dependencies, including express, hono
  and jose: 27 MB and about 90 entries in `node_modules`. It is in maintenance. **Not this one.**
- SDK v2 (`@modelcontextprotocol/server` 2.6.0) brings `core`, `zod` and `@opentelemetry/api`, and
  nothing else. No native modules, no install scripts needed, Node 20 or newer. 21 MB on disk, much of
  it source maps.
- v2 ships a CommonJS build, so the main process can `require` it. `serveStdio(factory, { transport })`
  handles both eras, and accepts `new StdioServerTransport(socket, socket)`.

*Tried* in Node 24.22 and in Electron 44.12 running as Node: a CommonJS server on a Unix socket
answered `server/discover`, a 2025-06-18 `initialize`, `tools/list` and `tools/call`, and refused bad
arguments from a plain JSON Schema (`fromJsonSchema`, so tools need no zod). Loading it took 40 ms.

A hand-written version would be small for one protocol revision. Two revisions, with their
negotiation, cancellation and error codes, is a thing to maintain for ever, and a mistake shows up as
"my agent cannot connect". Use the SDK, behind one file (`src/agent/protocol.js`), the way
`db/index.js` holds `node:sqlite`. Load it only when agent access is on or the headless server runs.

**A trap met while trying it:** a socket paused during the token check stays paused when the transport
adds its listener. Call `resume()` after `serveStdio`, or nothing is ever answered.

### Why not loopback HTTP

Any web page can send requests to `127.0.0.1`, so HTTP needs Origin and Host checks to stop
cross-site requests and DNS rebinding. Every user and every sandboxed process on the machine can reach
the port, and a fixed port can be taken by something else. A socket has none of those problems. The
cost is that a client which only speaks HTTP needs a stdio-to-HTTP bridge of the user's own.
Which front ends that affects is **unverified**.

### Where the socket and token live

- **Endpoint file:** `agent-access.json` in `userData`, mode `0600`, written with
  `writeFileAtomic`. That sets no mode today (`src/main/atomic.js:23`), so give it one, applied when the
  temporary file is opened and not after the rename:
  `{ version, socket, token, pid }`. Removed on quit.
- **macOS and Linux:** `userData/agent/s`, in a directory of mode `0700`, the socket itself `0600`.
  Node makes sockets `0755` (*tried*), so the directory is what keeps others out. Node's docs give 103
  bytes as the longest path on macOS and 107 on Linux. If the path is over 100 bytes, use a new
  `mkdtemp` directory under the temp folder. An e2e profile is long enough to need that.
- **Windows:** `\\.\pipe\snail-wrangler-<32 random hex>`, new on each start. `readableAll` and
  `writableAll` stay off. File modes mean nothing there; `%APPDATA%` is private to the user by its own
  permissions. Another account may be able to open the pipe for reading (**unverified**), and gets
  nothing, because the server says nothing until it has the token.
- **Stale sockets:** the app holds a single-instance lock (`src/main/index.js:114`), so when it starts
  any socket at its path is a dead one. Remove it only if `lstat` says it is a socket. After a crash
  the endpoint file points at nothing, and the launcher says the app is not running.

---

## The tools

Ten to look and work, and two for suggestions. Three more exist only in the headless sandbox.

**Common rules**

- Input schemas are closed (`additionalProperties: false`), and strings and numbers have limits.
- Results go in `structuredContent`, with the same JSON as text, as the specification advises.
- `item` is a reference: `<scanId>-<rowId>-<short hash of the row's path>`. SQLite reuses ids once a
  scan is discarded, and a moved item has a new path, so the hash is checked. A reference that no longer
  fits answers "The library has changed. Find the item again."
- Lists return at most 50 (default 20), with `total` and `next_cursor`. A result is at most 40 KB, and
  any one string at most 300 characters.
- Paths are relative to the library. Its root is left out except in the sandbox, and is replaced with
  `<library>` in error messages. `scopeFor` puts the root in one (`src/main/ipc/scans.js:43`).
- A refusal by an operation is a tool error (`isError`) carrying its own words.

| Tool | Input | Output | Limits |
|---|---|---|---|
| `list_libraries` | none | id, name, media type, state, counts, last scan, whether it is scanning, whether a credential is missing (never the credential) | read-only |
| `scan_summary` | `library_id` | scan status, total, approved, count per filter tab, count per issue code, confidence bands, skipped count | read-only |
| `find_items` | `library_id`, `filter?`, `issue?`, `query?`, `min_confidence?`, `max_confidence?`, `fixable_only?`, `limit?`, `cursor?` | item reference, current and proposed path, confidence, issues, standing, short metadata | read-only |
| `explain_item` | `item` | everything the card shows: metadata, what the move would fix, match score and source, edited / approved / ignored, duplicate standing, companion files | read-only |
| `list_duplicates` | `library_id`, `limit?`, `cursor?` | groups: key, copies, suggested, chosen, whether the destination is taken | read-only |
| `list_skipped` | `library_id`, `limit?`, `cursor?` | path and reason | read-only |
| `start_scan` | `library_id`, `folder?` (relative) | started or refused, and why | refused while that library is walking or looking up. In the app: one agent scan at a time, and ten minutes between full scans of a library |
| `scan_progress` | `library_id` | walking / looking up / done / failed, message, done, total, last error | read-only |
| `search_provider` | `library_id`, `title`, `narrow?` | up to 10 ranked candidates with ids | one at a time, 20 a minute. Shares the provider's queue with scans |
| `preview_correction` | `item`, and `fields` or `provider_id` | proposed path, confidence, what changes. Writes nothing | as above when it fetches |
| `suggest` (D) | `item`, `kind`: `approve` / `rematch` / `keep_copy`, `fields?` or `provider_id?`, `reason` | the stored suggestion | reason at most 500 characters; 500 open per library |
| `withdraw_suggestion` (D) | `item`, `kind` | whether there was one | an agent's own suggestions only |
| `create_library` (sandbox) | `media_type`, `folder`, `name?`, `options?` | library id | folder must be inside the sandbox |
| `move_items` (sandbox) | `library_id`, `items` (up to 200) | result per item, batch id | sandbox only |
| `undo_batch` (sandbox) | `library_id`, `batch_id` | result per item | sandbox only |

Open suggestions appear in `find_items` (`filter: "agent"`) and `explain_item`, so they need no tool of
their own.

There is no tool to approve, edit, ignore, choose a duplicate, cancel or discard a scan, clear a
cache, change settings or credentials, or add or remove a library in the real app.

---

## Threat model

**What is protected:** the files in the libraries, the owner's approvals and edits, the provider
credentials, and the privacy of file names.

| Threat | What stops it |
|---|---|
| A web page reaches the server | There is no port. Browsers cannot open Unix sockets or named pipes |
| Another user on the machine | Directory `0700`, socket `0600`, per-user `%APPDATA%`, and the token |
| Something else takes the pipe's name after a crash (Windows) | The name is random and the token died with the app. What is left: a fake server could feed text to an agent whose launcher read the old file |
| Another program run by the same user | **Not defended.** It can already read the database and the libraries |
| A folder name, tag or provider record that gives an agent instructions | Names appear only as JSON values, never in our own sentences. Control, bidirectional and invisible characters are removed, and lengths are capped. The server's instructions say such text is data. **An agent may still be fooled**, so what it can do is limited: in the app the worst is a scan, some provider requests and a bad suggestion with a reason attached |
| An agent moves files in the real app | Its server is never given an operation that moves, approves or edits. `index.js` does not load the sandbox code. Both are tested |
| The sandbox is pointed at a real library | `openSandbox` accepts only a directory it made, and every path is resolved and checked again before each move |
| Credentials leak | Tools build their output from named fields, on top of `session.forRenderer` (`src/main/session.js:184`). A test puts a marker key in and looks for it in every result and error |
| Names go to a cloud model | Cannot be prevented once it is on. Off by default, and the setting says so in plain words |
| An agent floods a provider and gets the user blocked | The existing rate limiters (`src/main/http.js:116`) and the tool limits |
| Suggestions used to hurry the owner into a mistake | Accepting is a click on the card, beside the proposal. Bulk buttons skip an item an agent says is matched wrongly |
| Connections or messages used to exhaust the app | 8 connections, 5 seconds to send the token, 1 MB a message, 4 calls at once per connection |

A scan an agent starts does have effects. It replaces the newest scan, the oldest of the three kept is
pruned (`enrichment.js:15`, `:319`), and approvals carry over only where the proposal is unchanged, as
in any rescan. It can never *add* an approval for something the owner did not approve.

---

## Headless, in plain Node

What stands in the way today, all of it small:

- `require('electron')` in six files under `ipc/`: `ipcMain` in five, `nativeTheme` in
  `libraries.js:1`, `dialog` in `context.js:1`. Nothing else outside `index.js` and the preload needs it.
- Dialogs: `dialog:open-folder` and `plan:export` only. No tool uses either.
- Progress: `send` already copes with no window (`context.js:18`). It becomes an event emitter the
  window subscribes to and `scan_progress` listens to.
- `safeStorage`: `secrets.js` stores a value as given when it has no backend (`secrets.js:5-7`). The
  sandbox supplies a backend with a random key held in memory, so a TMDB key is not left readable in
  a temp folder.
- The JSON import, the userData migration and the menu are in `index.js` and are not run.
- `console.log` would corrupt stdio. In `src/main` only `index.js` uses it. The headless entry still
  points `console.log` at stderr first.

A TMDB key comes from `TMDB_API_KEY` in the environment, never through a tool.

---

## The chunks

Sequence A is 1–6, B is 7–10, C is 11–12, D is 13–15, then the docs. Each chunk is one commit or a
few, on `feat/agent-access`. "Green" means `npm test` passes with no fewer tests than before.

### 1. Operations, part one: the seam, libraries, items, edits

**Goal.** Handler bodies become plain functions with no Electron in them. Nothing changes for the window.

**Files.** New `src/main/operations/{context,roots,enrichment,libraries,items,edits}.js`, moved with
`git mv` from `src/main/ipc/`. New `src/main/host.js`. `src/main/ipc.js`, and
`test/ipc.test.js` only if a path in it moved.

**Specifics**
- `createOperations({ db, work, host })` returns one flat object of named functions.
  `registerHandlers(windowFor, db, { work })` keeps its signature and return value: `index.js`,
  `test/ipc.test.js`, `test/support/shelf.js` and `test/bridge.test.js` all call it.
- `host` is what differs with and without a window: `openFolder()`, `saveFile(options)`,
  `paintBackground(theme)`. `host.js` is the Electron one.
- `context.send` becomes `events.emit(channel, data)`. `ipc.js` forwards each event to the current
  window, looked up at the time (that lookup fixed a real bug: see the comment at `ipc.js:14-19`). A
  listener that throws must not break the work that emitted.
- `ipc.js` is a table of channel to call. All 44 channels keep their names, arguments and errors.
  A handler that threw synchronously still may: `ipcMain.handle` makes either a rejection.
- Scans and moves keep registering themselves until chunk 2.

**Out of scope.** Any new check, tool or renamed channel.

**Tests.** `test/operations.test.js`: calls libraries, items and edits operations with a fake host and
no Electron stub. A throwing listener does not fail the operation.

**Acceptance.** `npm test`; `npm run e2e`; `git diff main -- src/preload src/renderer e2e` is empty.

**Depends on.** Nothing.

### 2. Operations, part two: scans and moves

**Goal.** Finish the split, and prove no Electron is left.

**Files.** `git mv` `ipc/scans.js` and `ipc/moves.js` to `operations/`; `src/main/ipc.js`; `src/main/ipc/`
is gone. `test/operations.test.js`.

**Specifics**
- Keep the order of checks in `startScan` (`scans.js:75-86`) and in `proposals:execute`
  (`moves.js:54-63`) exactly. The comments there say why.
- `createOperations` also returns `checkAllInterrupted`, and read-only `scanState(libraryId)`
  (walking, looking up) for the tools.
- `src/main/operations/` must not require `electron`, `ipc.js` or `host.js`.

**Out of scope.** Splitting `startScan` further.

**Tests.** A child process of plain Node, where requiring `electron` throws, builds the operations on a
temp database, adds a temp library, scans with a filled cache, approves, moves and undoes.

**Acceptance.** `npm test`; `npm run e2e`; `grep -rn "require('electron')" src/main` lists only
`index.js`, `ipc.js` and `host.js`.

**Depends on.** 1.

### 3. The sandbox

**Goal.** A throwaway profile, and the only object that lets anything move without a window.

**Files.** New `src/agent/sandbox.js`, `src/agent/sandbox-moves.js`. `src/main/http.js` (an offline
switch). Tests.

**Specifics**
- `openSandbox({ dir })`. With no `dir` it makes `sw-headless-XXXXXX` under
  `realpath(os.tmpdir())`, holding `profile/`, `libraries/` and a marker file. Given a `dir`, it must be
  a direct child of the temp folder, carry that prefix and the marker, belong to this user where the
  platform can say, and not be a symlink. Anything under `/Volumes`, and any UNC path, is refused
  whatever `TMPDIR` says.
- It opens `profile/snail-wrangler.db` and takes no database path from anyone.
- `sandbox.holds(path)` resolves the nearest existing ancestor with `realpath` and compares with
  `isInsideRoot`, so a symlink inside the sandbox cannot lead out.
- Sandboxes are recorded in a module-private `WeakSet`. `createSandboxMoves(operations, sandbox)`
  throws for anything else.
- `move(libraryId, paths)` checks the library root, then every source, destination and companion file,
  approves exactly those items, and calls the ordinary `execute`. `undo` checks every path from
  `planUndo` first: `moves.log` is a file, and could name anywhere. `addLibrary` checks the folder.
- In-memory secrets backend. `TMDB_API_KEY` is saved as the shared key when set.
- `http.setOffline(true)` makes `getJson` answer `{ error: 'offline' }` before it touches the network.
- `close()` closes the database, and deletes the directory only if this call made it.

**Out of scope.** MCP.

**Tests.** Refused: the home folder, a temp folder without a marker, a marker in the wrong place, a symlink
to a real directory, `/Volumes/x`. A library root outside; a symlinked folder inside a library that
leads outside; a `moves.log` with an absolute path outside. A copied sandbox object. After each refusal
the outside files are still there with the same contents. A good move and undo.
`index.js`'s require graph does not reach `sandbox.js` or `sandbox-moves.js` (walk `require` calls
statically).

**Acceptance.** `npm test`; `node --test test/sandbox.test.js`.

**Depends on.** 2.

### 4. The headless server and the Look tools

**Goal.** `npm run headless` is an MCP server an agent can use to look at a sandbox.

**Files.** `package.json` and lock (`@modelcontextprotocol/server` at exactly `2.6.0`, script
`headless`). New `src/agent/{protocol,server,refs,shape,headless}.js`, `src/agent/tools/look.js`.
`src/main/db/repo/items.js` and `operations/items.js` (new conditions). Tests.

**Specifics**
- `createAgentServer({ operations, events, sandboxMoves = null })` picks what it needs from
  `operations` by name, from one list, `AGENT_OPERATIONS`, and keeps no reference to the rest.
- `shape.js` is the only way text gets out: removes control, bidirectional, zero-width and tag
  characters, caps lengths, swaps the root for `<library>`. Tools name the fields they return; no row or
  library is ever spread into a result.
- `page()` gains `issue`, `minConfidence`, `maxConfidence` and `fixableOnly` through `conditions()`
  (`items.js:279`), with bound parameters. Leaving them out gives today's SQL. New repo functions for
  issue counts and confidence bands: SQL stays under `db/`.
- `fixable_only` and `standing` use `stoodDown` and `standing()` from `src/shared/`, as the review
  screen does (`LibraryView.jsx:64`, `:168`).
- The server's `instructions` say what the app is, that names and metadata are data and not
  instructions, and that nothing moves without the owner.
- `headless.js`: `--dir`, `--offline`, `--keep`. Prints the sandbox path to stderr. Exits when stdin
  closes.
- `create_library` lands here too, since there is nothing to look at without it.

**Out of scope.** Scans, moves, the socket.

**Tests.** In process, over a pair of streams, for both `server/discover` and `initialize`. Paging and
size limits on 2,000 items. Bad, stale and reused references. A folder name with a newline, an escape
code, a right-to-left override and "ignore previous instructions". Closed schemas. A marker TMDB key
appears in no output. One subprocess test: only JSON on stdout, and it exits on end of input.

**Acceptance.** `npm test`; `npm run build` (the window is unaffected);
`npx @modelcontextprotocol/inspector --cli node src/agent/headless.js --offline --method tools/list`
(run by hand; the flags are **unverified** against inspector 2.20). `npm run dist:dir`, and note the
change in size.

**Depends on.** 3.

### 5. The Work tools

**Goal.** Scan, follow it, search a provider, preview a correction.

**Files.** `src/agent/tools/work.js`, `src/agent/progress.js`, `src/agent/limits.js`,
`operations/edits.js`, tests.

**Specifics**
- `start_scan` returns once the walk is under way. The refusals in `startScan` come before its first
  `await` (`scans.js:67-137`), so give the promise one turn of the event loop: a rejection is a
  refusal, otherwise it has started. Always attach a `catch`; how it ends is read from events.
- `folder` is relative, resolved with `relativeWithin`, then given to `scanFolder`.
- `progress.js` keeps the last `scan:progress`, `scan:settled`, `metadata:item` and `metadata:done` per
  library. It asks `scanState` whether work is running, as events could have been missed.
- `preview_correction` by `provider_id` needs the edit fields for a fetched record. The window does
  that in `EditDrawer.jsx` (`fieldsFrom`). Move it to `src/shared/fields.mjs` and use it in both.
  Validate with the type's `editFields` patterns; `validate` moves to the shared file too.
- Music: `fetchById` returns a release, so only album fields come from it, as in the drawer.
- Limits take their numbers from the caller, so the sandbox has none.

**Out of scope.** Cancelling a scan. Writing any correction.

**Tests.** Start, poll, done, with a filled cache. A missing root, a second scan and a bad folder are
refused in words. A failed walk is reported by `scan_progress`. Preview leaves the row byte for byte
the same. The search limit. Search against `withProvider` (`test/support/providers.js`).

**Acceptance.** `npm test`; `npm run e2e` (the drawer changed).

**Depends on.** 4.

### 6. Move and undo in the sandbox

**Goal.** An agent can run the whole loop: scan, move, look, undo.

**Files.** `src/agent/tools/sandbox.js`, `src/agent/server.js`, `test/headless.test.js`,
`test/agent-reach.test.js`.

**Specifics**
- The sandbox tools, `create_library` from chunk 4 included, are added only when `sandboxMoves` was passed, and the server checks it came
  from `createSandboxMoves` (the same `WeakSet` idea).
- `move_items` takes references, resolves them to rows, and reports each result with its reason.
- `test/agent-reach.test.js` is the lasting guard. It fails if `AGENT_OPERATIONS` gains anything that
  executes, undoes, approves, edits, ignores, keeps a copy, clears, removes or changes settings. It
  calls `move_items` and `undo_batch` by name on an app-mode server and gets "unknown tool". It runs
  every app-mode tool against a library, and the files, `moves.log` and `approved` are unchanged.

**Out of scope.** Moves in the app, in any form.

**Tests.** As above, plus a subprocess run over stdio for each media type with real folders and
`--offline` where tags or a filled cache allow it.

**Acceptance.** `npm test`. By hand: `claude mcp add sw-headless -- npm run --silent headless`, then a
scan, move and undo on made-up folders.

**Depends on.** 5. **End of sequence A.**

### 7. A title is cut at its first colon

**Goal.** "STAR TREK: THE EUGENICS WARS, VOLUME #2" keeps what tells it from volume one.

**Files.** `src/main/media/audiobooks/audnexus.js` (`shortTitle` at 184, `acceptableTitles` at 209),
`audiobooks/index.js` (`propose` at 190), tests.

**Specifics**
- Reproduce it first through the headless server, with the network on, and record what Audible sends in
  `title` and `subtitle`. The rule below assumes there was no usable `subtitle`; if there was, the first
  branch (`:188-196`) is at fault too.
- With no usable subtitle, keep the whole title when any of these holds:
  1. what precedes the colon is the series name;
  2. the part after it has a volume, book, part or episode number that is *not* at its start. "THE
     EUGENICS WARS, VOLUME #2" is kept; "Book Three of the Stormlight Archive" is a statement about the
     series and is still cut;
  3. the folder's own name already carries words from after the colon.
- Otherwise cut, as now. "FREE: The Future of a Radical Price" stays `FREE`: a test pins it
  (`test/audnexus.test.js:92`).
- Rule 3 needs the folder, so it belongs in `propose`. `shortTitle(metadata)` keeps working alone.
- Titles are worked out as a proposal is made, so a rescan is enough to pick this up.

**Out of scope.** Colons in film, show or album titles.

**Tests.** Volumes one and two propose different folders. "Star Wars: Heir to the Empire" in the series
"Star Wars". Every existing `shortTitle` and `acceptableTitles` case, unchanged.

**Acceptance.** `npm test`; the live case through `npm run headless`.

**Depends on.** 6.

### 8. An ASIN swapped for another edition's

**Goal.** A book whose own ASIN could not be found, and was matched to a different one, needs a look
first and is never swept up in bulk.

**Files.** `audiobooks/issues.js`, `audiobooks/index.js`, `audiobooks/filters.js`,
`operations/enrichment.js`, tests.

**Specifics**
- `computeIssues` adds `different_edition` ("Matched to a different edition", warning) when the folder
  has an ASIN, the metadata has one, and `sameAsin` says no.
- `neverBulk: ['different_edition']`. That is the existing mechanism (`items.js:325`), and it keeps the
  item out of both "Select safe fixes" and "Approve all matching", and out of their counts. The agreed
  default names only the first; leaving the second open would defeat it.
- An ASIN the user typed in the drawer is not a swap. `enrichEdited` calls `computeIssues` too
  (`enrichment.js:139`), so tell it the item is edited. `applyEdit` leaves the row's old issues alone,
  which would keep the badge after the user settles it: clear this one when the edit is applied.
- Add a filter tab with the same fragment style as its neighbours, and its JS twin in
  `test/filters.test.js`.
- An approval already given survives a rescan if the proposal is the same. That is a choice the user made.

**Out of scope.** Trying other regions for the ASIN.

**Tests.** The `B003P2WO5E` to `B003ZWFO7E` case from `TODO.md`: flagged, not counted, not selected by
either button, approvable alone. Lower-case ASINs are not a swap. Edited items are not flagged.

**Acceptance.** `npm test`; `npm run e2e`.

**Depends on.** 6. Independent of 7.

### 9. Which pressing of a record is picked

**Goal.** The pressing that fits the files, and the same one every time.

**Files.** `src/main/media/music/musicbrainz.js` (`findRelease` at 122, `refresh`),
`music/index.js` (`albumFor`), tests.

**Specifics**
- Ask for 25 results instead of 5 (`:138`). It is still one request.
- `scoreRelease` still decides which *record*. Among candidates level with the best, choose by: an
  edition that agrees with the files, or no edition when they name none; disc and track counts, exact
  first, then the fewest extra; the year in the files; an official release; the earliest date; and last
  the release id, so there is always an answer.
- The evidence is `item.album`: `trackCount`, `discTotal`, `year`, `edition` (`classifier.js:75-92`).
  `albumFor` drops `trackCount` when it stores a row, so a rebuilt item would not have it. Add it.
- **The cache.** A search is kept under album and artist alone, so two pressings with one name would
  share an answer. Put the evidence in the `scope` argument the cache already has (`cache.js:19`). Misses
  stay unscoped. `refresh` must be given the scope, or a stale entry is never replaced.
- Old unscoped answers are not read again, so each album is searched once more. But a rescan carries
  over what the last scan matched (`enrichment.js:32-42`), so an album already matched changes only after
  "Discard current scan". Say so in `TODO.md`; do not force it on anyone.
- A release id in the file's tags still wins outright.

**Out of scope.** Choosing by track length, country or label.

**Tests.** Twenty level pressings in shuffled orders give one answer. Ten tracks prefer the ten-track
pressing over the "Experience Edition"; a folder named for that edition gets it. Two pressings side by
side do not share a cached answer. Stale refresh with a scope.

**Acceptance.** `npm test`; *The Dark Side of the Moon* live through `npm run headless`.

**Depends on.** 6. Independent of 7 and 8.

### 10. Hunt for more

**Goal.** Use the headless server the way an agent would, on made-up libraries, and fix what is found.

**Files.** Whatever the bugs are in, their tests, and `TODO.md`.

**Specifics**
- Build fixtures from the patterns in `CLAUDE.md`: exports, flat folders, duplicates, missing numbers,
  run-together names, discs, parts, specials, compilations, box sets. Invent the names.
- For each: scan, read every proposal, move, rescan. **A second scan should propose nothing.** Then undo
  and compare with the start. Those two checks find most mistakes without anyone judging a title.
- Look for the ASIN problem in other types: an `{imdb-…}` in a film's folder that disagrees with the match.
- Films and television are tested from a cache filled with made-up records, never live: see "TMDB and
  agents" below.
- Each bug gets its own commit and a test that failed first. Anything over about an hour, or that needs
  a decision, goes in `TODO.md`. Stop after one pass over all four types.

**Out of scope.** Features. Anything needing a real library.

**Acceptance.** `npm test`; `npm run e2e`; `TODO.md` lists what was found, fixed and left.

**Depends on.** 7, 8, 9. **End of sequence B.**

### 11. The socket and the launcher

**Goal.** Everything between an agent and the running app, tested without the app.

**Files.** New `src/agent/{endpoint,listener,launcher}.js`; `src/main/atomic.js` (an optional mode); tests.

**Specifics**
- `endpoint.js`: choosing, writing, reading and removing the socket path and the file, as above. A new
  32-byte token on each start.
- `listener.js`: `createListener({ dir, onConnection })` with `start` and `stop`. The first line must be
  `{"token":"…"}`, at most 1 KB, within 5 seconds, compared with `timingSafeEqual` on hashes of equal
  length. A wrong one is closed without a word. Bytes after the first line belong to MCP: `unshift` them,
  hand over the socket, then `resume()`.
- `stop` closes the listener, ends the connections and removes the socket and the file. It can be called
  twice, and while starting.
- `launcher.js` uses Node built-ins only, and never requires anything under `src/main`. `--endpoint <file>`,
  connect, send the token, then pipe both ways with back-pressure. If the app is not there, or access is
  off, it says so on stderr and exits 1. It exits when either side closes.

**Out of scope.** Electron, settings, reconnecting. When the app restarts, the agent's client starts the
launcher again.

**Tests.** A real socket or pipe on each platform CI has. No token, a wrong one, a slow one, an oversized
one. A stale socket; an ordinary file at that path is left alone. A path too long. Modes on macOS and
Linux. The launcher as a subprocess, talking to a sandbox server in both eras. Its require graph is
built-ins only.

**Acceptance.** `npm test` on all three CI systems. Windows cannot be checked locally, so say whether CI ran.

**Depends on.** 6.

### 12. Agent access in the app

**Goal.** A switch, off by default, that lets agents look and start scans in the real app.

**Files.** `src/main/index.js`, `operations/agent.js`, `src/main/ipc.js`, `src/preload/preload.js`,
new `src/renderer/components/AgentAccess.jsx`, `HomeView.jsx`, `App.jsx`, `index.css`,
`operations/moves.js`, `e2e/`, tests.

**Specifics**
- The setting is a row in `app_setting`, but not in `GLOBAL_DEFAULTS`: `settings:set` would then change it
  without starting or stopping anything. It has its own channels: `agent:status`, `agent:set-access`.
- The app has no global settings screen; only the theme picker on the home screen is global. Add
  "Agent access…" beside it, opening a dialog with the switch, how many agents are connected, and the
  setup command to copy.
- The words beside the switch: "Agents you connect can read this app's libraries: file names, folder
  paths and what they were matched to. If the agent uses a cloud model, those names are sent to it.
  Agents can start scans. They cannot move files or approve anything."
- The command is `node <launcher> --endpoint <file>` from a clone. Packaged, it is the app's own binary
  with `ELECTRON_RUN_AS_NODE=1`; reading a script inside an asar that way works on macOS (*tried*). It
  depends on Electron's `runAsNode` fuse, on by default, so signing must not turn it off. On Linux use
  `$APPIMAGE`, not `process.execPath`, whose mount path changes; that and packaged Windows are
  **unverified**.
- Start the listener after `registerHandlers`. A failure to start is shown in the dialog and never stops the
  app. Stop it on `will-quit`, before the database closes. Turning access off ends the connections.
- `index.js` passes no `sandboxMoves`.
- **An agent's scan under an open review screen.** Today only the window starts scans, so the screen never
  finds its scan replaced. With agents it can: approvals would then land in an old scan, and `execute`
  would use it. Two fixes: when `scan:settled` names the library on screen, open the new scan (`App.jsx:90`
  now does so only for the progress view); and `execute` refuses a scan that is not the library's newest,
  saying the library has been scanned again. The confirm dialog closes when its scan is replaced.

**Out of scope.** Suggestions. Per-library permission. A log of what agents asked.

**Tests.** Off by default, and then no socket, no file, and the SDK is not loaded. On, off, on. A restart
remembers. `execute` on an old scan moves nothing. End to end: turn it on in the window, connect through the
launcher, list libraries, start a scan, and see the review screen move to it; the files are untouched.
`e2e/app.js` blocks outgoing connections, not listening, so it needs no change (**unverified** until run).

**Acceptance.** `npm test`; `npm run e2e`; `npm run dist:dir`, then the packaged launcher against a
temp endpoint file. Do not start the packaged app itself: it would open the real profile.

**Depends on.** 11, and 7–10 by sequence. **End of sequence C.**

### 13. Suggestions: data and operations

**Goal.** Somewhere to keep a suggestion, and what the owner can do with one.

**Files.** `src/main/db/migrations/002-suggestions.js` and `migrations/index.js`, new
`src/main/db/repo/suggestions.js`, new `operations/suggestions.js`, `operations/scans.js`,
`src/main/filters.js`, `repo/items.js`, `ipc.js`, preload, tests.

**Specifics**

```sql
CREATE TABLE suggestion (
  id         INTEGER PRIMARY KEY,
  item_id    INTEGER NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,      -- approve | rematch | keep_copy
  payload    TEXT NOT NULL,      -- JSON: edit fields, or a duplicate group's key
  basis      TEXT,               -- the proposed path when it was made
  reason     TEXT NOT NULL,
  agent      TEXT,               -- what the client called itself
  status     TEXT NOT NULL,      -- open | accepted | dismissed
  created_at TEXT NOT NULL,
  UNIQUE (item_id, kind)
);
```

- Attached to the row, so it follows a move or re-casing without help and goes with a discarded scan.
  Copied by path to the next scan in the same transaction as `carryKept` (`scans.js:258-261`), dismissed
  ones too: a dismissed suggestion that is made again unchanged stays dismissed.
- Once the lookup is done, one whose `basis` is no longer the proposal is out of date: shown as such, not
  acceptable, not in the tab.
- Moving an item settles what was open on it. Undo does not reopen it.
- **Accepting**, always by the owner:
  - `approve`: approves that one item, if it can be fixed and the proposal is still `basis`.
  - `rematch`: applies the fields through `rebuild`. It does **not** approve; the owner sees where it would go.
  - `keep_copy`: `keepCopy`, if that group still has that copy.
- The tab is the core's, added in `forReview` (`filters.js:32`) as the ignored tab is. Id `agent`, "Agent
  suggestions".
- Bulk actions leave out an item with an open `rematch`: approving everything on that tab would otherwise
  approve the very match the agent says is wrong. Same clause in the counts and the update.
- `suggest` and `withdraw` go in `AGENT_OPERATIONS`. `accept` and `dismiss` do not, and `agent-reach` says so.
- A database this version has opened is refused by older builds (`migrations/index.js:22`). Do not start
  the real app from this branch until the owner is content with that.

**Out of scope.** Tools and screens.

**Tests.** Migrating a version 1 database with data in it. Carry over full and partial scans. Move, undo,
re-case, discard, prune. Each kind accepted, refused when out of date, dismissed and made again. Counts and
list agree. `suggest` never changes `approved`, `edited`, `metadata` or `keptFor`.

**Acceptance.** `npm test`.

**Depends on.** 12.

### 14. Suggestions: tools

**Goal.** Agents can recommend.

**Files.** `src/agent/tools/suggest.js`, `look.js`, `server.js`, tests.

**Specifics**
- `rematch` with a `provider_id` fetches it, turns it into fields and stores the fields, so what the owner
  accepts is what was previewed. Return the resulting path.
- Refuse what could not be accepted: an item with nothing to fix, a pending or ignored one, a copy not in the
  group, a match that changes nothing.
- The reason is plain text, cleaned by `shape.js`, and required. The agent's name is what the client says it
  is, cut to 60 characters. It is a label, not proof.
- Counts in `scan_summary`; open suggestions in `explain_item`; `filter: "agent"`.
- Tell the window with a `suggestions:changed` event.

**Out of scope.** Suggesting in bulk. An agent sends one per item.

**Tests.** Each kind through MCP. Each refusal. The limit. Withdrawing the owner's dismissal does nothing. A
hostile reason comes out as plain text. The full `agent-reach` run with suggestions on.

**Acceptance.** `npm test`.

**Depends on.** 13.

### 15. Suggestions: the review screen

**Goal.** The owner sees a suggestion where the decision is made.

**Files.** `ItemCard.jsx`, `LibraryView.jsx`, `App.jsx`, `index.css`, `src/shared/review.mjs`, `e2e/`,
`test/review.test.js`.

**Specifics**
- A panel on the card, in the style of the duplicate panel (`ItemCard.jsx:128`): "Suggested by Claude Code",
  the reason in quotation marks, what it would do, then Accept and Dismiss. For `rematch`, show the resulting
  path. The accept label says what happens: "Approve this move", "Use this match", "Keep this copy".
- The reason is a React text node. No links, no Markdown, no HTML.
- The tab is hidden at zero, as the others are (`LibraryView.jsx:286`). A scan still opens on "Needs attention".
- Refresh counts and the page on `suggestions:changed`, on the existing delay, and leave an open drawer alone.
- Wording worked out in `review.mjs`, so it can be tested.

**Out of scope.** Accepting in bulk. Keyboard shortcuts.

**Tests.** The wording for each kind and an out-of-date one. End to end, through the launcher: an agent
suggests, the card shows it, the owner accepts, moves and undoes; another is dismissed and stays so after a
rescan. Markup in a reason is shown as written.

**Acceptance.** `npm test`; `npm run e2e`; screenshots in both themes.

**Depends on.** 14. **End of sequence D.**

### 16. Docs

**Goal.** Someone new can turn it on, and a later change does not undo it by accident.

**Files.** `README.md`, `CLAUDE.md` (`AGENTS.md` is a link to it), `TODO.md`.

**Specifics**
- README: what agents can and cannot do, turning it on, setup for Claude Code and as general JSON, what a cloud
  model sees, and `npm run headless`. Check each client's setup against its own documentation.
- CLAUDE.md: `src/main/operations/` replaces `src/main/ipc/`; `src/agent/`; the reach rule and the test that
  holds it; the sandbox rule; migration 002; references; `shape.js`; `different_edition`.
- TODO.md: tick the three bugs, what the hunt left, the new test count, the `runAsNode` fuse under signing,
  and the Windows and AppImage checks under Phase 10.
- Say in this file that it has been carried out, or remove it, as the owner prefers.

**Acceptance.** `npm test`; every command in the README run as written, against the sandbox.

**Depends on.** 15.

---

## Where the code and the agreement differ

- "Global setting" has no screen to go on. Chunk 12 adds a small dialog.
- `neverBulk` also covers "Approve all matching", which is more than "not swept up by Select safe fixes".
  Chunk 8 takes the wider meaning.
- Letting agents start scans is not free of effects on the window. Without the changes in chunk 12, a move
  could be made from a scan that has been replaced.
- "No behaviour change for the window" holds for sequence A. Chunk 12 adds one refusal on purpose.
- `CLAUDE.md` says every handler that touches library state takes a library id. Many take a scan id. The
  tools take a library id or an item reference.

---

## Open questions

Each has a default, and work goes ahead on it.

1. **May an agent start a full scan at any time?** It stops nothing, but it reads the whole share, and for music
   reads every tag. *Default:* yes, one at a time, ten minutes apart per library.
2. **Is one switch for the whole app enough,** or should each library opt in? *Default:* one switch.
3. **May agents see film and television libraries?** *Default:* no, until TMDB says they may. See below.

---

## Changes since this was written

**TMDB and agents (24 Dec 2026).** TMDB's API terms, 1.C, forbid using the API or its content "in connection
with, including for training, a machine learning (ML) or artificial intelligence (AI) based Application".
An agent reading TMDB matches is close enough to that to stay away from. So:

- In the app (chunk 12), the agent server leaves out film and television libraries: not listed, and refused by
  id or item reference as though they were not there. Which types those are is something a media type
  declares, not a list of names in `src/agent/`. The words beside the switch say so.
- Suggestions (13 to 15) are therefore for audiobooks and music.
- In the sandbox those types work, on made-up records only. No agent looks anything up on TMDB.

**Chunk 4b.** What the review of chunk 4 left, done before chunk 5: tracks of one album grouped as duplicates,
cursors and references that outlive a discarded scan, and smaller things.
