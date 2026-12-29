/**
 * ConnectRx website contact / walkthrough request.
 *
 * Mirrors the GekoPulse public demo form (gekopulse-app api/demo-request.ts):
 * same fields, same validation, same hidden "website" honeypot, same
 * 3-per-hour-per-IP rate limit, same Resend notification approach.
 *
 * Differences, on purpose:
 * - No database. The ConnectRx site has none, so the notification email IS the
 *   record. If the email cannot be sent, the visitor gets an error instead of a
 *   false "thanks".
 * - Env var names are namespaced CONNECTRX_* with fallbacks to the GekoPulse names.
 *
 * Env vars (none are set yet; see the PR description):
 *   RESEND_API_KEY                     Resend API key
 *   CONNECTRX_FROM_EMAIL                sender on a Resend-verified domain (fallback FROM_EMAIL, default noreply@connectrx.com.au)
 *   CONNECTRX_CONTACT_NOTIFY_EMAIL      inbox for enquiries (fallback DEMO_NOTIFY_EMAIL, default hello@connectrx.com.au)
  *   Distributed rate limit, using a separate ConnectRx Upstash database (either pair):
 *     UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN   used when both are set
 *     KV_REST_API_URL + KV_REST_API_TOKEN                 otherwise (injected by Vercel Storage / Marketplace)
 *   Pairs are never mixed, and KV_REST_API_READ_ONLY_TOKEN is never used.
 */

'use strict'

