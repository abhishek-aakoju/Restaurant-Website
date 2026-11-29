// The hosted prototype uses the same Jinja-rendered screens and browser modules as Flask.
// Sites authenticates the owner at the edge. Restaurant roles and records are stored in D1.
import { ASSETS, PAGES, SEED } from './generated.js'

const CATEGORIES = ['Starters', 'Soups', 'Biryani', 'Desserts', 'Drinks']
const DAY = 86400000
const DELIVERY_FEE = 4000
const PAYMENT_METHODS = ['online', 'upi', 'upi_qr']
function paymentMode(ctx) {
  const local = ctx.url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(ctx.url.hostname)
  return local && ctx.env.NIRVANA_LOCAL_DEMO === true ? 'demo' : 'preview'
}
const ORDER_REF = /^NV-[0-9A-F]{20}$/
const SAFE_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https: data:; object-src 'none'; base-uri 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
}
const textEncoder = new TextEncoder()

class HttpError extends Error {
  constructor(message, status = 400, details = {}) {
    super(message)
    this.status = status
    this.details = details
  }
}
function need(condition, message, status = 400, details) {
  if (!condition) throw new HttpError(message, status, details)
}
const statement = (db, sql, ...args) => db.prepare(sql).bind(...args)
const first = (db, sql, ...args) => statement(db, sql, ...args).first()
const exec = (db, sql, ...args) => statement(db, sql, ...args).run()
const all = async (db, sql, ...args) => (await statement(db, sql, ...args).all()).results
const nowIso = () => new Date().toISOString()
const hex = bytes => Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('')
const random = length => hex(crypto.getRandomValues(new Uint8Array(length)))
const reference = prefix => `${prefix}-${random(10).toUpperCase()}`
const sha256 = async value => hex(await crypto.subtle.digest('SHA-256', textEncoder.encode(value)))
const same = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  let difference = 0
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return difference === 0
}
const asBool = (value, label) => {
  need(typeof value === 'boolean', label + ' must be true or false.')
  return +value
}
function text(value, label, min, max) {
  const result = typeof value === 'string' ? value.trim() : ''
  need(result.length >= min && result.length <= max, `${label} must be ${min}–${max} characters.`)
  return result
}
function integer(value, label, min, max) {
  need(Number.isInteger(value) && value >= min && value <= max, `${label} must be a whole number from ${min} to ${max}.`)
  return value
}
function email(value) {
  const normalized = text(value, 'Email address', 3, 254).toLowerCase()
  need(/^[^@\s]+@[^@\s.]+(?:\.[^@\s.]+)+$/.test(normalized), 'Enter a valid email address.')
  return normalized
}
function password(value) {
  need(typeof value === 'string' && value.length >= 8 && value.length <= 128, 'Password must be 8–128 characters.')
  return value
}
async function passwordHash(value, salt) {
  const key = await crypto.subtle.importKey('raw', textEncoder.encode(password(value)), 'PBKDF2', false, ['deriveBits'])
  const bytes = await crypto.subtle.deriveBits({
    name: 'PBKDF2', salt: textEncoder.encode(salt), hash: 'SHA-256', iterations: 100000,
  }, key, 256)
  return hex(bytes)
}
function phone(value) {
  const result = text(value, 'Phone number', 10, 24).replace(/[ ()-]/g, '')
  need(/^\+?[0-9]{10,15}$/.test(result), 'Enter a phone number with 10–15 digits.')
  return result
}
function image(value) {
  const candidate = text(value, 'Image URL', 3, 500)
  if (/^\/static\/images\/[a-z0-9-]+\.(webp|png|jpe?g)$/.test(candidate)) return candidate
  try {
    const url = new URL(candidate)
    if (url.protocol === 'https:' && url.hostname && !url.username && !url.password && !/\s/.test(candidate)) return url.href
  } catch { /* Validation message below. */ }
  throw new HttpError('Use an HTTPS image URL or a local /static/images/ path.')
}
async function jsonData(request) {
  need(request.headers.get('content-type')?.startsWith('application/json'), 'Send a JSON object.')
  const raw = await request.text()
  need(raw.length <= 65536, 'The request is too large.', 413)
  let data
  try { data = JSON.parse(raw) } catch { throw new HttpError('Send a JSON object.') }
  need(data && typeof data === 'object' && !Array.isArray(data), 'Send a JSON object.')
  return data
}
function response(ctx, payload, status = 200) {
  const headers = { ...SAFE_HEADERS, 'cache-control': 'no-store', 'content-type': 'application/json' }
  if (ctx.cookie) headers['set-cookie'] = ctx.cookie
  return new Response(JSON.stringify(payload), { status, headers })
}
function html(page, status = 200) {
  return new Response(PAGES[page], { status, headers: {
    ...SAFE_HEADERS, 'cache-control': 'no-store', 'content-type': 'text/html; charset=utf-8',
  } })
}
function asset(request, path) {
  const file = ASSETS[path.replace(/^\/static\/v[2-5]\//, '/static/')]
  if (!file) return null
  const caching = file.binary ? 'private, max-age=900' : 'private, no-cache'
  const headers = { 'content-type': file.type, 'cache-control': caching, 'x-content-type-options': 'nosniff' }
  if (request.method === 'HEAD') return new Response(null, { headers })
  const content = file.binary ? Uint8Array.from(atob(file.content), char => char.charCodeAt(0)) : file.content
  if (file.type === 'video/mp4') {
    headers['accept-ranges'] = 'bytes'
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') ?? '')
    if (range && (range[1] || range[2])) {
      const size = content.length
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]))
      const end = range[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1
      if (start > end || start >= size) {
        return new Response(null, { status: 416, headers: { ...headers, 'content-range': 'bytes */' + size } })
      }
      return new Response(content.subarray(start, end + 1), {
        status: 206,
        headers: { ...headers, 'content-range': 'bytes ' + start + '-' + end + '/' + size },
      })
    }
  }
  return new Response(content, { headers })
}

