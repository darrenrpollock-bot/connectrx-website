const { test, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const handler = require('../api/contact.js')

function mockRes() {
  return {
    statusCode: 0, body: null, headers: {},
    status(c) { this.statusCode = c; return this },
    json(b) { this.body = b; return this },
    setHeader(k, v) { this.headers[k] = v },
  }
}
const valid = (over = {}) => ({ name: 'Jane Smith', email: 'jane@company.com', company: 'Acme Corp', ...over })
let calls
beforeEach(() => {
  calls = []
  handler._resetMemStore()
  delete process.env.RESEND_API_KEY
  delete process.env.VERCEL_ENV
  delete process.env.UPSTASH_REDIS_REST_URL
  delete process.env.UPSTASH_REDIS_REST_TOKEN
  delete process.env.KV_REST_API_URL
  delete process.env.KV_REST_API_TOKEN
  delete process.env.KV_REST_API_READ_ONLY_TOKEN
  global.fetch = async (url, init) => { calls.push([url, init]); return { ok: true, status: 200, text: async () => '', json: async () => ({}) } }
})
async function post(body, ip = '1.2.3.4') {
  const res = mockRes()
  await handler({ method: 'POST', headers: { 'x-forwarded-for': ip }, body }, res)
  return res
}

test('405 on GET', async () => {
  const res = mockRes()
  await handler({ method: 'GET', headers: {} }, res)
  assert.equal(res.statusCode, 405)
})

test('missing env: valid submit returns graceful 503, nothing sent', async () => {
  const res = await post(valid())
  assert.equal(res.statusCode, 503)
  assert.match(res.body.error, /unavailable/i)
  assert.equal(calls.length, 0)
})

test('required fields and email format', async () => {
  assert.equal((await post({ name: 'A' })).statusCode, 400)
  assert.equal((await post(valid({ email: 'a"><img src=x>@x.co' }))).statusCode, 400)
})

test('honeypot returns silent success without sending', async () => {
  process.env.RESEND_API_KEY = 'test'
  const res = await post(valid({ website: 'https://spam.example' }))
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.body, { success: true })
  assert.equal(calls.length, 0)
})

test('sends escaped notification with reply_to and owner CC', async () => {
  process.env.RESEND_API_KEY = 'test'
  const res = await post(valid({ name: '<b>Eve</b>', company: 'Acme<img src=x>\r\nBcc: v@example.com', message: '<a href="https://evil.example">x</a>' }))
  assert.equal(res.statusCode, 200)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'https://api.resend.com/emails')
  const p = JSON.parse(calls[0][1].body)
  assert.ok(!p.html.includes('<img'))
  assert.ok(!p.html.includes('<b>Eve'))
  assert.ok(!p.html.includes('<a href="https://evil.example'))
  assert.ok(!/[\r\n]/.test(p.subject))
  assert.equal(p.reply_to, 'jane@company.com')
  assert.ok(p.to.includes('hello@connectrx.com.au'))
  assert.ok(p.to.includes('darrenpollock@mail.grokbot.com'))
  assert.equal(p.from, 'noreply@connectrx.com.au')
})

test('Resend rejection returns 503', async () => {
  process.env.RESEND_API_KEY = 'test'
  global.fetch = async () => ({ ok: false, status: 403, text: async () => '' })
  assert.equal((await post(valid())).statusCode, 503)
})

test('4th request from same IP within an hour is 429', async () => {
  process.env.RESEND_API_KEY = 'test'
  for (let i = 0; i < 3; i++) assert.equal((await post(valid(), '9.9.9.9')).statusCode, 200)
  assert.equal((await post(valid(), '9.9.9.9')).statusCode, 429)
  assert.equal((await post(valid(), '8.8.8.8')).statusCode, 200)
})

test('production without Upstash fails closed with 503', async () => {
  process.env.RESEND_API_KEY = 'test'
  process.env.VERCEL_ENV = 'production'
  const res = await post(valid())
  assert.equal(res.statusCode, 503)
  assert.equal(calls.length, 0)
})


function postHeaders(headers, body = valid(), socket) {
  const res = mockRes()
  return handler({ method: 'POST', headers, body, socket }, res).then(() => res)
}

