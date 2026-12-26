// The settings of the app itself, as opposed to one library's: what each is called, what it
// may be, and what it is until somebody says otherwise. The screen is made from this and
// the main process saves nothing that is not in it.
//
// What keeps files safe is not among them. There is no setting that moves anything unasked,
// or that counts a match below 90% as sure.

const days = n => ({ value: n, label: `${n} days` })

export const APP_SETTINGS = [
  {
    id: 'theme',
    label: 'Appearance',
    help: 'Auto follows your computer.',
    default: 'system',
    options: [{ value: 'system', label: 'Auto' }, { value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }],
  },
  {
    id: 'mediaServer',
    label: 'Media server',
    help: 'New libraries start with the layout this server reads best. Existing ones keep theirs until you change them.',
    default: 'none',
    options: [
      { value: 'none', label: 'Not set' }, { value: 'jellyfin', label: 'Jellyfin' },
      { value: 'plex', label: 'Plex' }, { value: 'emby', label: 'Emby' },
    ],
  },
  {
    id: 'safeConfidence',
    label: 'What counts as a safe fix',
    help: '“Select safe fixes” takes only matches at least this sure. Everything else can still be approved by hand.',
    default: 0.9,
    options: [
      { value: 0.9, label: '90% sure or more' }, { value: 0.95, label: '95% sure or more' },
      { value: 1, label: 'Only 100% matches' },
    ],
  },
  {
    id: 'keepScans',
    label: 'Scans kept for each library',
    help: 'Older ones are dropped when a new scan finishes. Move history is separate, and is always kept.',
    default: 3,
    options: [1, 3, 5, 10].map(n => ({ value: n, label: n === 1 ? 'Only the newest' : `The newest ${n}` })),
  },
  {
    id: 'cacheDays',
    label: 'Look things up again after',
    help: 'Saved lookups older than this are still used at once, and refreshed in the background for the next scan.',
    default: 90,
    options: [days(30), days(90), days(180), { value: 365, label: 'A year' }],
  },
]

export const defaultSettings = () => Object.fromEntries(APP_SETTINGS.map(s => [s.id, s.default]))

export const isSetting = id => APP_SETTINGS.some(s => s.id === id)
export const isChoice = (id, value) => !!APP_SETTINGS.find(s => s.id === id)?.options.some(o => o.value === value)

// The preset a type has for a server, where it has one that says so and `layout` is not
// already one of them. A pattern somebody wrote is theirs, and nothing is said of it.
export function layoutForServer(type, server, layout = null) {
  const templates = type?.templates ?? []
  const now = layout == null ? templates[0] : templates.find(t => t.id === layout)
  if (!now || now.servers?.includes(server)) return null
  return templates.find(t => t.servers?.includes(server)) ?? null
}