function menuParameters(item) {
  return [item.name, item.description, item.category, item.image, item.price_paise, +item.available, item.featured]
}

async function seed(db) {
  if (await first(db, "SELECT value FROM settings WHERE key='menu_ratings_seeded'")) return
  const alreadyRestored = await first(db, "SELECT value FROM settings WHERE key='original_menu_seeded'")
  const updates = (alreadyRestored ? [] : SEED.previous_preview_menu).map(before => {
    const after = SEED.menu.find(item => item.id === before.id)
    const existing = [before.id, ...menuParameters(before)]
    const match = 'WHERE id=? AND name=? AND description=? AND category=? AND image=? AND price_paise=? AND available=? AND featured=? AND deleted=0'
    if (after) {
      return statement(db, 'UPDATE menu SET name=?,description=?,category=?,image=?,price_paise=?,available=?,featured=? ' + match,
        ...menuParameters(after), ...existing)
    }
    return statement(db, 'UPDATE menu SET available=0,deleted=1 ' + match, ...existing)
  })
  await db.batch([
    ...updates,
    ...SEED.menu.map(item => statement(db, 'INSERT OR IGNORE INTO menu(id,name,description,category,image,price_paise,available,featured,rating_tenths) VALUES(?,?,?,?,?,?,?,?,?)',
      item.id, ...menuParameters(item), item.rating_tenths)),
    ...SEED.menu.filter(item => item.rating_tenths != null).map(item => statement(db,
      'UPDATE menu SET rating_tenths=? WHERE id=? AND name=? AND rating_tenths IS NULL',
      item.rating_tenths, item.id, item.name)),
    ...SEED.tables.map(table => statement(db, 'INSERT OR IGNORE INTO dining_tables(id,name,capacity,active) VALUES(?,?,?,?)',
      table.id, table.name, table.capacity, +table.active)),
    ...SEED.hours_slots.map(time => statement(db, 'INSERT OR IGNORE INTO booking_slots(time,enabled) VALUES(?,?)',
      time, +SEED.enabled_slots.includes(time))),
    statement(db, "INSERT OR IGNORE INTO settings(key,value) VALUES('menu_ratings_seeded','yes')"),
  ])
}

