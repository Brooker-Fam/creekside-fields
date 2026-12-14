import assert from 'node:assert/strict'
import test from 'node:test'
import handler from '../api/send-order.ts'

const message = {
  kind: 'message',
  customer: { name: 'Test Reader', email: 'reader@example.com', phone: '5185550100' },
  notes: 'Can I pick up my order on Saturday?',
}
const item = { id: 'sample', title: 'Sample item', detail: 'Test', quantity: 1 }
const verify = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const resend = 'https://api.resend.com/emails'

async function submit(t, {
  order = message, token, verdict = { success: true, action: 'contact' },
  secret = 'mock-secret', mailStatuses = [200, 200],
} = {}) {
  const old = { RESEND_API_KEY: process.env.RESEND_API_KEY, TURNSTILE_SECRET_KEY: process.env.TURNSTILE_SECRET_KEY }
  process.env.RESEND_API_KEY = 'mock-mail'
  if (secret) process.env.TURNSTILE_SECRET_KEY = secret
  else delete process.env.TURNSTILE_SECRET_KEY
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options])
    if (url === verify) {
      if (verdict instanceof Error) throw verdict
      return Response.json(verdict)
    }
    if (url === resend) return Response.json({ id: 'mock-id' }, { status: mailStatuses.shift() })
    throw new Error('Unexpected network request in test')
  })

  const response = await handler(new Request('http://localhost/api/send-order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ order, turnstileToken: token }),
  }))
  return { response, calls, destinations: calls.map(([url]) => url) }
}

test('verified contact sends the farm copy and then the confirmation', async (t) => {
  const { response, calls, destinations } = await submit(t, { token: 'mock-token' })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).customerEmailed, true)
  assert.deepEqual(destinations, [verify, resend, resend])
  assert.equal(calls[0][1].body.get('response'), 'mock-token')
  assert.equal(JSON.parse(calls[1][1].body).reply_to, message.customer.email)
  assert.equal(JSON.parse(calls[2][1].body).to, message.customer.email)
})

test('missing and oversized tokens are rejected without calling either service', async (t) => {
  for (const token of [undefined, 'x'.repeat(2049)]) {
    await t.test(String(token?.length), async (t) => {
      const { response, destinations } = await submit(t, { token })
      assert.equal(response.status, 403)
      assert.deepEqual(destinations, [])
    })
  }
})

test('rejected, reused or wrong-action tokens send neither email', async (t) => {
  const cases = [
    { success: false, 'error-codes': ['invalid-input-response'] },
    { success: false, 'error-codes': ['timeout-or-duplicate'] },
    { success: true, action: 'another-form' },
    { success: true },
  ]
  for (const [i, verdict] of cases.entries()) {
    await t.test(String(i), async (t) => {
      const { response, destinations } = await submit(t, { token: 'mock-token', verdict })
      assert.equal(response.status, 403)
      assert.deepEqual(destinations, [verify])
    })
  }
})

test('missing secret and verifier outages fail closed for contact', async (t) => {
  await t.test('no secret', async (t) => {
    const { response, destinations } = await submit(t, { token: 'mock-token', secret: null })
    assert.equal(response.status, 503)
    assert.deepEqual(destinations, [])
  })
  await t.test('network error', async (t) => {
    const { response, destinations } = await submit(t, { token: 'mock-token', verdict: new Error('offline') })
    assert.equal(response.status, 503)
    assert.deepEqual(destinations, [verify])
  })
})

for (const kind of ['pork', 'birds', 'shares']) {
  test(`${kind} orders do not depend on Turnstile`, async (t) => {
    const { response, destinations } = await submit(t, { order: { ...message, kind, items: [item] }, secret: null })
    assert.equal(response.status, 200)
    assert.deepEqual(destinations, [resend, resend])
  })
}

test('farm still receives a verified contact when the confirmation fails', async (t) => {
  const { response, destinations } = await submit(t, { token: 'mock-token', mailStatuses: [200, 503] })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).customerEmailed, false)
  assert.deepEqual(destinations, [verify, resend, resend])
})
