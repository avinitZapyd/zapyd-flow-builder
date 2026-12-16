/**
 * Endpoint for the rates page: appends each request-access form to the "Requests" tab and each rate card
 * form (kind "rates": name, company, email, phone) to the "Rate card" tab of the same Google Sheet. The rate card
 * form asks for the email first (kind "lookup"): an email already on the "Rate card" tab sees the rates at once. A new
 * email gets a 6-digit code by email (kind "otp", sent through Brevo like atlas's sign-in code), and its row is stored
 * only when the "rates" post carries that code. A corridor request is taken only from an email on the "Rate card" tab.
 * Each new row posts a card to Slack, a few seconds later, with what the company does and how big it is.
 *
 * Setup (about 10 minutes):
 *   1. Create a Google Sheet. Open Extensions > Apps Script, delete the sample code and paste this file.
 *   2. Project Settings > Script Properties (the script also calls dns.google, Wikidata and the company's website, no key):
 *        BREVO_API_KEY          Brevo API key (the one atlas uses works)
 *        BREVO_OTP_TEMPLATE_ID  a Brevo transactional template that shows {{ params.email_verification_otp }}
 *        SLACK_WEBHOOK_URL      a Slack Incoming Webhook for the channel that gets the cards (optional)
 *        PDL_API_KEY            a People Data Labs key, free for 100 companies a month at peopledatalabs.com (optional):
 *                               adds headcount, industry, founding year and LinkedIn for companies Wikidata doesn't know
 *   3. Deploy > New deployment > type "Web app". Execute as: Me. Who has access: Anyone. Deploy and authorise (the
 *      script asks for external requests and for triggers: the Slack card is sent by a one-off trigger).
 *   4. Copy the web app URL (ends in /exec) into REQUEST_URL in public/rates/index.html.
 *   After editing this script, use Deploy > Manage deployments > Edit > New version, or the URL keeps serving
 *   the old code. Deploy the script before the page: the page asks for a code the old script never sends.
 *
 * The page posts JSON as text/plain (a simple request, so no CORS preflight) and expects { ok: true }. Spam: a hidden
 * honeypot field, a time trap (`elapsed` under 2.5 s), the page's work email and phone checks, the emailed code, and
 * one corridor row per person and country every 10 minutes (a rate card row needs a new code each time).
 */
const SHEET_NAME = 'Requests'
const HEADERS = ['Received', 'Country', 'Flow', 'Monthly volume', 'Website', 'Email', 'Notes']
const RATES_SHEET = 'Rate card'
const RATES_HEADERS = ['Received', 'Name', 'Company', 'Email', 'Phone', 'Country']
const FLOWS = ['payout', 'payin', 'both']
const VOLUMES = ['Under $100K', '$100K to $1M', '$1M to $10M', 'Over $10M']

const OTP_TTL = 600          // a code lasts 10 minutes
const OTP_TRIES = 5          // wrong codes before it must be sent again
const OTP_COOLDOWN = 60      // seconds between two codes to one email
const OTP_PER_HOUR = 5       // codes to one email in an hour
const OTP_ALL_PER_HOUR = 200 // codes to everyone in an hour: caps a flood on the Brevo quota

