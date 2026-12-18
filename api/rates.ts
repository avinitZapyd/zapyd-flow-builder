/**
 * The Rates page's lead form backend (public/rates/index.html posts here, as text/plain JSON). A Vercel function.
 *
 *   kind "lookup"   is this email on the "Rate card" tab? (yes: the visitor sees the rates at once)
 *   kind "otp"      email a new email a 6-digit code through Brevo, like atlas's sign-in code
 *   kind "rates"    with the code: append name, company, email and phone to the "Rate card" tab
 *   (no kind)       a corridor request: append it to the "Requests" tab, only from an email on the "Rate card" tab
 *
 * Each new row posts a card to Slack after the reply, with what the company does and how big it is.
 *
 * Environment variables (Vercel > Settings > Environment Variables, mark them Sensitive):
 *   BREVO_API_KEY, BREVO_OTP_TEMPLATE_ID   Brevo key and a transactional template showing {{ params.email_verification_otp }}
 *   GOOGLE_SERVICE_ACCOUNT_KEY             the service account's JSON key; share the sheet with its email as Editor
 *   RATES_SHEET_ID                         the sheet's ID, from its URL: docs.google.com/spreadsheets/d/<ID>/edit
 *   SLACK_WEBHOOK_URL                      a Slack Incoming Webhook (optional: no cards without it)
 *   KV_REST_API_URL, KV_REST_API_TOKEN     Upstash Redis, added by the Vercel Marketplace integration (the
 *                                          UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN names work too)
 *
 * Spam checks: a hidden honeypot field, a time trap (`elapsed` under 2.5 s), a work email on a domain that takes mail
 * (no personal or throwaway inbox), a real phone pattern, the emailed code, and limits per email, per IP and overall.
 */
import { createHash, createSign, randomInt, timingSafeEqual } from 'node:crypto'

const RATES_TAB = 'Rate card', RATES_HEADERS = ['Received', 'Name', 'Company', 'Email', 'Phone', 'Country']
const REQUESTS_TAB = 'Requests', REQUESTS_HEADERS = ['Received', 'Country', 'Flow', 'Monthly volume', 'Website', 'Email', 'Notes']
const FLOWS: Record<string, string> = { payout: 'Payout', payin: 'Payin', both: 'Payin and payout' }
const VOLUMES = ['Under $100K', '$100K to $1M', '$1M to $10M', 'Over $10M']

const OTP_TTL = 600            // a code lasts 10 minutes
const OTP_TRIES = 5            // attempts before it must be sent again
const OTP_COOLDOWN = 60        // seconds between two codes to one email
const CODES_PER_EMAIL = 5      // an hour
const CODES_PER_IP = 10        // an hour
const CODES_PER_HOUR = 300     // for everyone: caps a flood on the Brevo quota
const POSTS_PER_IP = 40        // every 10 minutes, any kind: slows anyone guessing which emails are on the sheet
const REQUESTS_PER_HOUR = 10   // corridor requests, per IP and per email
const ROWS_FOR = 60_000        // ms an instance reuses the "Rate card" rows: the Sheets API allows 60 reads a minute

type Data = Record<string, unknown>
const env = (k: string) => process.env[k] ?? ''
const str = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max)
const reply = (body: object, status = 200) => Response.json(body, { status })
const hash = (s: string) => createHash('sha256').update(s).digest('base64url')
const fetchFor = (ms: number) => (url: string, init: RequestInit = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(ms) })
const get = fetchFor(5000)
const TOO_MANY = { ok: false, error: 'too_many_requests' }
// Runs work after the reply: Vercel keeps the function alive for a promise passed to its request context's waitUntil
// (what @vercel/functions does). Without that context, wait for it, so a Slack card is never lost
const later = async (work: Promise<void>) => {
  const ctx = (globalThis as { [k: symbol]: { get?: () => { waitUntil?: (p: Promise<void>) => void } } })[Symbol.for('@vercel/request-context')]?.get?.()
  if (ctx?.waitUntil) ctx.waitUntil(work)
  else await work
}

