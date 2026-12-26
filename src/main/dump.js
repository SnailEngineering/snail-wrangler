// Folders that things are put in until somebody sorts them. What is in one has nothing to do
// with the rest of it.
const DUMP_RE = /^(?:(?:my )?(?:unsorted|unfiled|uncategori[sz]ed|misc|miscellaneous|downloads?|downloaded|incoming|inbox|te?mp|to sort|to be sorted|sort(?: me| later| this)?|loose|unknown(?: albums?| artists?)?|no album)(?: (?:music|songs|tracks|files|mp3s?|albums?))?|(?:new|untitled) folder(?: \d+)?)$/

const isDump = name => DUMP_RE.test(String(name ?? '').normalize('NFKC').toLowerCase().replace(/&/g, ' and ').replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim())

module.exports = { isDump }