function doPost(e) {
  let data
  try { data = JSON.parse((e && e.postData && e.postData.contents) || '{}') } catch (err) { return reply({ ok: false, error: 'bad_json' }) }

  // Bots fill the hidden "fax" field or send the form within a couple of seconds of opening it: pretend success and
  // store nothing. The lookup has no time trap: an autofilled email is sent at once
  if (data.fax || (data.kind !== 'lookup' && Number(data.elapsed) < 2500)) return reply({ ok: true })

  const email = clean(data.email, 200).toLowerCase()
  const problem = emailProblem(email)
  if (problem) return reply({ ok: false, error: problem })

  // Answers only yes or no: nothing stored for the email is sent back. A new email on a domain with no mail server
  // is refused here, so the page can say so before the details
  if (data.kind === 'lookup') {
    if (knownRow(email)) return reply({ ok: true, known: true })
    return reply(mailHosts(email.split('@')[1]) ? { ok: true, known: false } : { ok: false, error: 'no_mail_domain' })
  }

  if (data.kind === 'otp') {
    if (knownRow(email)) return reply({ ok: true, known: true })   // already on the sheet: no code needed
    if (!mailHosts(email.split('@')[1])) return reply({ ok: false, error: 'no_mail_domain' })
    return reply(sendCode(email))
  }

  if (data.kind === 'rates') {
    const phone = clean(data.phone, 30)
    if (!clean(data.name, 120) || !clean(data.company, 120)) return reply({ ok: false, error: 'missing_fields' })
    if (phoneProblem(phone)) return reply({ ok: false, error: 'invalid_phone' })
    if (knownRow(email)) return reply({ ok: true })                 // signed up already (another tab): one row
    const bad = checkCode(email, clean(data.code, 12))
    if (bad) return reply({ ok: false, error: bad })
    const row = [new Date(), cell(data.name, 120), cell(data.company, 120), cell(email, 200), cell(phone, 30), cell(data.country, 80)]
    const at = append(RATES_SHEET, RATES_HEADERS, row)
    queueCard({ kind: 'lead', name: clean(data.name, 120), company: clean(data.company, 120), email: email, phone: phone, country: clean(data.country, 80), tab: RATES_SHEET, row: at.row })
    return reply({ ok: true })
  }

  const website = siteUrl(data.website)
  if (!clean(data.country, 80) || !website) return reply({ ok: false, error: 'missing_fields' })
  if (FLOWS.indexOf(data.flow) < 0 || VOLUMES.indexOf(data.volume) < 0) return reply({ ok: false, error: 'invalid_choice' })
  const who = knownRow(email)
  if (!who) return reply({ ok: false, error: 'unknown_email' })     // only someone who passed the rate card form

  if (seen('request:' + email + ':' + clean(data.country, 80))) return reply({ ok: true })
  const at = append(SHEET_NAME, HEADERS, [
    new Date(), cell(data.country, 80), data.flow, data.volume, website, cell(email, 200), cell(data.notes, 1000),
  ])
  queueCard({ kind: 'corridor', country: clean(data.country, 80), iso: clean(data.iso, 2), flow: data.flow, volume: data.volume, website: website,
    email: email, notes: clean(data.notes, 1000), name: String(who[1]), company: String(who[2]), phone: String(who[4]).replace(/^'/, ''), tab: SHEET_NAME, row: at.row })
  return reply({ ok: true })
}

// ── One-time code: 6 digits, stored only as a hash in the script cache, emailed through Brevo ──
function sendCode(email) {
  const props = PropertiesService.getScriptProperties()
  const apiKey = props.getProperty('BREVO_API_KEY'), template = Number(props.getProperty('BREVO_OTP_TEMPLATE_ID'))
  if (!apiKey || !template) { console.error('BREVO_API_KEY or BREVO_OTP_TEMPLATE_ID is not set'); return { ok: false, error: 'code_unavailable' } }

  // Under the lock: the cooldown, the counters and the new code, so a wrong guess checked at the same time can't write
  // the old code back over the new one. The email goes out after the lock is released (Brevo can take a second or two)
  const cache = CacheService.getScriptCache(), key = 'otp:' + hash(email), lock = LockService.getScriptLock()
  let code
  lock.waitLock(10000)
  try {
    const last = JSON.parse(cache.get(key) || 'null')
    if (last && Date.now() - last.t < OTP_COOLDOWN * 1000) return { ok: true, sent: true, wait: Math.ceil(OTP_COOLDOWN - (Date.now() - last.t) / 1000) }
    if (count('otp-sends:' + hash(email), 3600) > OTP_PER_HOUR || count('otp-sends:all', 3600) > OTP_ALL_PER_HOUR) return { ok: false, error: 'too_many_codes' }
    // A UUID comes from a secure random source; Math.random does not
    code = String(parseInt(Utilities.getUuid().replace(/-/g, '').slice(0, 12), 16) % 1000000).padStart(6, '0')
    cache.put(key, JSON.stringify({ h: hash(email + ':' + code), n: 0, t: Date.now() }), OTP_TTL)
  } finally {
    lock.releaseLock()
  }

  const res = UrlFetchApp.fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { 'api-key': apiKey, accept: 'application/json' },
    payload: JSON.stringify({ to: [{ email: email }], templateId: template, params: { email_verification_otp: code } }),
  })
  if (res.getResponseCode() >= 300) {
    console.error('Brevo ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 300))
    cache.remove(key)                          // not sent: no code to check, and no cooldown before trying again
    return { ok: false, error: 'code_unavailable' }
  }
  return { ok: true, sent: true, wait: OTP_COOLDOWN }
}

// '' when the code is right (and then it can't be used again), else the reason
function checkCode(email, code) {
  const cache = CacheService.getScriptCache(), key = 'otp:' + hash(email)
  const lock = LockService.getScriptLock()
  lock.waitLock(10000)                       // two posts at once can't both spend the last try
  try {
    const rec = JSON.parse(cache.get(key) || 'null')
    if (!rec) return 'expired_code'
    if (rec.n >= OTP_TRIES) return 'too_many_tries'
    if (!/^\d{6}$/.test(code) || hash(email + ':' + code) !== rec.h) {
      rec.n += 1
      cache.put(key, JSON.stringify(rec), Math.max(1, OTP_TTL - Math.floor((Date.now() - rec.t) / 1000)))
      return rec.n >= OTP_TRIES ? 'too_many_tries' : 'wrong_code'
    }
    cache.remove(key)
    return ''
  } finally {
    lock.releaseLock()
  }
}

// Adds one to a counter that lives `ttl` seconds from its first use, and returns the new value
function count(key, ttl) {
  const cache = CacheService.getScriptCache(), raw = JSON.parse(cache.get(key) || 'null') || { n: 0, t: Date.now() }
  raw.n += 1
  cache.put(key, JSON.stringify(raw), Math.max(1, ttl - Math.floor((Date.now() - raw.t) / 1000)))
  return raw.n
}

function hash(s) {
  return Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8))
}