test('client IP precedence: x-real-ip, x-vercel-forwarded-for, x-forwarded-for, socket', async () => {
  process.env.RESEND_API_KEY = 'test'
  // x-real-ip wins even when the other headers rotate.
  for (let i = 0; i < 3; i++) {
    const r = await postHeaders({ 'x-real-ip': '10.0.0.1', 'x-vercel-forwarded-for': '11.0.0.' + i, 'x-forwarded-for': '12.0.0.' + i })
    assert.equal(r.statusCode, 200)
  }
  assert.equal((await postHeaders({ 'x-real-ip': '10.0.0.1', 'x-vercel-forwarded-for': '11.0.0.9', 'x-forwarded-for': '12.0.0.9' })).statusCode, 429)

  // Without x-real-ip, the first x-vercel-forwarded-for entry is used.
  for (let i = 0; i < 3; i++) {
    const r = await postHeaders({ 'x-real-ip': '  ', 'x-vercel-forwarded-for': '11.1.1.1, 13.0.0.' + i, 'x-forwarded-for': '12.1.1.' + i })
    assert.equal(r.statusCode, 200)
  }
  assert.equal((await postHeaders({ 'x-vercel-forwarded-for': '11.1.1.1', 'x-forwarded-for': '12.1.1.99' })).statusCode, 429)

  // Then the first x-forwarded-for entry.
  for (let i = 0; i < 3; i++) {
    assert.equal((await postHeaders({ 'x-forwarded-for': '12.2.2.2, 14.0.0.' + i }, valid(), { remoteAddress: '192.0.2.' + i })).statusCode, 200)
  }
  assert.equal((await postHeaders({ 'x-forwarded-for': '12.2.2.2' })).statusCode, 429)

  // Finally the socket address.
  for (let i = 0; i < 3; i++) {
    assert.equal((await postHeaders({}, valid(), { remoteAddress: '192.0.2.50' })).statusCode, 200)
  }
  assert.equal((await postHeaders({}, valid(), { remoteAddress: '192.0.2.50' })).statusCode, 429)
  assert.equal((await postHeaders({}, valid(), { remoteAddress: '192.0.2.51' })).statusCode, 200)
})

test('global cap: 51st valid submission across different IPs in one UTC day is 429', async () => {
  process.env.RESEND_API_KEY = 'test'
  process.env.VERCEL_ENV = 'preview'
  assert.equal((await post(valid({ website: 'spam' }), '203.0.113.200')).statusCode, 200)
  assert.equal((await post({ name: 'x' }, '203.0.113.201')).statusCode, 400)
  for (let i = 0; i < 50; i++) {
    assert.equal((await post(valid(), '198.51.100.' + i)).statusCode, 200)
  }
  assert.equal(calls.length, 50)
  const blocked = await post(valid(), '198.51.100.250')
  assert.equal(blocked.statusCode, 429)
  assert.equal(calls.length, 50)
})

function mockUpstash({ failGlobal = false } = {}) {
  process.env.RESEND_API_KEY = 'test'
  process.env.VERCEL_ENV = 'production'
  process.env.UPSTASH_REDIS_REST_URL = 'https://upstash.example.test/'
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token'
  const counters = new Map()
  const redis = []
  const emails = []
  global.fetch = async (url, init) => {
    if (url === 'https://api.resend.com/emails') {
      emails.push(JSON.parse(init.body))
      return { ok: true, status: 200 }
    }
    const commands = JSON.parse(init.body)
    redis.push({ url, commands })
    const key = commands[0][1]
    if (failGlobal && key.includes('connectrx-contact-global')) {
      return { ok: true, status: 200, json: async () => [{ result: 1 }, { error: 'ERR failed' }] }
    }
    const count = (counters.get(key) || 0) + 1
    counters.set(key, count)
    return { ok: true, status: 200, json: async () => [{ result: count }, { result: 1 }] }
  }
  return { redis, emails }
}

test('Upstash: INCR and PEXPIRE are sent together in one atomic transaction per counter', async () => {
  const m = mockUpstash()
  const before = Date.now()
  const res = await postHeaders({ 'x-real-ip': '10.0.0.7', 'x-forwarded-for': '192.0.2.1' })
  const after = Date.now()
  assert.equal(res.statusCode, 200)
  assert.equal(m.redis.length, 2)
  for (const call of m.redis) assert.equal(call.url, 'https://upstash.example.test/multi-exec')

  const ipKeys = [before, after].map(t => 'rl:connectrx-contact-10.0.0.7:' + Math.floor(t / 3600000))
  const ipKey = m.redis[0].commands[0][1]
  assert.ok(ipKeys.includes(ipKey))
  assert.deepEqual(m.redis[0].commands, [['INCR', ipKey], ['PEXPIRE', ipKey, '3600000']])

  const days = [before, after].map(t => 'rl:connectrx-contact-global:' + new Date(t).toISOString().slice(0, 10))
  const gKey = m.redis[1].commands[0][1]
  assert.ok(days.includes(gKey))
  assert.deepEqual(m.redis[1].commands, [['INCR', gKey], ['PEXPIRE', gKey, '86400000']])
  assert.equal(m.emails.length, 1)
})

