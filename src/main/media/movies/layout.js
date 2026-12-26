// What a movie library's folder layout is made of: the tokens a pattern can
// use, and the presets a library can be pointed at.
//
// Every group is written with its punctuation inside the braces —
// `{ ({year})}` rather than ` ({year})` — so a film with nothing to put there
// gets no stranded "()" either. That is the same rule that makes the edition
// and the id disappear when a folder has neither.

const TOKENS = [
  { id: 'title', label: 'Title', help: 'The title as the provider spells it', fallback: 'Unknown Title' },
  { id: 'year', label: 'Year', help: 'Year of release — what a media server matches on' },
  { id: 'edition', label: 'Edition', help: "The cut, when the folder names one — Director's Cut" },
  { id: 'imdbId', label: 'IMDb ID', help: 'tt1375666' },
  { id: 'tmdbId', label: 'TMDB ID', help: '27205' },
]

// Plex has the edition in a tag of its own, before the id. Jellyfin and Emby do not
// read that tag: to them a cut is what follows the name and a dash, and it comes last. A library holding two cuts of one film needs it somewhere: without
// it both folders propose the same destination and preflight refuses the pair.
//
// `servers` are those that read all of it: a preset with an edition tag is Plex's alone.
const TEMPLATES = [
  {
    id: 'plex',
    servers: ['plex'],
    label: 'Title (Year)',
    help: 'What Plex and Jellyfin both read. The year is what tells two films of one name apart. A cut is written as Plex reads it: {edition-Extended}.',
    pattern: '{title}{ ({year})}{ {edition-{edition}}}',
  },
  {
    id: 'plex-imdb',
    servers: ['plex'],
    label: 'Title (Year) {imdb-tt…}',
    help: 'Adds the IMDb id, so a match is never guessed from the name again.',
    pattern: '{title}{ ({year})}{ {edition-{edition}}}{ {imdb-{imdbId}}}',
  },
  {
    id: 'jellyfin',
    servers: ['jellyfin', 'emby'],
    label: 'Title (Year) - Edition',
    help: 'For Jellyfin and Emby. A cut is written in plain words behind a dash: Title (Year) - Extended.',
    pattern: '{title}{ ({year})}{ - {edition}}',
  },
  {
    id: 'jellyfin-tmdb',
    servers: ['jellyfin', 'emby'],
    label: 'Title (Year) [tmdbid-…]',
    help: "Jellyfin's own id form, for libraries that follow its documentation.",
    pattern: '{title}{ ({year})}{ [tmdbid-{tmdbId}]}{ - {edition}}',
  },
]

const DEFAULT_PATTERN = TEMPLATES[0].pattern

module.exports = { TOKENS, TEMPLATES, DEFAULT_PATTERN }