// The "Rate card" row (as an array) whose email (column D) is this one, or null
function knownRow(email) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(RATES_SHEET)
  if (!sheet || sheet.getLastRow() < 2) return null
  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, RATES_HEADERS.length).getValues()
  for (let i = rows.length - 1; i >= 0; i--) if (String(rows[i][3]).trim().toLowerCase() === email) return rows[i]
  return null
}

function append(name, headers, row) {
  const lock = LockService.getScriptLock()
  lock.waitLock(10000)                       // serialise appends so concurrent requests can't interleave rows
  try {
    const book = SpreadsheetApp.getActiveSpreadsheet()
    const sheet = book.getSheetByName(name) || book.insertSheet(name)
    if (sheet.getLastRow() === 0) { sheet.appendRow(headers); sheet.setFrozenRows(1) }
    sheet.appendRow(row)
    return { sheet: sheet, row: sheet.getLastRow() }
  } finally {
    lock.releaseLock()
  }
}

// ── Mail check: a work email's domain must take email. MX records over Google's DNS-over-HTTPS, no key, cached 6 hours ──
// The domain's mail servers, [] when it has none (it can't receive email), or null when DNS can't be reached
function mxLookup(domain) {
  const cache = CacheService.getScriptCache(), key = 'mx:' + domain, hit = cache.get(key)
  if (hit) return JSON.parse(hit)
  try {
    const res = UrlFetchApp.fetch('https://dns.google/resolve?type=MX&name=' + encodeURIComponent(domain), { muteHttpExceptions: true })
    if (res.getResponseCode() !== 200) return null
    const out = JSON.parse(res.getContentText())
    if (out.Status !== 0 && out.Status !== 3) return null                 // 3: no such domain
    const hosts = (out.Answer || []).filter(a => a.type === 15).map(a => String(a.data).split(' ').pop().replace(/\.$/, '').toLowerCase())
      .filter(h => h)                                                       // "0 ." is a null MX: takes no mail
    cache.put(key, JSON.stringify(hosts), 21600)
    return hosts
  } catch (err) {
    return null
  }
}
// False only when DNS answered and the domain takes no mail; a DNS outage lets the visitor through
const mailHosts = domain => { const h = mxLookup(domain); return h === null || h.length > 0 }

