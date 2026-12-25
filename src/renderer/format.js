// Dates as the home screen says them: "Today, 7:19 PM", "Yesterday, 10:42 PM",
// then a plain date once it stops being recent enough for that to help.

const time = d => d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })

export function scanTime(iso) {
  if (!iso) return 'Never'
  const then = new Date(iso)
  if (Number.isNaN(then.getTime())) return 'Never'

  const midnight = new Date()
  midnight.setHours(0, 0, 0, 0)
  const days = Math.floor((midnight - then) / 86_400_000)

  if (days < 0) return `Today, ${time(then)}`
  if (days < 1) return `Yesterday, ${time(then)}`
  const sameYear = then.getFullYear() === new Date().getFullYear()
  return `${then.toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }),
  })}, ${time(then)}`
}

export const count = n => (n == null ? '—' : Number(n).toLocaleString())

// A size on disk, the way Finder says it.
export function size(bytes) {
  if (bytes < 1000) return `${bytes} byte${bytes === 1 ? '' : 's'}`
  const units = ['KB', 'MB', 'GB', 'TB']
  let n = bytes / 1000
  let i = 0
  // What would be written as 1000 is one of the next.
  while (n >= 999.5 && i < units.length - 1) { n /= 1000; i++ }
  return `${n.toFixed(i === 0 || n >= 99.95 ? 0 : 1)} ${units[i]}`
}