test('Upstash global cap returns 429 after 50 submissions', async () => {
  const m = mockUpstash()
  for (let i = 0; i < 50; i++) {
    assert.equal((await post(valid(), '198.51.100.' + i)).statusCode, 200)
  }
  assert.equal((await post(valid(), '198.51.100.200')).statusCode, 429)
  assert.equal(m.emails.length, 50)
})

test('Upstash transaction error: production returns 503, preview falls back to memory', async () => {
  const m = mockUpstash({ failGlobal: true })
  assert.equal((await post(valid())).statusCode, 503)
  assert.equal(m.emails.length, 0)
  process.env.VERCEL_ENV = 'preview'
  assert.equal((await post(valid())).statusCode, 200)
  assert.equal(m.emails.length, 1)
})


function captureStoreCalls() {
  process.env.RESEND_API_KEY = 'test'
  process.env.VERCEL_ENV = 'production'
  const store = []
  const emails = []
  global.fetch = async (url, init) => {
    if (url === 'https://api.resend.com/emails') {
      emails.push(1)
      return { ok: true, status: 200 }
    }
    store.push({ url, auth: init.headers.Authorization })
    return { ok: true, status: 200, json: async () => [{ result: 1 }, { result: 1 }] }
  }
  return { store, emails }
}

test('rate limit store uses the UPSTASH pair when both are set, in preference to KV', async () => {
  const m = captureStoreCalls()
  process.env.UPSTASH_REDIS_REST_URL = 'https://upstash.example.test'
  process.env.UPSTASH_REDIS_REST_TOKEN = 'upstash-token'
  assert.equal((await post(valid())).statusCode, 200)
  process.env.KV_REST_API_URL = 'https://kv.example.test'
  process.env.KV_REST_API_TOKEN = 'kv-token'
  assert.equal((await post(valid())).statusCode, 200)
  assert.equal(m.store.length, 4)
  for (const c of m.store) {
    assert.deepEqual(c, { url: 'https://upstash.example.test/multi-exec', auth: 'Bearer upstash-token' })
  }
})

test('rate limit store uses the full KV pair, without mixing pairs', async () => {
  const m = captureStoreCalls()
  process.env.KV_REST_API_URL = 'https://kv.example.test/'
  process.env.KV_REST_API_TOKEN = 'kv-token'
  process.env.KV_REST_API_READ_ONLY_TOKEN = 'kv-read-only'
  assert.equal((await post(valid())).statusCode, 200)
  process.env.UPSTASH_REDIS_REST_URL = 'https://upstash.example.test'
  assert.equal((await post(valid())).statusCode, 200)
  delete process.env.UPSTASH_REDIS_REST_URL
  process.env.UPSTASH_REDIS_REST_TOKEN = 'upstash-token'
  assert.equal((await post(valid())).statusCode, 200)
  assert.equal(m.store.length, 6)
  for (const c of m.store) {
    assert.deepEqual(c, { url: 'https://kv.example.test/multi-exec', auth: 'Bearer kv-token' })
  }
})

test('production refuses gracefully when neither complete store pair is configured', async () => {
  const m = captureStoreCalls()
  const cases = [
    {},
    { KV_REST_API_URL: 'https://kv.example.test', KV_REST_API_READ_ONLY_TOKEN: 'kv-read-only' },
    { UPSTASH_REDIS_REST_URL: 'https://upstash.example.test', KV_REST_API_TOKEN: 'kv-token' },
    { KV_REST_API_URL: 'https://kv.example.test', UPSTASH_REDIS_REST_TOKEN: 'upstash-token' },
    { UPSTASH_REDIS_REST_URL: 'https://upstash.example.test' },
    { KV_REST_API_TOKEN: 'kv-token' },
  ]
  const names = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'KV_REST_API_READ_ONLY_TOKEN']
  for (const c of cases) {
    for (const n of names) delete process.env[n]
    Object.assign(process.env, c)
    const res = await post(valid())
    assert.equal(res.statusCode, 503)
    assert.match(res.body.error, /unavailable right now/)
  }
  assert.equal(m.store.length, 0)
  assert.equal(m.emails.length, 0)
  for (const n of names) delete process.env[n]
})