// ── Company profile for the card: what it does and how big it is. Free sources, cached 6 hours, any failure leaves a
// gap: People Data Labs when PDL_API_KEY is set (headcount for most companies, 100 free a month), Wikidata (well-known
// companies only), and the description on the company's own website ──
function company(domain) {
  const cache = CacheService.getScriptCache(), key = 'about:' + domain, hit = cache.get(key)
  if (hit) return JSON.parse(hit)
  const pdl = pdlCompany(domain), wd = wikidata(domain), site = siteDescription(domain)
  const out = {
    size: pdl.size ? pdl.size + ' employees' + (pdl.count ? ' (about ' + groups(pdl.count) + ')' : '') : wd.count ? 'About ' + groups(wd.count) + ' employees' : '',
    industry: pdl.industry || wd.industry || '',
    founded: pdl.founded || '',
    hq: pdl.hq || '',
    about: site || pdl.summary || wd.description || '',
    linkedin: pdl.linkedin || '',
  }
  cache.put(key, JSON.stringify(out), 21600)
  return out
}

// People Data Labs company enrichment by website: { size: '51-200', count, industry, founded, hq, summary, linkedin }
function pdlCompany(domain) {
  const apiKey = PropertiesService.getScriptProperties().getProperty('PDL_API_KEY')
  if (!apiKey) return {}
  try {
    const res = UrlFetchApp.fetch('https://api.peopledatalabs.com/v5/company/enrich?website=' + encodeURIComponent(domain), { muteHttpExceptions: true, headers: { 'X-Api-Key': apiKey } })
    if (res.getResponseCode() !== 200) return {}                          // 404: no match, and no credit used
    const c = JSON.parse(res.getContentText())
    const cap = s => s ? String(s).charAt(0).toUpperCase() + String(s).slice(1) : ''
    return { size: c.size || '', count: c.employee_count || 0, industry: cap(c.industry), founded: c.founded ? String(c.founded) : '',
      hq: c.location && c.location.name ? String(c.location.name).replace(/\b\w/g, ch => ch.toUpperCase()) : '',
      summary: cap(String(c.summary || c.headline || '').replace(/\s+/g, ' ').trim()), linkedin: c.linkedin_url ? 'https://' + String(c.linkedin_url).replace(/^https?:\/\//, '') : '' }
  } catch (err) {
    return {}
  }
}

// Wikidata's entry whose official website is this domain: { count (latest headcount), industry, description }
function wikidata(domain) {
  const sites = ['https://', 'https://www.', 'http://', 'http://www.'].map(p => '<' + p + domain + '> <' + p + domain + '/>').join(' ')
  const query = 'SELECT ?description ?employees ?industryLabel WHERE { VALUES ?site { ' + sites + ' } ?item wdt:P856 ?site . ' +
    'OPTIONAL { ?item schema:description ?description FILTER(LANG(?description) = "en") } ' +
    'OPTIONAL { ?item p:P1128 ?st . ?st ps:P1128 ?employees . OPTIONAL { ?st pq:P585 ?at } } OPTIONAL { ?item wdt:P452 ?industry } ' +
    'SERVICE wikibase:label { bd:serviceParam wikibase:language "en" } } ORDER BY DESC(BOUND(?employees)) DESC(?at) DESC(BOUND(?industryLabel)) LIMIT 1'
  try {
    const res = UrlFetchApp.fetch('https://query.wikidata.org/sparql?format=json&query=' + encodeURIComponent(query), { muteHttpExceptions: true,
      headers: { accept: 'application/sparql-results+json' } })
    if (res.getResponseCode() !== 200) return {}
    const b = JSON.parse(res.getContentText()).results.bindings[0] || {}, v = k => b[k] ? b[k].value : ''
    const cap = s => s.charAt(0).toUpperCase() + s.slice(1)
    return { count: Number(v('employees')) || 0, industry: cap(v('industryLabel')), description: cap(v('description')) }
  } catch (err) {
    return {}
  }
}

// The company's own one-line description: the meta description (or og:description) of its home page
function siteDescription(domain) {
  try {
    const res = UrlFetchApp.fetch('https://' + domain, { muteHttpExceptions: true, followRedirects: true })
    if (res.getResponseCode() !== 200) return ''
    const head = res.getContentText().slice(0, 200000)
    const tags = head.match(/<meta\b[^>]*>/gi) || []
    const tag = tags.filter(t => /(name|property)\s*=\s*["'](og:)?description["']/i.test(t))[0] || ''
    const m = tag.match(/content\s*=\s*"([^"]*)"|content\s*=\s*'([^']*)'/i)
    const text = m ? (m[1] || m[2]).replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim() : ''
    return text.length >= 20 ? text : ''
  } catch (err) {
    return ''
  }
}

const groups = n => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')

// ── Queue: the visitor's request returns at once and a one-off trigger sends the card soon after (Google runs it within
// about a minute), since the company lookups take 1 to 6 seconds. If the trigger can't be made (the limit is 20), the card is sent now ──
function queueCard(job) {
  const props = PropertiesService.getScriptProperties(), lock = LockService.getScriptLock()
  try {
    lock.waitLock(10000)
    try {
      const queue = JSON.parse(props.getProperty('CARD_QUEUE') || '[]').slice(-40)
      queue.push(Object.assign(job, { at: Date.now() }))
      props.setProperty('CARD_QUEUE', JSON.stringify(queue))
      // A trigger that didn't empty the queue in 5 minutes failed: replace it
      const mine = ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'sendCards')
      if (mine.length && queue[0].at < Date.now() - 300000) mine.splice(0).forEach(t => ScriptApp.deleteTrigger(t))
      if (!mine.length) ScriptApp.newTrigger('sendCards').timeBased().after(1000).create()
    } finally {
      lock.releaseLock()
    }
  } catch (err) {
    console.error('Card queue: ' + err)
    sendCards()
  }
}

// Runs from the trigger: takes every queued card, removes the trigger and posts each card with its company profile
function sendCards() {
  const props = PropertiesService.getScriptProperties(), lock = LockService.getScriptLock()
  let jobs
  lock.waitLock(30000)
  try {
    jobs = JSON.parse(props.getProperty('CARD_QUEUE') || '[]')
    props.deleteProperty('CARD_QUEUE')
    ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'sendCards').forEach(t => ScriptApp.deleteTrigger(t))
  } finally {
    lock.releaseLock()
  }
  jobs.forEach(job => {
    try {
      const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(job.tab), at = { sheet: sheet, row: job.row }
      notify(job.kind === 'lead' ? leadCard(Object.assign(job, { row: at })) : corridorCard(Object.assign(job, { row: at })))
    } catch (err) {
      console.error('Card: ' + err)
    }
  })
}

// ── Slack: one Block Kit card per new row, to the SLACK_WEBHOOK_URL channel. A failed post never fails the form ──
const FLOW_NAMES = { payout: 'Payout', payin: 'Payin', both: 'Payin and payout' }

function leadCard(d) {
  const domain = d.email.split('@')[1], co = company(domain)
  return {
    text: esc('New rate card sign-up: ' + d.name + ', ' + d.company + ' (' + d.email + ')'),
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: 'New rate card sign-up', emoji: true } },
      withLogo({ type: 'section', text: { type: 'mrkdwn', text: contact(d.name, d.company, d.email, 'https://' + domain, d.phone) } }, domain),
    ].concat(profile(co, [field('Market in view', esc(d.country))]), [
      stamp(d.row, 'Rate card', 'Email verified with a one-time code'),
      buttons(d.row, { text: 'Visit ' + domain, url: 'https://' + domain }, co.linkedin),
    ]),
  }
}