function setCookie(ctx, token) {
  const secure = ctx.url.protocol === 'https:' ? '; Secure' : ''
  ctx.cookie = `nirvana_preview=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${secure}`
}
async function loadSession(ctx) {
  const cookies = ctx.request.headers.get('cookie') || ''
  const cookieToken = /(?:^|;\s*)nirvana_preview=([a-f0-9]{64})(?:;|$)/.exec(cookies)?.[1]
  // A private Site can be rendered without the app cookie. The browser's tab can
  // present the same random token explicitly, still scoped to its Sites identity.
  const browserToken = ctx.request.headers.get('x-nirvana-session-token')
  const tokens = new Set([cookieToken, browserToken])
  for (const token of tokens) {
    if (!token || !/^[a-f0-9]{64}$/.test(token)) continue
    ctx.session = await first(ctx.db,
      'SELECT * FROM sessions WHERE id=? AND site_user_id=? AND expires_at>?',
      await sha256(token), ctx.identity, Date.now())
    if (ctx.session) {
      ctx.sessionToken = token
      return
    }
  }
}
async function createSession(ctx) {
  const token = random(32)
  const id = await sha256(token)
  const csrf = random(32)
  const cartId = random(16)
  const expires = Date.now() + 7 * DAY
  await ctx.db.batch([
    statement(ctx.db, 'DELETE FROM sessions WHERE expires_at<?', Date.now()),
    statement(ctx.db, 'INSERT INTO sessions(id,site_user_id,csrf,cart_id,expires_at) VALUES(?,?,?,?,?)',
      id, ctx.identity, csrf, cartId, expires),
  ])
  ctx.session = { id, csrf, cart: '{}', cart_id: cartId, customer_id: null, admin: 0 }
  setCookie(ctx, token)
  return token
}
async function rotate(ctx, changes) {
  const token = random(32)
  const id = await sha256(token)
  const csrf = random(32)
  const customer = 'customer_id' in changes ? changes.customer_id : ctx.session.customer_id
  const admin = 'admin' in changes ? changes.admin : ctx.session.admin
  const result = await exec(ctx.db, 'UPDATE sessions SET id=?, csrf=?, customer_id=?, admin=?, expires_at=? WHERE id=?',
    id, csrf, customer, admin, Date.now() + 7 * DAY, ctx.session.id)
  need(result.meta.changes, 'This session expired. Refresh the page and try again.', 409)
  Object.assign(ctx.session, { id, csrf, customer_id: customer, admin })
  setCookie(ctx, token)
  return { ok: true, csrf, browser_session: token }
}
const isOwner = ctx => !!ctx.env.SITES_OWNER_EMAIL && same(ctx.edgeEmail, ctx.env.SITES_OWNER_EMAIL.trim().toLowerCase())
function adminRevision(ctx) {
  const hash = ctx.env.SITES_ADMIN_PASSWORD_HASH
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) return null
  // A credential change also invalidates existing admin sessions. Legacy owner
  // sessions used 1, which cannot grant access through the password login.
  return Number.parseInt(hash.slice(0, 12), 16) + 2
}
const hasAdmin = ctx => isOwner(ctx) && !!ctx.session?.admin && ctx.session.admin === adminRevision(ctx)
function requireAdmin(ctx) { need(hasAdmin(ctx), 'Admin login required.', 403) }
async function adminAuth(ctx, data) {
  need(isOwner(ctx), 'Private Site owner access is required.', 403)
  const configuredEmail = ctx.env.SITES_ADMIN_LOGIN_EMAIL?.trim().toLowerCase()
  const salt = ctx.env.SITES_ADMIN_PASSWORD_SALT
  const revision = adminRevision(ctx)
  need(configuredEmail && salt && revision, 'Admin sign-in is temporarily unavailable.', 503)
  const address = email(data.email)
  const hash = await passwordHash(data.password, salt)
  need(same(hash, ctx.env.SITES_ADMIN_PASSWORD_HASH) && same(address, configuredEmail),
    'Admin email or password is incorrect.', 401)
  return rotate(ctx, { admin: revision, customer_id: null })
}
function requireCustomer(ctx) {
  need(ctx.session?.customer_id, 'Log in to continue.', 401)
  return ctx.session.customer_id
}
async function customerAuth(ctx, action, data) {
  const address = email(data.email)
  let account
  if (action === 'register') {
    const salt = random(16)
    account = { id: random(12), name: text(data.name, 'Name', 2, 80) }
    const hash = await passwordHash(data.password, salt)
    const result = await exec(ctx.db, 'INSERT OR IGNORE INTO customers(id,site_user_id,name,email,salt,password_hash,created_at) VALUES(?,?,?,?,?,?,?)',
      account.id, ctx.identity, account.name, address, salt, hash, nowIso())
    need(result.meta.changes, 'An account with this email already exists.', 409)
  } else {
    account = await first(ctx.db, 'SELECT * FROM customers WHERE site_user_id=? AND email=?', ctx.identity, address)
    const hash = await passwordHash(data.password, account?.salt ?? '4fb236d62c3a7eb7291d5d8e6493d781')
    need(account && same(hash, account.password_hash), 'Email address or password is incorrect.', 401)
  }
  return rotate(ctx, { customer_id: account.id, admin: 0 })
}
async function sessionInfo(ctx) {
  const recover = ctx.url.searchParams.get('recover') === '1'
  const token = ctx.session ? (recover ? ctx.sessionToken : null) : await createSession(ctx)
  const customer = ctx.session.customer_id ? await first(ctx.db,
    'SELECT name,email FROM customers WHERE id=? AND site_user_id=?',
    ctx.session.customer_id, ctx.identity) : null
  return {
    csrf: ctx.session.csrf, customer, admin: hasAdmin(ctx), payment_mode: paymentMode(ctx), is_sites: true,
    ...(token ? { browser_session: token } : {}),
  }
}

const menuShape = ({ deleted, ...item }) => ({ ...item, available: !!item.available })
async function menu(db, admin = false) {
  const sort = admin ? 'name' : 'featured DESC, name'
  return { items: (await all(db, 'SELECT * FROM menu WHERE deleted=0 ORDER BY ' + sort)).map(menuShape), categories: CATEGORIES }
}