const DEMO_OWNER_EMAIL = 'darrenpollock@mail.grokbot.com'
const EMAIL_RE = /^[^\s@<>"'`]+@[^\s@<>"'`]+\.[^\s@<>"'`]+$/
const UNAVAILABLE = 'The contact form is unavailable right now. Please email hello@connectrx.com.au instead.'

// ── Rate limit: 3 requests per IP per hour, 50 valid submissions per UTC day overall ──
const memStore = new Map()
const GLOBAL_DAILY_LIMIT = 50
const DAY_MS = 86400000

function checkMemRateLimit(identifier, max, windowMs) {
  const now = Date.now()
  for (const [k, e] of memStore) {
    if (now > e.resetAt) memStore.delete(k)
  }
  const entry = memStore.get(identifier)
  if (!entry) {
    memStore.set(identifier, { count: 1, resetAt: now + windowMs })
    return { allowed: true }
  }
  entry.count++
  return { allowed: entry.count <= max }
}

function redisConfig() {
  const env = process.env
  const pairs = [
    [env.UPSTASH_REDIS_REST_URL, env.UPSTASH_REDIS_REST_TOKEN],
    [env.KV_REST_API_URL, env.KV_REST_API_TOKEN],
  ]
  for (const [url, token] of pairs) {
    if (url && token) return { url: url.replace(/\/+$/, ''), token }
  }
  return null
}

function isProductionDeploy() {
  return process.env.VERCEL_ENV === 'production'
}

// Upstash transaction: the counter and its expiry are written together, so a
// failed request can never leave a counter without an expiry.
async function redisIncrement(cfg, key, ttlMs) {
  const res = await fetch(cfg.url + '/multi-exec', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + cfg.token, 'Content-Type': 'application/json' },
    body: JSON.stringify([
      ['INCR', key],
      ['PEXPIRE', key, String(ttlMs)],
    ]),
  })
  if (!res.ok) throw new Error('Upstash HTTP ' + res.status)
  const data = await res.json()
  if (!Array.isArray(data) || data.length !== 2 || data.some(item => !item || item.error)) {
    throw new Error('Upstash error')
  }
  const count = data[0].result
  if (!Number.isInteger(count) || data[1].result !== 1) throw new Error('Upstash unexpected response')
  return count
}

async function checkRateLimit(identifier, max, windowMs, fixedKey) {
  const cfg = redisConfig()
  if (!cfg) {
    if (isProductionDeploy()) {
      console.error('[connectrx-contact] rate limit store not configured (set UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN or KV_REST_API_URL + KV_REST_API_TOKEN); rejecting in production')
      return { allowed: false, reason: 'misconfigured' }
    }
    return checkMemRateLimit(identifier, max, windowMs)
  }
  try {
    const slot = Math.floor(Date.now() / windowMs)
    const key = fixedKey ? fixedKey : 'rl:' + identifier + ':' + slot
    const count = await redisIncrement(cfg, key, windowMs)
    return { allowed: count <= max, reason: count <= max ? undefined : 'exceeded' }
  } catch (err) {
    console.error('[connectrx-contact] rate limit store error', String(err && err.message ? err.message : err))
    // Fail closed in production, fall back to per-instance memory elsewhere.
    if (isProductionDeploy()) return { allowed: false, reason: 'misconfigured' }
    return checkMemRateLimit(identifier, max, windowMs)
  }
}

function checkGlobalLimit() {
  const day = new Date().toISOString().slice(0, 10)
  const key = 'connectrx-contact-global:' + day
  // Prefixed like the per-IP keys so one ACL pattern covers all of them.
  return checkRateLimit(key, GLOBAL_DAILY_LIMIT, DAY_MS, 'rl:' + key)
}

function clientIp(req) {
  const headers = req.headers || {}
  for (const name of ['x-real-ip', 'x-vercel-forwarded-for', 'x-forwarded-for']) {
    let value = headers[name]
    if (Array.isArray(value)) value = value[0]
    if (typeof value === 'string') {
      const first = value.split(',')[0].trim()
      if (first) return first
    }
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown'
}

function rateLimitResponse(res, rl) {
  if (rl.reason === 'misconfigured') return res.status(503).json({ error: UNAVAILABLE })
  return res.status(429).json({ error: 'Too many requests. Please try again later.' })
}

// ── Helpers ────────────────────────────────────────────────────────────────
function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Strip CR/LF/TAB so user input cannot inject email headers or subject lines. */
function stripHeaderValue(value) {
  return String(value).replace(/[\r\n\t]+/g, ' ').trim()
}

function str(v) {
  return typeof v === 'string' ? v : ''
}

function parseBody(req) {
  let body = req.body
  if (typeof body === 'string') {
    try { body = JSON.parse(body) } catch { body = {} }
  }
  if (Buffer.isBuffer && Buffer.isBuffer(body)) {
    try { body = JSON.parse(body.toString('utf8')) } catch { body = {} }
  }
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {}
}

function notifyRecipients() {
  const notify = process.env.CONNECTRX_CONTACT_NOTIFY_EMAIL || process.env.DEMO_NOTIFY_EMAIL || 'hello@connectrx.com.au'
  return [...new Set([notify, DEMO_OWNER_EMAIL].filter(Boolean))]
}

async function notifyViaResend(fields) {
  const apiKey = process.env.RESEND_API_KEY || ''
  if (!apiKey) {
    console.error('[connectrx-contact] RESEND_API_KEY not set; enquiry NOT delivered')
    return false
  }
  const from = process.env.CONNECTRX_FROM_EMAIL || process.env.FROM_EMAIL || 'noreply@connectrx.com.au'

  const row = (label, value) =>
    value
      ? '<tr><td style="padding:4px 12px 4px 0;color:#64748B;font-size:13px;white-space:nowrap">' + label + '</td><td style="padding:4px 0;font-size:13px;color:#0F172A">' + escapeHtml(value) + '</td></tr>'
      : ''

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from,
      to: notifyRecipients(),
      reply_to: stripHeaderValue(fields.email),
      subject: 'ConnectRx website enquiry \u2014 ' + stripHeaderValue(fields.company),
      html:
        '<div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:32px 24px">' +
        '<h2 style="color:#0F172A;margin:0 0 4px">New ConnectRx website enquiry</h2>' +
        '<p style="color:#64748B;font-size:13px;margin:0 0 24px">Submitted via connectrx.com.au</p>' +
        '<table style="border-collapse:collapse;width:100%">' +
        row('Name', fields.name) +
        row('Email', fields.email) +
        row('Company', fields.company) +
        row('Role', fields.role) +
        row('Team size', fields.team_size) +
        row('How they heard', fields.referral) +
        row('Message', fields.message) +
        '</table>' +
        '<p style="margin-top:24px"><a href="' + escapeHtml('mailto:' + encodeURIComponent(fields.email)) + '" style="background:#0F172A;color:#fff;text-decoration:none;padding:10px 20px;border-radius:8px;font-size:13px;font-weight:600">Reply to ' + escapeHtml(fields.name.split(' ')[0] || '') + '</a></p>' +
        '</div>',
    }),
  })

  if (!res.ok) {
    // Log status only; never log the key or the visitor's details.
    console.error('[connectrx-contact] Resend rejected notification', { status: res.status })
    return false
  }
  return true
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store')
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).json({ error: 'Method not allowed' })
  }

  const ip = clientIp(req)
  const rl = await checkRateLimit('connectrx-contact-' + ip, 3, 3600000)
  if (!rl.allowed) return rateLimitResponse(res, rl)

  const body = parseBody(req)

  // Honeypot: bots fill hidden "website"; pretend success, send nothing.
  if (typeof body.website === 'string' && body.website.trim() !== '') {
    return res.status(200).json({ success: true })
  }

  const name = str(body.name)
  const email = str(body.email)
  const company = str(body.company)

  if (!name.trim() || !email.trim() || !company.trim()) {
    return res.status(400).json({ error: 'Name, email, and company are required.' })
  }
  if (!EMAIL_RE.test(email.trim())) {
    return res.status(400).json({ error: 'Please enter a valid email address.' })
  }

  const cleaned = {
    name: name.trim().slice(0, 200),
    email: email.trim().toLowerCase().slice(0, 200),
    company: company.trim().slice(0, 200),
    role: str(body.role).trim().slice(0, 100),
    team_size: str(body.team_size).trim().slice(0, 50),
    referral: str(body.referral).trim().slice(0, 200),
    message: str(body.message).trim().slice(0, 2000),
  }

  // Only valid submissions count towards the global cap; honeypot and invalid
  // requests send nothing, so they cannot use up the day's allowance.
  const globalRl = await checkGlobalLimit()
  if (!globalRl.allowed) {
    if (globalRl.reason !== 'misconfigured') console.warn('[connectrx-contact] global daily submission limit reached')
    return rateLimitResponse(res, globalRl)
  }

  try {
    const sent = await notifyViaResend(cleaned)
    if (!sent) return res.status(503).json({ error: UNAVAILABLE })
    console.log('[connectrx-contact] enquiry delivered')
    return res.status(200).json({ success: true })
  } catch (err) {
    console.error('[connectrx-contact] notification failed', String(err && err.message ? err.message : err))
    return res.status(503).json({ error: UNAVAILABLE })
  }
}

module.exports._resetMemStore = () => memStore.clear()