function corridorCard(d) {
  const flag = /^[a-z]{2}$/i.test(d.iso) ? d.iso.toUpperCase().replace(/./g, ch => String.fromCodePoint(127397 + ch.charCodeAt(0))) + ' ' : ''
  const host = d.website.replace(/^https?:\/\//i, '').replace(/^www\./i, '').split(/[/?#]/)[0], co = company(host)
  const blocks = [
    { type: 'header', text: { type: 'plain_text', text: flag + 'Corridor request: ' + d.country, emoji: true } },
    withLogo({ type: 'section', text: { type: 'mrkdwn', text: contact(d.name, d.company || host, d.email, d.website, d.phone) } }, host),
    { type: 'section', fields: [field('Flow', FLOW_NAMES[d.flow]), field('Monthly volume', esc(d.volume))] },
  ].concat(profile(co, []))
  if (d.notes) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: ('*Note*\n' + esc(d.notes).split('\n').map(l => '>' + l).join('\n')).slice(0, 2900) } })
  blocks.push(stamp(d.row, 'Requests', 'Signed up on the rate card'), buttons(d.row, { text: 'Visit ' + host, url: d.website }, co.linkedin))
  return { text: esc('Corridor request: ' + d.country + ' (' + FLOW_NAMES[d.flow] + ', ' + d.volume + ') from ' + d.email), blocks: blocks }
}

