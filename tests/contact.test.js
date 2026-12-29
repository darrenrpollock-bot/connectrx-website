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
