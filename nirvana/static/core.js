export const state = { session: null, cart: null }
export const $ = (query, root = document) => root.querySelector(query)
export const money = paise => new Intl.NumberFormat('en-IN', {
  style: 'currency', currency: 'INR', maximumFractionDigits: paise % 100 ? 2 : 0,
}).format(paise / 100)
export const dateTime = value => new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata',
}).format(new Date(value))
export const timeLabel = value => new Intl.DateTimeFormat('en-IN', {
  hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'UTC',
}).format(new Date(`2000-01-01T${value}:00Z`)).toUpperCase()
export const dateLabel = value => new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'long', timeZone: 'UTC',
}).format(new Date(`${value}T00:00:00Z`))
export const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char])

const SITE_SESSION = 'nirvana-browser-session'
const isHosted = () => document.body.dataset.hosted === 'true'
let tabSession

function readTabSession() {
  if (tabSession === undefined) {
    try {
      tabSession = sessionStorage.getItem(SITE_SESSION)
    } catch {
      tabSession = null
    }
  }
  return tabSession
}

function rememberTabSession(token) {
  if (!isHosted() || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return
  tabSession = token
  try {
    sessionStorage.setItem(SITE_SESSION, token)
  } catch {
    // The current page can still submit when browser storage is disabled.
  }
}

export async function openProtectedPage() {
  const token = readTabSession()
  const headers = token ? { 'X-Nirvana-Session-Token': token } : {}
  const response = await fetch(location.pathname, { headers, credentials: 'same-origin' })
  if (response.redirected) {
    location.replace(response.url)
    return false
  }
  const documentView = new DOMParser().parseFromString(await response.text(), 'text/html')
  const nextPage = documentView.body.dataset.page
  if (!nextPage || nextPage === 'access_gate') throw new Error('Your session is unavailable. Log in again.')
  $('#main').replaceChildren(...documentView.querySelector('main').childNodes)
  document.title = documentView.title
  document.body.dataset.page = nextPage
  return true
}

async function request(path, method, data) {
  const hosted = isHosted()
  const options = { method, credentials: 'same-origin', headers: { Accept: 'application/json' } }
  const token = hosted && readTabSession()
  if (token) options.headers['X-Nirvana-Session-Token'] = token
  if (method !== 'GET') {
    const csrfHeader = hosted ? 'X-Nirvana-CSRF-Token' : 'X-CSRF-Token'
    options.headers[csrfHeader] = state.session?.csrf ?? ''
  }
  if (data !== undefined) {
    options.headers['Content-Type'] = 'application/json'
    options.body = JSON.stringify(data)
  }
  const result = await fetch(`/api${path}`, options)
  const payload = await result.json().catch(() => ({}))
  if (!result.ok) {
    const error = new Error(payload.error ?? 'The request could not be completed. Please try again.')
    error.status = result.status
    error.details = payload
    throw error
  }
  rememberTabSession(payload.browser_session)
  return payload
}

export async function api(path, { method = 'GET', data } = {}) {
  let payload
  const previous = state.session
  try {
    payload = await request(path, method, data)
  } catch (error) {
    // A CSRF rejection happens before the form handler runs, so retrying once
    // with a fresh token will not submit the original action twice.
    if (method === 'GET' || error.details?.code !== 'csrf_mismatch' || !previous) throw error
    const current = await request(isHosted() ? '/session?recover=1' : '/session', 'GET')
    if (current.customer?.email !== previous.customer?.email || current.admin !== previous.admin) {
      throw new Error('Your sign-in changed. Reload this page before submitting again.')
    }
    state.session = current
    payload = await request(path, method, data)
  }
  if (payload.csrf && state.session) state.session.csrf = payload.csrf
  return payload
}
export const post = (path, data = {}) => api(path, { method: 'POST', data })

let toastTimer
export function toast(message) {
  const panel = $('#toast')
  panel.textContent = message
  panel.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { panel.hidden = true }, 3500)
}
export function message(form, text) {
  const element = $('.form-message', form)
  if (!element) return
  element.textContent = text
  element.hidden = !text
}
export async function busy(button, callback, onError = error => toast(error.message)) {
  if (button.disabled) return
  button.disabled = true
  try {
    await callback()
  } catch (error) {
    onError(error)
  } finally {
    button.disabled = false
  }
}
export function updateCart(cart) {
  state.cart = cart
  $('#cart-count').textContent = cart.count
  const items = cart.count === 1 ? 'item' : 'items'
  $('.btn-cart').setAttribute('aria-label', `Cart, ${cart.count} ${items}`)
}
export function empty(title, description, href, action) {
  return `<div class="panel empty"><h2>${esc(title)}</h2><p class="muted">${esc(description)}</p>${
    href ? `<a href="${esc(href)}" class="btn primary">${esc(action)}</a>` : ''
  }</div>`
}
export function radioFields(form) {
  return Object.fromEntries(new FormData(form).entries())
}
export function bindForm(form, onSubmit) {
  form.addEventListener('submit', event => {
    event.preventDefault()
    message(form, '')
    const button = event.submitter ?? $('button[type=submit]', form)
    if (button) busy(button, () => onSubmit(radioFields(form)), error => message(form, error.message))
  })
}
export function numeric(value) {
  return value.trim() ? Number(value) : NaN
}
const labels = {
  cash_due: 'Cash due on delivery', pending: 'Pending', paid: 'Paid', failed: 'Failed', canceled: 'Canceled',
  awaiting_payment: 'Awaiting payment', received: 'Received', preparing: 'Preparing',
  ready_for_pickup: 'Ready for pickup', out_for_delivery: 'Out for delivery',
  completed: 'Completed', confirmed: 'Confirmed',
}
export const label = value => labels[value] ?? value
export const paymentMethodLabel = method => method === 'cod' ? 'Cash on delivery' : method === 'upi_qr' ? 'UPI QR' : method === 'upi' ? 'UPI' : 'Online payment'
export function badge(status, prefix = '') {
  const colors = { paid: 'good', confirmed: 'good', completed: 'good', failed: 'bad', canceled: 'bad', pending: 'wait' }
  return `<span class="badge ${colors[status] ?? ''}">${esc(prefix + label(status))}</span>`
}