// One line each: name, company, email, website, phone
const contact = (name, company, email, site, phone) => ['*' + esc(name || email) + '*', esc(company), '<mailto:' + email + '|' + esc(email) + '>',
  '<' + esc(site) + '|' + esc(site.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/$/, '')) + '>', esc(phone)].filter(Boolean).join('\n')
// "What they do" and the company facts that are known (size, industry, founded, HQ), then any extra fields
const profile = (co, extra) => {
  const facts = [['Company size', co.size], ['Industry', co.industry], ['Founded', co.founded], ['Headquarters', co.hq]]
    .filter(f => f[1]).map(f => field(f[0], esc(f[1]))).concat(extra)
  const out = []
  if (co.about) out.push({ type: 'section', text: { type: 'mrkdwn', text: '*What they do*\n' + esc(co.about).slice(0, 600) } })
  if (facts.length) out.push({ type: 'section', fields: facts.slice(0, 10) })
  return out
}
const field = (label, value) => ({ type: 'mrkdwn', text: '*' + label + '*\n' + (value || '-') })
// The company's favicon beside the summary (dropped again if Slack can't fetch it, see notify)
const withLogo = (block, domain) => Object.assign(block, { accessory: { type: 'image', alt_text: domain,
  image_url: 'https://www.google.com/s2/favicons?domain=' + encodeURIComponent(domain) + '&sz=128' } })
const stamp = (at, tab, note) => ({ type: 'context', elements: [{ type: 'mrkdwn',
  text: note + '  ·  ' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'd MMM yyyy, HH:mm z') + '  ·  ' + tab + ' tab, row ' + at.row }] })