const selections = ctx => JSON.parse(ctx.session?.cart ?? '{}')
async function cartView(ctx) {
  const cart = selections(ctx)
  const ids = Object.keys(cart)
  const rows = ids.length ? await all(ctx.db, `SELECT * FROM menu WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids) : []
  const items = ids.map(id => {
    const selected = cart[id]
    const row = rows.find(item => item.id === id)
    const available = !!(row?.available && !row?.deleted)
    const price = row?.price_paise ?? selected.price_paise
    return {
      id, name: row?.name ?? 'Removed menu item', image: row?.image ?? null, quantity: selected.quantity,
      price_paise: price, previous_price_paise: selected.price_paise,
      available, changed: !available || selected.price_paise !== price,
      line_total_paise: available ? price * selected.quantity : 0,
    }
  })
  const quote = items.slice().sort((a, b) => a.id.localeCompare(b.id)).map(item => [item.id, item.quantity, item.price_paise, item.available])
  return {
    items, count: items.reduce((sum, item) => sum + item.quantity, 0),
    subtotal_paise: items.reduce((sum, item) => sum + item.line_total_paise, 0),
    has_changes: items.some(item => item.changed),
    checkout_key: await sha256(JSON.stringify([ctx.session?.cart_id, quote])),
    delivery_fee_paise: DELIVERY_FEE,
  }
}
async function replaceCart(ctx, cart) {
  const cartId = random(16)
  const serialized = JSON.stringify(cart)
  const result = await exec(ctx.db, 'UPDATE sessions SET cart=?,cart_id=? WHERE id=? AND cart_id=?',
    serialized, cartId, ctx.session.id, ctx.session.cart_id)
  if (!result.meta.changes) return false
  Object.assign(ctx.session, { cart: serialized, cart_id: cartId })
  return true
}
async function changeCart(ctx, data) {
  const id = data.id
  need(typeof id === 'string' && /^[a-z0-9-]{1,40}$/.test(id), 'Select a menu item.')
  const cart = selections(ctx)
  const previous = cart[id]
  const current = previous?.quantity ?? 0
  const quantity = integer('delta' in data ? current + integer(data.delta, 'Quantity change', -1, 1) : data.quantity, 'Quantity', 0, 20)
  if (quantity === current) return cartView(ctx)
  if (!quantity) {
    delete cart[id]
  } else {
    const item = await first(ctx.db, 'SELECT * FROM menu WHERE id=? AND deleted=0', id)
    need(quantity < current || item?.available, 'This dish is currently unavailable.', 409)
    need(previous || Object.keys(cart).length < 16, 'Your cart can contain up to 16 different dishes.')
    cart[id] = { quantity, price_paise: previous?.price_paise ?? item.price_paise }
  }
  need(await replaceCart(ctx, cart), 'Your cart changed in another tab. Refresh and try again.', 409)
  return cartView(ctx)
}
async function reviewCart(ctx, data) {
  const cart = selections(ctx)
  const latest = await cartView(ctx)
  need(data.checkout_key === latest.checkout_key, 'The menu changed again. Review the updated cart before accepting.', 409, { review_cart: true })
  const prices = latest.items.filter(item => item.available && item.changed)
  for (const item of prices) cart[item.id] = { quantity: item.quantity, price_paise: item.price_paise }
  if (prices.length) need(await replaceCart(ctx, cart), 'Your cart changed in another tab. Refresh and try again.', 409)
  return cartView(ctx)
}

function istCalendar() {
  const inIndia = new Date(Date.now() + 330 * 60 * 1000).toISOString()
  const today = inIndia.slice(0, 10)
  const latest = new Date(Date.parse(today + 'T00:00:00Z') + 30 * DAY).toISOString().slice(0, 10)
  return { today, latest, time: inIndia.slice(11, 16) }
}
function bookingDate(value, calendar) {
  const { today, latest } = calendar
  need(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value), 'Choose a valid reservation date.')
  const parsed = new Date(value + 'T00:00:00Z')
  need(!Number.isNaN(+parsed) && parsed.toISOString().slice(0, 10) === value, 'Choose a valid reservation date.')
  need(today <= value && value <= latest, 'Choose a date from today through 30 days ahead.')
  return value
}
async function bookingSlots(ctx) {
  const calendar = istCalendar()
  const date = bookingDate(ctx.url.searchParams.get('date'), calendar)
  const guests = integer(Number(ctx.url.searchParams.get('guests')), 'Guest count', 1, 12)
  const rows = await all(ctx.db, `SELECT time FROM booking_slots s WHERE enabled=1 AND time>? AND EXISTS (
    SELECT 1 FROM dining_tables t WHERE t.active=1 AND t.deleted=0 AND t.capacity>=? AND NOT EXISTS (
      SELECT 1 FROM reservations r WHERE r.date=? AND r.time=s.time AND r.table_id=t.id AND r.status='confirmed'
    )
  ) ORDER BY time`, date === calendar.today ? calendar.time : '', guests, date)
  return { slots: rows.map(row => row.time) }
}
async function reserve(ctx, data) {
  const calendar = istCalendar()
  const date = bookingDate(data.date, calendar)
  const time = data.time
  const guests = integer(data.guests, 'Guest count', 1, 12)
  const name = text(data.name, 'Name', 2, 80)
  const number = phone(data.phone)
  need(SEED.hours_slots.includes(time) && (date > calendar.today || time > calendar.time),
    'That seating is unavailable. Choose another time.', 409)
  const row = await first(ctx.db, `INSERT INTO reservations(id,date,time,table_id,table_name,name,phone,guests,status,created_at)
    SELECT ?,?,?,t.id,t.name,?,?,?,'confirmed',? FROM dining_tables t
    WHERE t.active=1 AND t.deleted=0 AND t.capacity>=?
      AND EXISTS (SELECT 1 FROM booking_slots WHERE time=? AND enabled=1)
      AND NOT EXISTS (SELECT 1 FROM reservations WHERE date=? AND time=? AND table_id=t.id AND status='confirmed')
    ORDER BY t.capacity, t.name, t.id LIMIT 1
    RETURNING id,date,time,table_name,guests`,
    reference('NB'), date, time, name, number, guests, nowIso(), guests, time, date, time)
  need(row, 'That seating is unavailable. Choose another time or date.', 409)
  return row
}

function orderShape({ customer_id, checkout_key, items, ...row }) {
  return { ...row, payment_method: row.payment_method ?? 'online', items: JSON.parse(items), awaiting_capture: false, status_url: '/orders/' + row.id }
}
async function findOrder(ctx, ref, acceptAdmin = false) {
  need(ORDER_REF.test(ref), 'Order unavailable.', 404)
  const order = acceptAdmin && !ctx.session?.customer_id && hasAdmin(ctx)
    ? await first(ctx.db, 'SELECT * FROM orders WHERE id=?', ref)
    : await first(ctx.db, 'SELECT * FROM orders WHERE id=? AND customer_id=?', ref, requireCustomer(ctx))
  need(order, 'Order unavailable.', 404)
  return order
}
async function placeOrder(ctx, data) {
  const id = requireCustomer(ctx)
  const key = data.checkout_key
  need(typeof key === 'string' && /^[a-f0-9]{64}$/.test(key), 'Reload checkout and review your order.')
  const query = 'SELECT * FROM orders WHERE customer_id=? AND checkout_key=?'
  const existing = await first(ctx.db, query, id, key)
  const cart = await cartView(ctx)
  if (existing) {
    if (cart.checkout_key === key) await replaceCart(ctx, {})
    return [orderShape(existing), 200]
  }
  need(cart.items.length, 'Your cart is empty.', 409)
  need(key === cart.checkout_key && !cart.has_changes, 'Your cart or menu prices changed. Review the cart and try again.', 409, { review_cart: true })
  const mode = data.mode
  need(mode === 'pickup' || mode === 'delivery', 'Choose pickup or delivery.')
  const paymentMethod = 'payment_method' in data ? data.payment_method : 'online'
  need(PAYMENT_METHODS.includes(paymentMethod), 'Select an available payment method.')
  const address = mode === 'delivery' ? text(data.address, 'Delivery address', 8, 300) : ''
  const number = phone(data.phone)
  const customer = await first(ctx.db, 'SELECT name FROM customers WHERE id=? AND site_user_id=?', id, ctx.identity)
  need(customer, 'Log in to continue.', 401)
  const items = cart.items.map(({ id, name, price_paise, quantity, line_total_paise }) => ({ id, name, price_paise, quantity, line_total_paise }))
  const fee = mode === 'delivery' ? DELIVERY_FEE : 0
  const now = nowIso()
  const submitted = await first(ctx.db, `INSERT INTO orders
    (id,customer_id,customer_name,checkout_key,items,subtotal_paise,delivery_fee_paise,total_paise,mode,phone,address,payment_method,payment_mode,created_at,updated_at)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM sessions WHERE id=? AND cart_id=?)
    ON CONFLICT(customer_id,checkout_key) DO NOTHING RETURNING *`,
    reference('NV'), id, customer.name, key, JSON.stringify(items), cart.subtotal_paise, fee, cart.subtotal_paise + fee,
    mode, number, address, paymentMethod === 'online' ? null : paymentMethod, paymentMode(ctx), now, now, ctx.session.id, ctx.session.cart_id)
  const order = submitted ?? await first(ctx.db, query, id, key)
  need(order, 'Your cart changed. Review it and try again.', 409, { review_cart: true })
  await replaceCart(ctx, {})
  return [orderShape(order), submitted ? 201 : 200]
}
async function simulatePayment(ctx, ref, data) {
  const order = await findOrder(ctx, ref)
  need(paymentMode(ctx) === 'demo' && order.payment_mode === 'demo', 'Payment simulation is available only in the local demo.', 403)
  const outcome = data.outcome
  need(['success', 'failed', 'canceled', 'pending'].includes(outcome), 'Select a simulated payment outcome.')
  const now = nowIso()
  if (outcome === 'success') {
    await exec(ctx.db, `UPDATE orders SET payment_status='paid', fulfillment_status='received',
      paid_at=?, updated_at=? WHERE id=? AND payment_status<>'paid'`, now, now, order.id)
  } else {
    await exec(ctx.db, "UPDATE orders SET payment_status=?, updated_at=? WHERE id=? AND payment_status<>'paid'",
      outcome, now, order.id)
  }
  return orderShape(await findOrder(ctx, ref))
}

function dishFields(data) {
  need(CATEGORIES.includes(data.category), 'Choose a menu category.')
  return [
    text(data.name, 'Dish name', 2, 80), text(data.description, 'Description', 5, 280),
    data.category, image(data.image), integer(data.price_paise, 'Price in paise', 100, 1000000),
    asBool(data.available, 'Availability'),
  ]
}
async function manageDish(ctx, method, id, data) {
  let item
  const rating = data.rating_tenths == null ? null : integer(data.rating_tenths, 'Rating in tenths', 10, 50)
  if (method === 'POST' && !id) {
    item = await first(ctx.db, 'INSERT INTO menu(id,name,description,category,image,price_paise,available,rating_tenths) VALUES(?,?,?,?,?,?,?,?) RETURNING *',
      random(12), ...dishFields(data), rating)
  } else if (method === 'PATCH' && id) {
    if (Object.keys(data).length === 1 && 'available' in data) {
      item = await first(ctx.db, 'UPDATE menu SET available=? WHERE id=? AND deleted=0 RETURNING *',
        asBool(data.available, 'Availability'), id)
    } else {
      item = await first(ctx.db, 'UPDATE menu SET name=?, description=?, category=?, image=?, price_paise=?, available=?, rating_tenths=CASE WHEN ? THEN ? ELSE rating_tenths END WHERE id=? AND deleted=0 RETURNING *',
        ...dishFields(data), +('rating_tenths' in data), rating, id)
    }
  } else if (method === 'DELETE' && id) {
    item = await first(ctx.db, 'UPDATE menu SET deleted=1, available=0 WHERE id=? AND deleted=0 RETURNING id', id)
  }
  need(item, 'Dish unavailable.', 404)
  return method === 'DELETE' ? { ok: true } : menuShape(item)
}
const tableShape = ({ deleted, ...table }) => ({ ...table, active: !!table.active })
const tableFields = data => [
  text(data.name, 'Table name', 2, 40), integer(data.capacity, 'Seats', 1, 12), asBool(data.active, 'Active'),
]
async function manageTable(ctx, method, id, data) {
  let row
  if (method === 'POST' && !id) {
    row = await first(ctx.db, 'INSERT INTO dining_tables(id,name,capacity,active) VALUES(?,?,?,?) RETURNING *', random(12), ...tableFields(data))
  } else if (method === 'PATCH' && id) {
    row = await first(ctx.db, 'UPDATE dining_tables SET name=?,capacity=?,active=? WHERE id=? AND deleted=0 RETURNING *', ...tableFields(data), id)
  } else if (method === 'DELETE' && id) {
    row = await first(ctx.db, 'UPDATE dining_tables SET deleted=1,active=0 WHERE id=? AND deleted=0 RETURNING id', id)
  }
  need(row, 'Table unavailable.', 404)
  return method === 'DELETE' ? { ok: true } : tableShape(row)
}
async function manageSlots(ctx, method, data) {
  if (method === 'PATCH') {
    const times = data.enabled
    need(Array.isArray(times) && times.every(time => SEED.hours_slots.includes(time)), 'Select seatings within restaurant hours.')
    await ctx.db.batch(SEED.hours_slots.map(time => statement(ctx.db, 'UPDATE booking_slots SET enabled=? WHERE time=?', +times.includes(time), time)))
  }
  return { options: SEED.hours_slots, enabled: (await all(ctx.db, 'SELECT time FROM booking_slots WHERE enabled=1 ORDER BY time')).map(row => row.time) }
}
function nextStatus(order) {
  if (order.payment_status !== 'paid') return null
  return {
    received: 'preparing', preparing: order.mode === 'pickup' ? 'ready_for_pickup' : 'out_for_delivery',
    ready_for_pickup: 'completed', out_for_delivery: 'completed',
  }[order.fulfillment_status] ?? null
}
const staffOrder = order => ({ ...orderShape(order), next_status: nextStatus(order) })
async function adminRoute(ctx, method, path, data) {
  requireAdmin(ctx)
  const [, , resource, id, action] = path.split('/')
  if (resource === 'logout' && method === 'POST' && !id) return rotate(ctx, { admin: 0 })
  if (resource === 'menu') {
    if (method === 'GET' && !id) return menu(ctx.db, true)
    return manageDish(ctx, method, id, data)
  }
  if (resource === 'tables') {
    if (method === 'GET' && !id) {
      return { items: (await all(ctx.db, 'SELECT * FROM dining_tables WHERE deleted=0 ORDER BY capacity,name')).map(tableShape) }
    }
    return manageTable(ctx, method, id, data)
  }
  if (resource === 'slots' && !id && ['GET', 'PATCH'].includes(method)) return manageSlots(ctx, method, data)
  if (resource === 'bookings') {
    if (method === 'GET' && !id) return { items: await all(ctx.db, 'SELECT * FROM reservations ORDER BY date DESC,time') }
    if (method === 'POST' && action === 'cancel') {
      const result = await first(ctx.db, "UPDATE reservations SET status='canceled',canceled_at=? WHERE id=? AND status='confirmed' RETURNING *",
        nowIso(), id) ?? await first(ctx.db, 'SELECT * FROM reservations WHERE id=?', id)
      need(result, 'Reservation unavailable.', 404)
      return result
    }
  }
  if (resource === 'messages' && method === 'GET' && !id) {
    return { items: await all(ctx.db, 'SELECT * FROM contact_messages ORDER BY created_at DESC') }
  }
  if (resource === 'orders') {
    if (method === 'GET' && !id) return { items: (await all(ctx.db, 'SELECT * FROM orders ORDER BY created_at DESC')).map(staffOrder) }
    if (method === 'PATCH' && id) {
      const order = await first(ctx.db, 'SELECT * FROM orders WHERE id=?', id)
      need(order, 'Order unavailable.', 404)
      const target = nextStatus(order)
      need(target && data.status === target, 'That fulfillment transition is unavailable.', 409)
      const result = await first(ctx.db, "UPDATE orders SET fulfillment_status=?,updated_at=? WHERE id=? AND payment_status='paid' AND fulfillment_status=? RETURNING *",
        target, nowIso(), id, order.fulfillment_status)
      need(result, 'The order changed. Reload it before trying again.', 409)
      return staffOrder(result)
    }
  }
  throw new HttpError('Page unavailable.', 404)
}

async function apiRoute(ctx) {
  const { request, url } = ctx
  const method = request.method
  const path = url.pathname.slice(4)
  const mutates = !['GET', 'HEAD'].includes(method)
  if (mutates) {
    const csrf = request.headers.get('x-nirvana-csrf-token') ?? request.headers.get('x-csrf-token')
    need(same(ctx.session?.csrf, csrf),
      'Your form session changed. Try submitting again.', 403, { code: 'csrf_mismatch' })
  }
  const data = mutates && method !== 'DELETE' ? await jsonData(request) : {}
  if (method === 'GET') {
    if (path === '/session') return response(ctx, await sessionInfo(ctx))
    if (path === '/menu') return response(ctx, await menu(ctx.db))
    const dishPath = /^\/menu\/([a-z0-9-]{1,40})$/.exec(path)
    if (dishPath) {
      const item = await first(ctx.db, 'SELECT * FROM menu WHERE id=? AND deleted=0', dishPath[1])
      need(item, 'Dish unavailable.', 404)
      return response(ctx, menuShape(item))
    }
    if (path === '/cart') return response(ctx, await cartView(ctx))
    if (path === '/booking/dates') {
      const { today, latest } = istCalendar()
      return response(ctx, { min: today, max: latest })
    }
    if (path === '/booking/slots') return response(ctx, await bookingSlots(ctx))
    if (path === '/orders') {
      const orders = await all(ctx.db, 'SELECT * FROM orders WHERE customer_id=? ORDER BY created_at DESC', requireCustomer(ctx))
      return response(ctx, { orders: orders.map(orderShape) })
    }
  }
  if (method === 'POST') {
    if (path === '/login' || path === '/register') return response(ctx, await customerAuth(ctx, path.slice(1), data), path === '/register' ? 201 : 200)
    if (path === '/logout') return response(ctx, await rotate(ctx, { customer_id: null }))
    if (path === '/admin/login') return response(ctx, await adminAuth(ctx, data))
    if (path === '/cart') return response(ctx, await changeCart(ctx, data))
    if (path === '/cart/review') return response(ctx, await reviewCart(ctx, data))
    if (path === '/bookings') return response(ctx, await reserve(ctx, data), 201)
    if (path === '/contact') {
      const id = reference('NM')
      const fields = [text(data.name, 'Name', 2, 80), email(data.email),
        text(data.subject, 'Subject', 3, 120), text(data.message, 'Message', 10, 2000)]
      await exec(ctx.db, 'INSERT INTO contact_messages(id,name,email,subject,message,created_at) VALUES(?,?,?,?,?,?)',
        id, ...fields, nowIso())
      return response(ctx, { id }, 201)
    }
    if (path === '/orders') return response(ctx, ...await placeOrder(ctx, data))
  }
  const orderPath = /^\/orders\/(NV-[0-9A-F]{20})(?:\/payment\/(demo|start|check))?$/.exec(path)
  if (orderPath) {
    const [, ref, action] = orderPath
    if (method === 'GET' && !action) return response(ctx, orderShape(await findOrder(ctx, ref, true)))
    if (method === 'POST' && action === 'demo') return response(ctx, await simulatePayment(ctx, ref, data))
    if (method === 'POST' && action) {
      const order = orderShape(await findOrder(ctx, ref))
      if (action === 'start') {
        need(paymentMode(ctx) === 'demo' && order.payment_mode === 'demo', 'The private preview saves unpaid orders. Test payments run in Flask.', 409)
        return response(ctx, { order, mode: 'demo' })
      }
      return response(ctx, order)
    }
  }
  if (path.startsWith('/admin/')) {
    const payload = await adminRoute(ctx, method, path, data)
    return response(ctx, payload, method === 'POST' && ['/admin/menu', '/admin/tables'].includes(path) ? 201 : 200)
  }
  throw new HttpError('Page unavailable.', 404)
}

const publicPages = {
  '/': 'home', '/menu': 'menu', '/booking': 'booking', '/cart': 'cart', '/login': 'login',
  '/register': 'register', '/admin/login': 'admin_login',
  '/about': 'about', '/services': 'services', '/contacts': 'contacts',
}
async function servePage(ctx) {
  const path = ctx.url.pathname
  if (Object.hasOwn(SEED.legacy_routes, path)) return Response.redirect(new URL(SEED.legacy_routes[path], ctx.url), 302)
  if (Object.hasOwn(publicPages, path)) return html(publicPages[path])
  if (/^\/menu\/[a-z0-9-]{1,40}$/.test(path)) return html('dish')
  // Browsers that block the app cookie must prove their tab session before
  // receiving a protected page. The gate contains no account or staff views.
  const protectedPath = path === '/admin' || path === '/checkout' || path === '/orders' || /^\/orders\/NV-[0-9A-F]{20}$/.test(path)
  if (protectedPath && !ctx.session) return html('access_gate')
  if (path === '/admin') return hasAdmin(ctx) ? html('admin') : Response.redirect(new URL('/admin/login', ctx.url), 302)
  if (path === '/checkout' || path === '/orders') {
    if (ctx.session && !ctx.session.customer_id) return Response.redirect(new URL('/login?next=' + path, ctx.url), 302)
    return html(path.slice(1))
  }
  const detail = /^\/orders\/(NV-[0-9A-F]{20})$/.exec(path)
  if (detail) {
    if (!ctx.session.customer_id && !hasAdmin(ctx)) return Response.redirect(new URL('/login?next=' + path, ctx.url), 302)
    await findOrder(ctx, detail[1], true)
    return html('order')
  }
  return html('not_found', 404)
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname.startsWith('/static/')) return asset(request, url.pathname) ?? html('not_found', 404)
    const ctx = {
      url, request, env, db: env.DB, identity: request.headers.get('oai-authenticated-user-id'),
      edgeEmail: (request.headers.get('oai-authenticated-user-email') ?? '').trim().toLowerCase(),
    }
    const isApi = url.pathname.startsWith('/api/')
    try {
      need(ctx.identity, 'Private Site access is required.', 401)
      need(ctx.db, 'The restaurant database is unavailable.', 503)
      if (isApi) await seed(ctx.db)
      await loadSession(ctx)
      return isApi ? await apiRoute(ctx) : await servePage(ctx)
    } catch (error) {
      if (!(error instanceof HttpError)) console.error('Nirvana request failed:', error?.message ?? 'Unexpected error')
      const message = error instanceof HttpError ? error.message : 'The restaurant database is temporarily unavailable.'
      const status = error instanceof HttpError ? error.status : 503
      return isApi ? response(ctx, { error: message, ...error.details }, status) : html('not_found', status)
    }
  },
}