export async function POST(request: Request): Promise<Response> {
  // Only the Rates page posts here: a form on another site can't use a visitor's browser to send codes
  const origin = request.headers.get('origin')
  if (request.headers.get('sec-fetch-site') === 'cross-site' || (origin && !sameSite(origin, request.url))) return reply({ ok: false, error: 'forbidden' }, 403)
  let data: Data
  try {
    const text = await request.text()
    data = JSON.parse(text.length > 20000 ? '' : text || '{}')
    if (!data || typeof data !== 'object') throw new Error('not an object')
  } catch {
    return reply({ ok: false, error: 'bad_json' })
  }
  try {
    const h = request.headers, ip = (h.get('x-real-ip') || h.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown'
    return reply(await handle(data, ip, { iso: str(h.get('x-vercel-ip-country'), 2).toUpperCase(), city: header(h.get('x-vercel-ip-city')) }))
  } catch (err) {
    console.error('rates:', err)
    return reply({ ok: false, error: 'server_error' }, 500)
  }
}

// Where the visitor is, from Vercel's IP location headers ('' when unknown, as on localhost). The city is URL-encoded
type Geo = { iso: string, city: string }
const header = (v: string | null) => { try { return str(decodeURIComponent(v ?? ''), 80) } catch { return '' } }
const flag = (iso: string) => /^[A-Z]{2}$/.test(iso) ? iso.replace(/./g, ch => String.fromCodePoint(127397 + ch.charCodeAt(0))) + ' ' : ''
const countryName = (iso: string) => { try { return /^[A-Z]{2}$/.test(iso) ? new Intl.DisplayNames(['en'], { type: 'region' }).of(iso) ?? iso : '' } catch { return iso } }

const sameSite = (origin: string, url: string) => {
  try {
    const from = new URL(origin)
    return from.host === new URL(url).host || from.hostname === 'localhost' || from.hostname === '127.0.0.1'
  } catch {
    return false
  }
}

async function handle(data: Data, ip: string, geo: Geo): Promise<object> {
  // Bots fill the hidden "fax" field or send the form within a couple of seconds of opening it: pretend success and
  // store nothing. The lookup has no time trap: an autofilled email is sent at once
  if (data.fax || (data.kind !== 'lookup' && !(Number(data.elapsed) >= 2500))) return { ok: true }

  const email = str(data.email, 200).toLowerCase(), domain = email.split('@')[1]
  const problem = emailProblem(email)
  if (problem) return { ok: false, error: problem }
  if (await over(['ip:' + ip, 600, POSTS_PER_IP])) return TOO_MANY   // before any sheet read

  // Answers only yes or no: nothing stored for the email is sent back. A new email on a domain with no mail server is
  // refused here, so the page can say so before the details
  if (data.kind === 'lookup') {
    if (await knownRow(email)) return { ok: true, known: true }
    return (await takesMail(domain)) ? { ok: true, known: false } : { ok: false, error: 'no_mail_domain' }
  }

  if (data.kind === 'otp') {
    if (await knownRow(email)) return { ok: true, known: true }   // already on the sheet: no code needed
    if (!(await takesMail(domain))) return { ok: false, error: 'no_mail_domain' }
    return sendCode(email, ip)
  }

  if (data.kind === 'rates') {
    // Country is where the visitor is (by IP), not the market on screen: the form shows before any market is picked
    const name = str(data.name, 120), company = str(data.company, 120), phone = str(data.phone, 30), country = countryName(geo.iso)
    if (!name || !company) return { ok: false, error: 'missing_fields' }
    if (phoneProblem(phone)) return { ok: false, error: 'invalid_phone' }
    if (await knownRow(email)) return { ok: true }                 // signed up already (another tab): one row
    const code = await checkCode(email, str(data.code, 12))
    if (code.bad) return { ok: false, error: code.bad }
    const row = [name, company, email, phone, country]
    const at = await append(RATES_TAB, RATES_HEADERS, row).catch(async err => { await code.undo(); throw err })   // the code works again
    await redis(['SET', 'known:' + hash(email), JSON.stringify(['', ...row]), 'EX', ROWS_FOR / 1000 * 5])   // seen at once by every instance
    await later(post(() => leadCard({ name, company, email, phone, geo, at })))
    return { ok: true }
  }

  const country = str(data.country, 80), website = siteUrl(data.website), flow = String(data.flow), volume = String(data.volume)
  if (!country || !website) return { ok: false, error: 'missing_fields' }
  if (!Object.hasOwn(FLOWS, flow) || !VOLUMES.includes(volume)) return { ok: false, error: 'invalid_choice' }
  const who = await knownRow(email)
  if (!who) return { ok: false, error: 'unknown_email' }          // only someone who passed the rate card form
  if (await over(['req-ip:' + ip, 3600, REQUESTS_PER_HOUR], ['req-email:' + hash(email), 3600, REQUESTS_PER_HOUR])) return TOO_MANY
  const once = 'request:' + hash(email + ':' + country), [fresh] = await redis(['SET', once, '1', 'EX', 600, 'NX'])
  if (fresh !== 'OK') return { ok: true }                          // the same request again within 10 minutes: one row
  const notes = str(data.notes, 1000)
  const at = await append(REQUESTS_TAB, REQUESTS_HEADERS, [country, flow, volume, website, email, notes])
    .catch(async err => { await redis(['DEL', once]); throw err }) // not stored: a retry is not a repeat
  await later(post(() => corridorCard({ country, iso: str(data.iso, 2), flow, volume, website, email, notes,
    name: who[1] ?? '', company: who[2] ?? '', phone: (who[4] ?? '').replace(/^'/, ''), at })))
  return { ok: true }
}

// ── One-time code: 6 digits from a secure random source, stored only as a hash in Redis, emailed through Brevo ──
async function sendCode(email: string, ip: string): Promise<object> {
  const apiKey = env('BREVO_API_KEY'), template = Number(env('BREVO_OTP_TEMPLATE_ID'))
  if (!apiKey || !template) { console.error('BREVO_API_KEY or BREVO_OTP_TEMPLATE_ID is not set'); return { ok: false, error: 'code_unavailable' } }
  const id = hash(email), wait = 'otp-wait:' + id

  // Per IP first, before the email's keys: a sender over its limit stops here and uses up no one else's codes
  if (await over(['otp-ip:' + ip, 3600, CODES_PER_IP])) return { ok: false, error: 'too_many_codes' }
  // One code a minute per email: taking the wait key first means two posts at once can't both send. Over the email's or
  // everyone's limit, the wait is kept and marked, so posts in the next minute answer the same without counting again
  const [took, ttl, was] = await redis(['SET', wait, '1', 'EX', OTP_COOLDOWN, 'NX'], ['TTL', wait], ['GET', wait])
  if (took !== 'OK') return was === 'over' ? { ok: false, error: 'too_many_codes' } : { ok: true, sent: true, wait: Math.max(1, Number(ttl)) }
  if (await over(['otp-email:' + id, 3600, CODES_PER_EMAIL], ['otp-all', 3600, CODES_PER_HOUR])) {
    await redis(['SET', wait, 'over', 'KEEPTTL'])
    return { ok: false, error: 'too_many_codes' }
  }

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
  await redis(['SET', 'otp:' + id, hash(email + ':' + code), 'EX', OTP_TTL], ['DEL', 'otp-tries:' + id])
  try {
    const res = await fetchFor(15000)('https://api.brevo.com/v3/smtp/email', {
      method: 'POST', headers: { 'api-key': apiKey, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ to: [{ email }], templateId: template, params: { email_verification_otp: code } }),
    })
    if (!res.ok) throw new Error('Brevo ' + res.status + ': ' + (await res.text()).slice(0, 300))
  } catch (err) {
    console.error(err)
    await redis(['DEL', 'otp:' + id], ['DEL', wait])                // not sent: nothing to check, and no wait to try again
    return { ok: false, error: 'code_unavailable' }
  }
  return { ok: true, sent: true, wait: OTP_COOLDOWN }
}

// bad is '' when the code is right (and then it can't be used again), else the reason. Every attempt counts, so a
// script gets OTP_TRIES guesses per code. A new code resets the count. undo puts a used code back for the rest of its
// 10 minutes, when the row could not be stored
async function checkCode(email: string, code: string): Promise<{ bad: string, undo: () => Promise<unknown> }> {
  const id = hash(email), key = 'otp:' + id, none = async () => {}
  const [tries, , stored, left] = await redis(['INCR', 'otp-tries:' + id], ['EXPIRE', 'otp-tries:' + id, OTP_TTL, 'NX'], ['GET', key], ['PTTL', key])
  if (stored == null) return { bad: 'expired_code', undo: none }
  if (Number(tries) > OTP_TRIES) return { bad: 'too_many_tries', undo: none }
  const given = Buffer.from(hash(email + ':' + code)), want = Buffer.from(String(stored))
  if (!/^\d{6}$/.test(code) || given.length !== want.length || !timingSafeEqual(given, want)) return { bad: Number(tries) >= OTP_TRIES ? 'too_many_tries' : 'wrong_code', undo: none }
  const [gone] = await redis(['DEL', key])                          // one use: only the post that deletes it wins
  if (gone !== 1) return { bad: 'expired_code', undo: none }
  return { bad: '', undo: () => Number(left) > 0 ? redis(['SET', key, String(stored), 'PX', Number(left), 'NX'], ['DECR', 'otp-tries:' + id]).catch(() => {}) : none() }
}

// ── Upstash Redis over its REST API: one round trip per call, the replies in order ──
async function redis(...commands: (string | number)[][]): Promise<unknown[]> {
  const url = env('KV_REST_API_URL') || env('UPSTASH_REDIS_REST_URL'), token = env('KV_REST_API_TOKEN') || env('UPSTASH_REDIS_REST_TOKEN')
  const res = await get(url.replace(/\/$/, '') + '/pipeline', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(commands.map(c => c.map(String))) })
  const out = await res.json().catch(() => null) as { result?: unknown, error?: string }[] | null
  if (!res.ok || !Array.isArray(out)) throw new Error('Redis ' + res.status + ': ' + JSON.stringify(out).slice(0, 200))
  return out.map(r => { if (r.error) throw new Error('Redis: ' + r.error); return r.result })
}

// Counts one more for each [key, window in seconds, limit] in turn, and stops at the first one now over its limit
// (true): a later counter is not used up by posts an earlier one refused
async function over(...limits: [string, number, number][]): Promise<boolean> {
  for (const [key, ttl, max] of limits) {
    const [n] = await redis(['INCR', key], ['EXPIRE', key, ttl, 'NX'])
    if (Number(n) > max) return true
  }
  return false
}

// ── Google Sheet through a service account: a signed JWT buys an hour's access token ──
let token = { value: '', until: 0 }
async function sheets(path: string, init: RequestInit = {}): Promise<any> {
  if (Date.now() > token.until) {
    const key = JSON.parse(env('GOOGLE_SERVICE_ACCOUNT_KEY') || '{}') as { client_email?: string, private_key?: string }
    if (!key.client_email || !key.private_key) throw new Error('GOOGLE_SERVICE_ACCOUNT_KEY is not set')
    const now = Math.floor(Date.now() / 1000), part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
    const unsigned = part({ alg: 'RS256', typ: 'JWT' }) + '.' + part({ iss: key.client_email, scope: 'https://www.googleapis.com/auth/spreadsheets',
      aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })
    const jwt = unsigned + '.' + createSign('RSA-SHA256').update(unsigned).sign(key.private_key, 'base64url')
    const res = await get('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }) })
    const out = await res.json() as { access_token?: string, expires_in?: number }
    if (!res.ok || !out.access_token) throw new Error('Google token ' + res.status + ': ' + JSON.stringify(out).slice(0, 200))
    token = { value: out.access_token, until: Date.now() + ((out.expires_in ?? 3600) - 300) * 1000 }
  }
  const res = await get('https://sheets.googleapis.com/v4/spreadsheets/' + env('RATES_SHEET_ID') + path,
    { ...init, headers: { authorization: 'Bearer ' + token.value, 'content-type': 'application/json' } })
  if (!res.ok) throw new Error('Sheets ' + res.status + ': ' + (await res.text()).slice(0, 300))
  return res.json()
}

// The sheet's time zone and each tab's id (for "Open in sheet" links), read once per instance and again when a tab is
// missing (another instance may have made it)
let book: { tz: string, tabs: Record<string, number> } | null = null
async function sheetInfo(tab = '') {
  if (!book || (tab && !Object.hasOwn(book.tabs, tab))) {
    const out = await sheets('?fields=properties.timeZone,sheets.properties(sheetId,title)') as { properties: { timeZone: string }, sheets: { properties: { sheetId: number, title: string } }[] }
    book = { tz: out.properties.timeZone, tabs: Object.fromEntries(out.sheets.map(s => [s.properties.title, s.properties.sheetId])) }
  }
  return book
}
const range = (tab: string, cells: string) => '/values/' + encodeURIComponent("'" + tab + "'!" + cells)

// The "Rate card" row (Received, Name, Company, Email, Phone, Country) whose email is this one, or null. An instance
// reads the tab at most once a minute (posts at the same moment share the read); a row added since is in Redis
let rateRows = { at: 0, rows: Promise.resolve([] as string[][]) }
async function knownRow(email: string): Promise<string[] | null> {
  const [added] = await redis(['GET', 'known:' + hash(email)])
  if (added) return JSON.parse(String(added))
  if (Date.now() - rateRows.at > ROWS_FOR) {
    const read = (async () => Object.hasOwn((await sheetInfo(RATES_TAB)).tabs, RATES_TAB)
      ? ((await sheets(range(RATES_TAB, 'A2:F'))).values ?? []) as string[][] : [])()
    rateRows = { at: Date.now(), rows: read }
    read.catch(() => { if (rateRows.rows === read) rateRows.at = 0 })   // a failed read is not kept
  }
  const rows = await rateRows.rows
  for (let i = rows.length - 1; i >= 0; i--) if (String(rows[i][3] ?? '').trim().toLowerCase() === email) return rows[i]
  return null
}

// Appends [now, ...cells] to a tab (made, with its header row, the first time) and returns where it landed. The date
// goes in as typed, so it becomes a date; every visitor cell goes in as text (a leading ', which Sheets hides), so
// none is read as a formula, number or date
async function append(tab: string, headers: string[], cells: string[]): Promise<{ gid: number, row: number }> {
  const info = await sheetInfo(tab)
  if (!Object.hasOwn(info.tabs, tab)) {
    const out = await sheets(':batchUpdate', { method: 'POST', body: JSON.stringify({ requests: [{ addSheet: { properties: { title: tab, gridProperties: { frozenRowCount: 1 } } } }] }) })
    info.tabs[tab] = out.replies[0].addSheet.properties.sheetId
    await sheets(range(tab, 'A1') + ':append?valueInputOption=RAW', { method: 'POST', body: JSON.stringify({ values: [headers] }) })
  }
  const now = new Date().toLocaleString('sv-SE', { timeZone: info.tz, hour12: false })   // 2026-12-16 11:09:52
  const out = await sheets(range(tab, 'A1') + ':append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS',
    { method: 'POST', body: JSON.stringify({ values: [[now, ...cells.map(c => c && "'" + c)]] }) })
  return { gid: info.tabs[tab], row: Number(/(\d+)$/.exec(out.updates.updatedRange)?.[1]) }
}

// ── Mail check: a work email's domain must take email. MX records over Google's DNS-over-HTTPS, cached 6 hours.
// False only when DNS answered and the domain takes no mail; a DNS outage lets the visitor through ──
async function takesMail(domain: string): Promise<boolean> {
  const [hit] = await redis(['GET', 'mx:' + domain])
  if (hit != null) return hit === '1'
  try {
    const res = await get('https://dns.google/resolve?type=MX&name=' + encodeURIComponent(domain))
    const out = await res.json() as { Status: number, Answer?: { type: number, data: string }[] }
    if (!res.ok || (out.Status !== 0 && out.Status !== 3)) return true                       // 3: no such domain
    const mail = (out.Answer ?? []).some(a => a.type === 15 && a.data.split(' ').pop() !== '.')   // "0 ." takes no mail
    await redis(['SET', 'mx:' + domain, mail ? '1' : '0', 'EX', 21600])
    return mail
  } catch {
    return true
  }
}

// ── Company profile for the card: what it does and how big it is, from free sources with no key, cached 6 hours. Any
// failure leaves a gap. Wikidata knows well-known companies (headcount, industry, founded, HQ, LinkedIn); the
// description comes from the company's own website first. For the rest, the LinkedIn button searches by name ──
type Company = { size: string, industry: string, founded: string, hq: string, about: string, linkedin: string }
async function company(domain: string, name: string): Promise<Company> {
  const [hit] = await redis(['GET', 'about:' + domain]).catch(() => [null])
  if (hit) return JSON.parse(String(hit))
  const [wd, site] = await Promise.all([wikidata(domain), siteDescription(domain)])
  const out = {
    size: wd.count ? 'About ' + wd.count.toLocaleString('en-US') + ' employees' : '',
    industry: wd.industry, founded: wd.founded, hq: wd.hq, about: site || wd.description,
    linkedin: wd.linkedin ? 'https://www.linkedin.com/company/' + encodeURIComponent(wd.linkedin) + '/'
      : 'https://www.linkedin.com/search/results/companies/?keywords=' + encodeURIComponent(name || domain),
  }
  await redis(['SET', 'about:' + domain, JSON.stringify(out), 'EX', 21600]).catch(() => {})
  return out
}

// Wikidata's entry whose official website is this domain
async function wikidata(domain: string) {
  const none = { count: 0, industry: '', founded: '', hq: '', linkedin: '', description: '' }
  const sites = ['https://', 'https://www.', 'http://', 'http://www.'].map(p => '<' + p + domain + '> <' + p + domain + '/>').join(' ')
  const query = 'SELECT ?description ?employees ?industryLabel ?inception ?hqLabel ?linkedin WHERE { VALUES ?site { ' + sites + ' } ' +
    '?item wdt:P856 ?site . OPTIONAL { ?item schema:description ?description FILTER(LANG(?description) = "en") } ' +
    'OPTIONAL { ?item p:P1128 ?st . ?st ps:P1128 ?employees . OPTIONAL { ?st pq:P585 ?at } } OPTIONAL { ?item wdt:P452 ?industry } ' +
    'OPTIONAL { ?item wdt:P571 ?inception } OPTIONAL { ?item wdt:P159 ?hq } OPTIONAL { ?item wdt:P4264 ?linkedin } ' +
    'SERVICE wikibase:label { bd:serviceParam wikibase:language "en" } } ORDER BY DESC(BOUND(?employees)) DESC(?at) DESC(BOUND(?industryLabel)) LIMIT 1'
  try {
    // Wikidata asks every client to name itself in the User-Agent
    const res = await get('https://query.wikidata.org/sparql?format=json&query=' + encodeURIComponent(query),
      { headers: { accept: 'application/sparql-results+json', 'user-agent': 'zapyd-rates-card/1.0' } })
    if (!res.ok) return none
    const b = ((await res.json()) as { results: { bindings: Record<string, { value: string }>[] } }).results.bindings[0] ?? {}
    const v = (k: string) => b[k]?.value ?? '', cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
    return { count: Number(v('employees')) || 0, industry: cap(v('industryLabel')), founded: /^\d{4}/.exec(v('inception'))?.[0] ?? '',
      hq: /^Q\d+$/.test(v('hqLabel')) ? '' : v('hqLabel'), linkedin: v('linkedin'), description: cap(v('description')) }
  } catch {
    return none
  }
}

// The company's own one-line description: the meta description (or og:description) of its home page. Follows up to 3
// redirects, each to a public https host by name (no IP, port or local name), and reads at most 200 KB
async function siteDescription(domain: string): Promise<string> {
  try {
    let url = new URL('https://' + domain), res: Response | undefined
    for (let hop = 0; hop <= 3; hop++) {
      if (url.protocol !== 'https:' || url.port || url.username || !/\.[a-z]{2,}$/i.test(url.hostname) || /\.(localhost|local|internal)$/i.test(url.hostname)) return ''
      res = await get(url.href, { redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0 (compatible; zapyd-rates-card/1.0)' } })
      const to = res.headers.get('location')
      if (res.status < 300 || res.status > 399 || !to) break
      await res.body?.cancel()
      url = new URL(to, url)
    }
    if (!res?.ok || !res.body || !/html/i.test(res.headers.get('content-type') ?? '')) return ''
    const reader = res.body.getReader(), utf8 = new TextDecoder()
    let head = ''
    while (head.length < 200000) {
      const { done, value } = await reader.read()
      if (done) break
      head += utf8.decode(value, { stream: true })
    }
    await reader.cancel().catch(() => {})
    head = head.slice(0, 200000)
    const tag = (head.match(/<meta\b[^>]*>/gi) ?? []).find(t => /(name|property)\s*=\s*["'](og:)?description["']/i.test(t)) ?? ''
    const m = /content\s*=\s*"([^"]*)"|content\s*=\s*'([^']*)'/i.exec(tag)
    const text = m ? (m[1] ?? m[2]).replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim() : ''
    return text.length >= 20 ? text : ''
  } catch {
    return ''
  }
}

// ── Slack: one Block Kit card per new row, to the SLACK_WEBHOOK_URL channel, sent after the reply. A failed post
// never fails the form ──
type Row = { gid: number, row: number }
type Lead = { name: string, company: string, email: string, phone: string, geo: Geo, at: Row }
type Corridor = { country: string, iso: string, flow: string, volume: string, website: string, email: string, notes: string, name: string, company: string, phone: string, at: Row }
type Block = Record<string, unknown>
type Card = { text: string, blocks: Block[] }

async function leadCard(d: Lead): Promise<Card> {
  const domain = d.email.split('@')[1], co = await company(domain, d.company)
  return {
    text: esc('New rate card sign-up: ' + d.name + ', ' + d.company + ' (' + d.email + ')'),
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: 'New rate card sign-up', emoji: true } },
      withLogo({ type: 'section', text: { type: 'mrkdwn', text: contact(d.name, d.company, d.email, 'https://' + domain, d.phone) } }, domain),
      ...profile(co, [field('Visitor location (by IP)', esc(flag(d.geo.iso) + [d.geo.city, countryName(d.geo.iso)].filter(Boolean).join(', ')))]),
      await stamp(d.at, RATES_TAB, 'Email verified with a one-time code'),
      buttons(d.at, 'Visit ' + domain, 'https://' + domain, co.linkedin),
    ],
  }
}

async function corridorCard(d: Corridor): Promise<Card> {
  const host = d.website.replace(/^https?:\/\//i, '').replace(/^www\./i, '').split(/[/?#]/)[0], co = await company(host, d.company)
  const blocks: Block[] = [
    { type: 'header', text: { type: 'plain_text', text: flag(d.iso.toUpperCase()) + 'Corridor request: ' + d.country, emoji: true } },
    withLogo({ type: 'section', text: { type: 'mrkdwn', text: contact(d.name, d.company || host, d.email, d.website, d.phone) } }, host),
    { type: 'section', fields: [field('Flow', FLOWS[d.flow]), field('Monthly volume', esc(d.volume))] },
    ...profile(co, []),
  ]
  if (d.notes) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: ('*Note*\n' + esc(d.notes).split('\n').map(l => '>' + l).join('\n')).slice(0, 2900) } })
  blocks.push(await stamp(d.at, REQUESTS_TAB, 'Signed up on the rate card'), buttons(d.at, 'Visit ' + host, d.website, co.linkedin))
  return { text: esc('Corridor request: ' + d.country + ' (' + FLOWS[d.flow] + ', ' + d.volume + ') from ' + d.email), blocks }
}

// One line each: name, company, email, website, phone
const contact = (name: string, company: string, email: string, site: string, phone: string) => ['*' + esc(name || email) + '*', esc(company),
  '<mailto:' + email + '|' + esc(email) + '>', '<' + esc(site) + '|' + esc(site.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/$/, '')) + '>',
  esc(phone)].filter(Boolean).join('\n')
// "What they do" and the company facts that are known (size, industry, founded, HQ), then any extra fields
const profile = (co: Company, extra: { type: string, text: string }[]): Block[] => {
  const facts = ([['Company size', co.size], ['Industry', co.industry], ['Founded', co.founded], ['Headquarters', co.hq]] as const)
    .filter(f => f[1]).map(f => field(f[0], esc(f[1]))).concat(extra)
  return [
    ...(co.about ? [{ type: 'section', text: { type: 'mrkdwn', text: '*What they do*\n' + esc(co.about).slice(0, 600) } }] : []),
    ...(facts.length ? [{ type: 'section', fields: facts.slice(0, 10) }] : []),
  ]
}
const field = (label: string, value: string) => ({ type: 'mrkdwn', text: '*' + label + '*\n' + (value || '-') })
// The company's favicon beside the summary (dropped again if Slack can't fetch it, see post)
const withLogo = (block: Record<string, unknown>, domain: string) => ({ ...block, accessory: { type: 'image', alt_text: domain,
  image_url: 'https://www.google.com/s2/favicons?domain=' + encodeURIComponent(domain) + '&sz=128' } })
const stamp = async (at: Row, tab: string, note: string) => {
  const when = new Date().toLocaleString('en-GB', { timeZone: (await sheetInfo()).tz, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' })
  return { type: 'context', elements: [{ type: 'mrkdwn', text: note + '  ·  ' + when + '  ·  ' + tab + ' tab, row ' + at.row }] }
}
const buttons = (at: Row, text: string, url: string, linkedin: string) => ({ type: 'actions', elements: [
  { type: 'button', style: 'primary', text: { type: 'plain_text', text: 'Open in sheet' },
    url: 'https://docs.google.com/spreadsheets/d/' + env('RATES_SHEET_ID') + '/edit#gid=' + at.gid + '&range=A' + at.row },
  { type: 'button', text: { type: 'plain_text', text: text.slice(0, 75) }, url },
  ...(linkedin ? [{ type: 'button', text: { type: 'plain_text', text: 'LinkedIn' }, url: linkedin }] : []),
] })
// Slack mrkdwn: escape the three control characters, so visitor text can't add links or @channel
const esc = (s: string) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

async function post(make: () => Promise<Card>): Promise<void> {
  const url = env('SLACK_WEBHOOK_URL')
  if (!url) return
  try {
    const card = await make()
    const send = (body: Card) => fetchFor(10000)(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    let res = await send(card)
    if (!res.ok) res = await send({ ...card, blocks: card.blocks.map(b => ({ ...b, accessory: undefined })) })   // most often a logo Slack couldn't fetch (JSON drops undefined)
    if (!res.ok) console.error('Slack ' + res.status + ': ' + (await res.text()).slice(0, 300))
  } catch (err) {
    console.error('Slack:', err)
  }
}

// ── The page's checks again (public/rates/index.html), since anyone can post here: a work email, not a personal or
// throwaway inbox (a personal provider is matched by its name on a country domain too: yahoo.co.uk, gmx.de); a phone
// as +<country code> <number>, 7 to 15 digits, not one repeated digit or a 0123456789 run ──
const FREE_MAIL = new Set(('gmail googlemail yahoo ymail rocketmail hotmail outlook live msn windowslive passport icloud me mac aol aim ' +
  'proton protonmail pm gmx yandex ya zoho zohomail rediffmail rediff indiatimes mail email inbox tutanota tuta ' +
  'tutamail fastmail hey duck skiff posteo mailbox mailfence runbox disroot riseup lycos excite juno usa web qq ' +
  '163 126 139 189 yeah sina sohu aliyun foxmail naver daum hanmail nate rambler seznam libero virgilio tiscali ' +
  'wanadoo freenet arcor bigpond optusnet ntlworld btinternet abv ukr bk list comcast.net verizon.net att.net ' +
  'sbcglobal.net bellsouth.net earthlink.net netzero.net optonline.net cox.net charter.net shaw.ca rogers.com ' +
  'sympatico.ca telus.net xtra.co.nz sky.com virginmedia.com talktalk.net blueyonder.co.uk orange.fr sfr.fr ' +
  'free.fr alice.it laposte.net t-online.de wp.pl o2.pl op.pl onet.pl interia.pl centrum.cz vsnl.net').split(' '))
const DISPOSABLE = new Set(('mailinator guerrillamail guerrillamailblock pokemail spam4 sharklasers grr 10minutemail 20minutemail ' +
  '30minutemail minuteinbox tempmail temp-mail tempmailo tempmailaddress tempail tmail tmpmail tmpeml emltmp ' +
  'mailtemp yopmail trashmail trash-mail mytrashmail trashmailer wegwerfmail getnada nada dispostable maildrop ' +
  'mailnesia mailsac mailnull harakirimail throwawaymail throwam fakeinbox fakemail fakemailgenerator emailfake ' +
  'mintemail mohmal emailondeck emailnator tempr discard spamgourmet spamex burnermail moakt 33mail mytemp ' +
  'tempinbox mailcatch spambox mailpoof inboxkitten 1secmail dropmail crazymailing mailexpire incognitomail ' +
  'deadaddress mailmetrash jetable getairmail mail7 byom luxusmail linshiyouxiang armyspy cuvox dayrep einrot ' +
  'fleckens gustr jourrapide rhyta superrito teleworm').split(' '))

function emailProblem(email: string): string {
  const m = /^[a-z0-9](?:[a-z0-9._%+'-]{0,62}[a-z0-9])?@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24})$/.exec(email)
  if (!m || email.includes('..')) return 'invalid_email'
  const domain = m[1], [name, ...rest] = domain.split('.')
  if (/\.(test|example|invalid|localhost|local)$/.test(domain) || /^example\.(com|net|org)$/.test(domain)) return 'invalid_email'
  if (DISPOSABLE.has(name)) return 'disposable_email'
  if (FREE_MAIL.has(domain) || (FREE_MAIL.has(name) && /^(?:(?:co|com|net|org|ac)\.)?[a-z]{2,3}$/.test(rest.join('.')))) return 'personal_email'
  return ''
}

function phoneProblem(phone: string): string {
  const m = /^\+(\d{1,4}) ([\d\s().-]+)$/.exec(phone)
  if (!m) return 'invalid_phone'
  const n = m[2].replace(/\D/g, ''), all = m[1] + n
  if (all.length < 7 || all.length > 15 || /^(\d)\1+$/.test(n)) return 'invalid_phone'
  if (n.length >= 7 && ('01234567890123456789'.includes(n) || '98765432109876543210'.includes(n))) return 'invalid_phone'
  return ''
}

// A company website as https://host/..., or '' (no Slack link markup, and a host with a letter TLD, not an IP)
function siteUrl(v: unknown): string {
  let s = str(v, 300)
  if (!s) return ''
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s
  return /^https?:\/\/[^\s/?#]+\.[a-z]{2,}(?:[/?#]\S*)?$/i.test(s) && !/[<>|"]/.test(s) ? s : ''
}