const buttons = (at, site, linkedin) => ({ type: 'actions', elements: [
  { type: 'button', style: 'primary', text: { type: 'plain_text', text: 'Open in sheet' },
    url: at.sheet.getParent().getUrl() + '#gid=' + at.sheet.getSheetId() + '&range=A' + at.row },
  { type: 'button', text: { type: 'plain_text', text: site.text.slice(0, 75) }, url: site.url },
].concat(linkedin ? [{ type: 'button', text: { type: 'plain_text', text: 'LinkedIn' }, url: linkedin }] : []) })
// Slack mrkdwn: escape the three control characters, so visitor text can't add links or @channel
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function notify(card) {
  const url = PropertiesService.getScriptProperties().getProperty('SLACK_WEBHOOK_URL')
  if (!url) return
  const post = body => UrlFetchApp.fetch(url, { method: 'post', contentType: 'application/json', muteHttpExceptions: true, payload: JSON.stringify(body) })
  try {
    let res = post(card)
    if (res.getResponseCode() >= 300) {        // most often an image Slack couldn't fetch: send it again without the logo
      card.blocks.forEach(b => { delete b.accessory })
      res = post(card)
    }
    if (res.getResponseCode() >= 300) console.error('Slack ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 300))
  } catch (err) {
    console.error('Slack: ' + err)
  }
}

// The page's checks again (public/rates/index.html), since anyone can post here: a work email, not a personal or
// throwaway inbox; a phone as +<country code> <number>, 7 to 15 digits, not one repeated digit or a 0123456789 run.
const FREE_MAIL = ('gmail googlemail yahoo ymail rocketmail hotmail outlook live msn windowslive passport icloud me mac aol aim ' +
  'proton protonmail pm gmx yandex ya zoho zohomail rediffmail rediff indiatimes mail email inbox tutanota tuta ' +
  'tutamail fastmail hey duck skiff posteo mailbox mailfence runbox disroot riseup lycos excite juno usa web qq ' +
  '163 126 139 189 yeah sina sohu aliyun foxmail naver daum hanmail nate rambler seznam libero virgilio tiscali ' +
  'wanadoo freenet arcor bigpond optusnet ntlworld btinternet abv ukr bk list comcast.net verizon.net att.net ' +
  'sbcglobal.net bellsouth.net earthlink.net netzero.net optonline.net cox.net charter.net shaw.ca rogers.com ' +
  'sympatico.ca telus.net xtra.co.nz sky.com virginmedia.com talktalk.net blueyonder.co.uk orange.fr sfr.fr ' +
  'free.fr alice.it laposte.net t-online.de wp.pl o2.pl op.pl onet.pl interia.pl centrum.cz vsnl.net').split(' ')
const DISPOSABLE = ('mailinator guerrillamail guerrillamailblock pokemail spam4 sharklasers grr 10minutemail 20minutemail ' +
  '30minutemail minuteinbox tempmail temp-mail tempmailo tempmailaddress tempail tmail tmpmail tmpeml emltmp ' +
  'mailtemp yopmail trashmail trash-mail mytrashmail trashmailer wegwerfmail getnada nada dispostable maildrop ' +
  'mailnesia mailsac mailnull harakirimail throwawaymail throwam fakeinbox fakemail fakemailgenerator emailfake ' +
  'mintemail mohmal emailondeck emailnator tempr discard spamgourmet spamex burnermail moakt 33mail mytemp ' +
  'tempinbox mailcatch spambox mailpoof inboxkitten 1secmail dropmail crazymailing mailexpire incognitomail ' +
  'deadaddress mailmetrash jetable getairmail mail7 byom luxusmail linshiyouxiang armyspy cuvox dayrep einrot ' +
  'fleckens gustr jourrapide rhyta superrito teleworm').split(' ')

function emailProblem(email) {
  const m = email.match(/^[a-z0-9](?:[a-z0-9._%+'-]{0,62}[a-z0-9])?@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24})$/)
  if (!m || email.indexOf('..') >= 0) return 'invalid_email'
  const domain = m[1], parts = domain.split('.'), name = parts[0], rest = parts.slice(1).join('.')
  if (/\.(test|example|invalid|localhost|local)$/.test(domain) || /^example\.(com|net|org)$/.test(domain)) return 'invalid_email'
  if (DISPOSABLE.indexOf(name) >= 0) return 'disposable_email'
  if (FREE_MAIL.indexOf(domain) >= 0 || (FREE_MAIL.indexOf(name) >= 0 && /^(?:(?:co|com|net|org|ac)\.)?[a-z]{2,3}$/.test(rest))) return 'personal_email'
  return ''
}

function phoneProblem(phone) {
  const m = phone.match(/^\+(\d{1,4}) ([\d\s().-]+)$/)
  if (!m) return 'invalid_phone'
  const n = m[2].replace(/\D/g, '')
  if ((m[1] + n).length < 7 || (m[1] + n).length > 15 || /^(\d)\1+$/.test(n)) return 'invalid_phone'
  if (n.length >= 7 && ('01234567890123456789'.indexOf(n) >= 0 || '98765432109876543210'.indexOf(n) >= 0)) return 'invalid_phone'
  return ''
}

// True when this key was seen in the last 10 minutes (then a repeat stores nothing)
function seen(key) {
  const cache = CacheService.getScriptCache(), k = Utilities.base64EncodeWebSafe(key).slice(0, 240)
  if (cache.get(k)) return true
  cache.put(k, '1', 600)
  return false
}

function siteUrl(v) {
  v = clean(v, 300); if (!v) return ''
  if (!/^https?:\/\//i.test(v)) v = 'https://' + v
  return /^https?:\/\/[^\s/?#]+\.[^\s/?#]{2,}([/?#]\S*)?$/i.test(v) && !/[<>|"]/.test(v) ? v : ''   // no Slack link markup
}

function clean(v, max) { return String(v == null ? '' : v).trim().slice(0, max) }

// Visitor text must never run as a formula when the sheet is opened: prefix anything that starts like one
function cell(v, max) { const s = clean(v, max); return /^[=+\-@\t\r]/.test(s) ? "'" + s : s }

function reply(obj) { return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON) }
