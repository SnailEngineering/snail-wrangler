// What a show's folder says beside its name, in brackets: "Star Barge (2003)",
// "Ghost House (UK)", "Star Barge {tmdb-2}", "[tvdbid-81]". It is there to say which of
// two shows of one name this is, so it chooses the show, and is no part of what is
// searched for.

const YEAR_RE = /\s*[([]((?:19|20)\d{2})[)\]]/
const ID_RE = /\s*[{([](tmdb|tvdb|imdb)(?:id)?[-=: ]\s*(tt\d+|\d+)[})\]]/gi
// As they are written after a show's name. "(TV)" and "(HD)" are no countries.
const COUNTRIES = {
  US: 'US', USA: 'US', UK: 'GB', GB: 'GB', AU: 'AU', NZ: 'NZ', CA: 'CA', IE: 'IE', DE: 'DE', FR: 'FR', NL: 'NL', BE: 'BE',
  SE: 'SE', NO: 'NO', DK: 'DK', FI: 'FI', JP: 'JP', KR: 'KR', IN: 'IN', ES: 'ES', IT: 'IT', BR: 'BR', MX: 'MX', ZA: 'ZA',
}
const COUNTRY_RE = new RegExp(String.raw`\s*[([](${Object.keys(COUNTRIES).join('|')})[)\]]`)

function parseShowFolder(folder) {
  let title = String(folder ?? '')
  const ids = {}
  title = title.replace(ID_RE, (_, of, id) => { ids[of.toLowerCase()] ??= id; return ' ' })
  const year = YEAR_RE.exec(title)?.[1] ?? null
  if (year) title = title.replace(YEAR_RE, ' ')
  const country = COUNTRIES[COUNTRY_RE.exec(title)?.[1]] ?? null
  if (country) title = title.replace(COUNTRY_RE, ' ')
  title = title.replace(/\s+/g, ' ').trim()
  // A show that is called nothing else, "(1999)".
  return { title: title || String(folder ?? ''), year, country, ids, states: !!(year || country || Object.keys(ids).length > 0) }
}

const yearsApart = (a, b) => Math.abs(Number(a) - Number(b))

// Whether a show is one the folder can mean. True, false, or null where it says
// something that is not known of the show. A year may be one out: a show that began in
// December in one country began in January in the next.
function isMeant(said, show) {
  if (said.ids.tmdb) return said.ids.tmdb === String(show.showId)
  if (said.year && show.showYear && yearsApart(said.year, show.showYear) > 1) return false
  // TMDB has some of them called "Ghost House (UK)".
  const countries = [...(show.countries ?? []), parseShowFolder(show.showName).country].filter(Boolean)
  if (said.country && countries.length > 0 && !countries.includes(said.country)) return false
  if (said.ids.tvdb || said.ids.imdb || (said.year && !show.showYear) || (said.country && countries.length === 0)) return null
  return true
}

module.exports = { parseShowFolder, isMeant, yearsApart }
