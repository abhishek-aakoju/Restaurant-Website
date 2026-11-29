import assert from 'node:assert/strict'
import { pbkdf2Sync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import worker from '../dist/server/index.js'
import { previewDatabase } from '../scripts/sqlite-preview.mjs'

const owner = 'owner@example.test'
const adminAccount = { email: 'staff@example.test', password: 'fixture-only-admin-password' }
const testSalt = 'nirvana-test-only-salt'
const settings = {
  NIRVANA_LOCAL_DEMO: true,
  SITES_OWNER_EMAIL: owner,
  SITES_ADMIN_LOGIN_EMAIL: adminAccount.email,
  SITES_ADMIN_PASSWORD_SALT: testSalt,
  SITES_ADMIN_PASSWORD_HASH: pbkdf2Sync(adminAccount.password, testSalt, 100000, 32, 'sha256').toString('hex'),
}
function browser(env, identity = 'owner-id', email = owner, keepCookies = true, origin = 'http://localhost') {
  let csrf = ''
  let cookie = ''
  let tabSession = ''
  async function request(path, data, method = data === undefined ? 'GET' : 'POST', withCsrf = true) {
    const headers = { cookie, 'oai-authenticated-user-id': identity, 'oai-authenticated-user-email': email }
    if (!keepCookies && tabSession && path.startsWith('/api/')) headers['x-nirvana-session-token'] = tabSession
    if (withCsrf && csrf) headers[keepCookies ? 'x-csrf-token' : 'x-nirvana-csrf-token'] = csrf
    if (data !== undefined) headers['content-type'] = 'application/json'
    const response = await worker.fetch(new Request(origin + path, {
      headers, method, body: data === undefined ? undefined : JSON.stringify(data),
    }), env)
    const setCookie = response.headers.get('set-cookie')
    if (setCookie && keepCookies) cookie = setCookie.split(';')[0]
    const body = path.startsWith('/api/') ? await response.json() : await response.text()
    if (body.csrf) csrf = body.csrf
    if (!keepCookies && body.browser_session) tabSession = body.browser_session
    return { status: response.status, headers: response.headers, body }
  }
  return request
}

test('Sites Worker persists menu, customer orders and reservations, and enforces permissions', async t => {
  const db = previewDatabase()
  t.after(() => db.close())
  const env = { DB: db, ...settings }
  const guest = browser(env)
  const second = browser(env)
  const staff = browser(env)
  const unrelated = browser(env, 'different-site-user', 'other@example.test')
  const blocked = await worker.fetch(new Request('https://nirvana.example.test/api/menu'), env)
  assert.equal(blocked.status, 401)
  for (const fetch of [guest, second, staff, unrelated]) assert.equal((await fetch('/api/session')).status, 200)
  assert.equal((await unrelated('/api/admin/login', adminAccount)).status, 403)
  assert.equal((await staff('/api/admin/login', adminAccount, 'POST', false)).status, 403)
  const login = await staff('/admin/login')
  assert.match(login.body, /type="password"/)
  assert.equal((await staff('/api/admin/login', {})).status, 400)
  assert.equal((await staff('/api/admin/login', { ...adminAccount, password: 'incorrect-password' })).status, 401)
  assert.equal((await staff('/api/admin/orders')).status, 403)
  assert.equal((await staff('/api/admin/login', adminAccount)).status, 200)
  assert.equal((await staff('/admin')).status, 200)
  assert.equal((await guest('/api/admin/orders')).status, 403)

  const addOn = { name: 'Test Soup', description: 'A temporary test dish for menu verification.', category: 'Soups',
    price_paise: 14000, image: '/static/images/corn-soup.webp', available: true, rating_tenths: 45 }
  const added = await staff('/api/admin/menu', addOn)
  assert.equal(added.status, 201)
  const dish = added.body.id
  assert.equal((await guest('/api/menu')).body.items.find(item => item.id === dish).rating_tenths, 45)
  const oldCart = (await guest('/api/cart', { id: dish, delta: 1 })).body
  assert.equal(oldCart.count, 1)
  assert.equal((await guest('/api/cart')).body.checkout_key, oldCart.checkout_key)
  assert.equal((await guest('/checkout')).status, 302)
  const customer = { email: 'customer@example.test', password: 'preview-test-only-123', name: 'Test User' }
  assert.equal((await guest('/api/register', customer)).status, 201)
  assert.equal((await guest('/checkout')).status, 200)
  assert.equal((await guest('/api/cart')).body.count, 1)
  assert.equal((await staff('/api/admin/menu/' + dish, { ...addOn, price_paise: 16000 }, 'PATCH')).status, 200)
  const payload = { checkout_key: oldCart.checkout_key, mode: 'pickup', phone: '9000000011' }
  assert.equal((await guest('/api/orders', payload)).status, 409)
  assert.equal((await guest('/api/cart/review', { checkout_key: oldCart.checkout_key })).status, 409)
  const changedCart = (await guest('/api/cart')).body
  payload.checkout_key = (await guest('/api/cart/review', { checkout_key: changedCart.checkout_key })).body.checkout_key
  const saved = await guest('/api/orders', payload)
  assert.equal(saved.status, 201, JSON.stringify(saved.body))
  assert.equal(saved.body.total_paise, 16000)
  assert.equal((await guest('/api/orders', payload)).body.id, saved.body.id)
  const order = '/api' + saved.body.status_url
  assert.equal((await guest(order + '/payment/demo', { outcome: 'failed' })).body.payment_status, 'failed')
  assert.equal((await guest(order + '/payment/demo', { outcome: 'success' })).body.payment_status, 'paid')
  assert.equal((await guest(order + '/payment/demo', { outcome: 'canceled' })).body.payment_status, 'paid')
  assert.equal((await guest('/api/logout', {})).status, 200)
  assert.equal((await guest('/api/login', customer)).status, 200)
  assert.equal((await guest('/api/orders')).body.orders[0].id, saved.body.id)
  assert.equal((await second('/api/register', { ...customer, email: 'second@example.test' })).status, 201)
  assert.equal((await second(order)).status, 404)
  assert.equal((await second(order + '/payment/demo', { outcome: 'success' })).status, 404)
  for (const status of ['preparing', 'ready_for_pickup', 'completed']) {
    const result = await staff('/api/admin/orders/' + saved.body.id, { status }, 'PATCH')
    assert.equal(result.body.fulfillment_status, status)
  }
  assert.equal((await guest(order)).body.fulfillment_status, 'completed')
  const maxDay = (await guest('/api/booking/dates')).body.max
  const booking = { date: maxDay, time: '18:00', guests: 12, name: 'Test party', phone: '9000000011' }
  const responses = await Promise.all([guest('/api/bookings', booking), second('/api/bookings', booking)])
  assert.deepEqual(responses.map(result => result.status).sort(), [201, 409])
  const result = responses.find(row => row.status === 201)
  assert.equal((await staff('/api/admin/bookings/' + result.body.id + '/cancel', {})).body.status, 'canceled')
  assert.equal((await second('/api/bookings', booking)).status, 201)
  assert.equal((await staff('/api/admin/menu/' + dish, undefined, 'DELETE')).status, 200)
  assert.ok(!(await guest('/api/menu')).body.items.some(item => item.id === dish))
})


test('Sites restores the original catalog without overwriting a staff edit and saves contact messages', async t => {
  const db = previewDatabase()
  t.after(() => db.close())
  const env = { DB: db, ...settings }
  const guest = browser(env)
  const staff = browser(env)
  const seed = JSON.parse(readFileSync(new URL('../nirvana/seed.json', import.meta.url), 'utf8'))
  const former = "INSERT INTO menu(id,name,description,category,image,price_paise,available,featured) VALUES(?,?,?,?,?,?,?,?)"
  for (const item of seed.previous_preview_menu) {
    await db.prepare(former).bind(item.id, item.name, item.description, item.category, item.image,
      item.id === 'paneer-tikka' ? 26700 : item.price_paise, +item.available, item.featured).run()
  }
  await db.prepare("INSERT INTO settings(key,value) VALUES('seeded','yes')").bind().run()
  assert.equal((await guest('/api/session')).status, 200)
  await staff('/api/session')
  assert.equal((await staff('/api/admin/login', adminAccount)).status, 200)
  const menu = (await guest('/api/menu')).body.items
  assert.equal(menu.length, 18)
  assert.equal(menu.find(row => row.id === 'paneer-tikka').price_paise, 26700)
  assert.equal(menu.find(row => row.id === 'chicken-biryani').price_paise, 21900)
  assert.equal(menu.find(row => row.id === 'chicken-biryani').rating_tenths, 50)
  assert.ok(menu.some(row => row.id === 'dragon-chicken'))
  assert.ok(!menu.some(row => row.id === 'corn-soup'))
  assert.equal((await guest('/dum')).headers.get('location'), 'http://localhost/menu/chicken-biryani')
  assert.equal((await guest('/api/menu/chicken-biryani')).body.name, 'Dum Biryani')
  assert.equal((await guest('/api/menu/no-such-dish')).status, 404)
  const contact = { name: 'Test Guest', email: 'guest@example.test', subject: 'Dine-in inquiry',
    message: 'Do you have a 12-seat table available?' }
  const reply = await guest('/api/contact', contact)
  assert.equal(reply.status, 201)
  assert.equal((await guest('/api/admin/messages')).status, 403)
  assert.equal((await staff('/api/admin/messages')).body.items[0].id, reply.body.id)
  const clip = await worker.fetch(new Request('https://nirvana.example.test/static/images/nirvana-intro.mp4', {
    headers: { Range: 'bytes=0-15' },
  }), env)
  assert.equal(clip.status, 206)
  assert.equal((await clip.arrayBuffer()).byteLength, 16)
})


test('cart, checkout, payments, and admin work when the Site browser drops app cookies', async t => {
  const db = previewDatabase()
  t.after(() => db.close())
  const env = { DB: db, ...settings }
  const guest = browser(env, 'owner-id', owner, false)
  const admin = browser(env, 'owner-id', owner, false)
  const anonymous = await worker.fetch(new Request('https://nirvana.example.test/api/session'), env)
  assert.equal(anonymous.status, 401)

  const newSession = await guest('/api/session')
  assert.match(newSession.body.browser_session, /^[a-f0-9]{64}$/)
  assert.equal((await guest('/api/cart', { id: 'chicken-biryani', delta: 1 }, 'POST', false)).body.code, 'csrf_mismatch')
  assert.equal((await guest('/api/cart', { id: 'chicken-biryani', delta: 1 })).body.count, 1)
  assert.equal((await guest('/api/session')).body.csrf, newSession.body.csrf)
  const signup = { name: 'Cookie-free Customer', email: 'guest@example.test', password: 'test-account-password' }
  const signedIn = await guest('/api/register', signup)
  assert.equal(signedIn.status, 201)
  assert.notEqual(signedIn.body.browser_session, newSession.body.browser_session)
  const cart = (await guest('/api/cart')).body
  assert.equal(cart.count, 1)
  assert.equal((await guest('/checkout')).status, 200)
  const checkout = { checkout_key: cart.checkout_key, mode: 'pickup', phone: '9000000011' }
  assert.equal((await guest('/api/orders', { ...checkout, payment_method: 'card' })).status, 400)
  const placement = await guest('/api/orders', { ...checkout, payment_method: 'upi_qr' })
  assert.equal(placement.status, 201)
  const order = placement.body
  assert.equal(order.payment_status, 'pending')
  assert.equal(order.payment_method, 'upi_qr')
  const payment = '/api' + order.status_url + '/payment/demo'
  assert.equal((await guest(payment, { outcome: 'failed' })).body.payment_status, 'failed')
  assert.equal((await guest(payment, { outcome: 'success' })).body.payment_status, 'paid')
  assert.equal((await guest('/api/orders')).body.orders.length, 1)
  assert.equal((await guest('/api/admin/orders')).status, 403)
  await admin('/api/session')
  assert.equal((await admin('/api/admin/login', adminAccount)).status, 200)
  const adminOrder = (await admin('/api/admin/orders')).body.items[0]
  assert.equal(adminOrder.id, order.id)
  assert.equal(adminOrder.payment_method, 'upi_qr')
  assert.equal((await admin('/api/admin/orders/' + order.id, { status: 'preparing' }, 'PATCH')).body.fulfillment_status, 'preparing')

  const stolen = await worker.fetch(new Request('https://nirvana.example.test/api/orders', {
    headers: {
      'oai-authenticated-user-id': 'other-site-user',
      'x-nirvana-session-token': signedIn.body.browser_session,
    },
  }), env)
  assert.equal(stolen.status, 401)
  env.SITES_ADMIN_PASSWORD_HASH = 'a'.repeat(64)
  assert.equal((await admin('/api/admin/orders')).status, 403)
})

test('the browser refreshes a stale form token once without submitting under a different account', async t => {
  const db = previewDatabase()
  const original = { fetch: globalThis.fetch, document: globalThis.document, sessionStorage: globalThis.sessionStorage }
  const { api, state } = await import('../nirvana/static/core.js')
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete globalThis[key]
      else Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
    }
    db.close()
  })
  const env = { DB: db, ...settings }
  const storage = new Map()
  globalThis.document = { body: { dataset: { hosted: 'true' } } }
  Object.defineProperty(globalThis, 'sessionStorage', {
    value: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    configurable: true,
  })
  globalThis.fetch = (path, options) => {
    const headers = new Headers(options.headers)
    headers.set('oai-authenticated-user-id', 'owner-id')
    headers.set('oai-authenticated-user-email', owner)
    return worker.fetch(new Request('https://nirvana.example.test' + path, { ...options, headers }), env)
  }
  state.session = await api('/session')
  assert.equal(storage.size, 1)
  state.session.csrf = 'expired'
  const cart = await api('/cart', { method: 'POST', data: { id: 'chicken-biryani', delta: 1 } })
  assert.equal(cart.count, 1)
  assert.equal((await api('/cart')).count, 1)
  state.session = { ...state.session, csrf: 'expired', customer: { email: 'previous@example.test' } }
  await assert.rejects(api('/cart', { method: 'POST', data: { id: 'chicken-biryani', delta: 1 } }), /sign-in changed/)
  assert.equal((await api('/cart')).count, 1)
})

test('published preview leaves orders unpaid and serves a sign-in gate for protected pages', async t => {
  const db = previewDatabase()
  t.after(() => db.close())
  const env = { DB: db, ...settings }
  const url = 'https://nirvana.example.test'
  const guest = browser(env, 'owner-id', owner, true, url)
  const gate = await guest('/admin')
  assert.match(gate.body, /data-page="access_gate"/)
  assert.doesNotMatch(gate.body, /id="admin-view"/)
  assert.equal((await guest('/api/session')).body.payment_mode, 'preview')
  await guest('/api/register', { name: 'Preview Customer', email: 'preview@example.test', password: 'preview-customer-only' })
  const cart = (await guest('/api/cart', { id: 'chicken-biryani', delta: 1 })).body
  const saved = (await guest('/api/orders', { checkout_key: cart.checkout_key, mode: 'pickup', phone: '9000000011' })).body
  assert.equal(saved.payment_mode, 'preview')
  assert.equal(saved.payment_method, 'online')
  const path = '/api' + saved.status_url
  assert.equal((await guest(path + '/payment/demo', { outcome: 'success' })).status, 403)
  assert.equal((await guest(path + '/payment/start', {})).status, 409)
  assert.equal((await guest(path)).body.payment_status, 'pending')
})
