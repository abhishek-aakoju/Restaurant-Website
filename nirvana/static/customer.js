import {
  $, api, badge, bindForm, busy, dateLabel, dateTime, empty, esc, message, money, numeric,
  paymentMethodLabel, post, state, timeLabel, toast, updateCart,
} from './core.js'
import { totals } from './catalog.js'

const returnPaths = new Set(['/', '/checkout', '/orders', '/cart'])
export function showAuth(page) {
  const form = $('#auth-form')
  const next = new URLSearchParams(location.search).get('next')
  const returnTo = returnPaths.has(next) || /^\/orders\/NV-[A-F0-9]{20}$/.test(next ?? '') ? next : '/'
  const switchLink = $('#auth-switch')
  const mode = { login: '/login', register: '/register', admin_login: '/admin/login' }[page]
  if (switchLink) {
    if (next === '/checkout') $('.auth-panel .page-heading p').textContent = 'Sign in or create an account to continue to checkout. Your cart is saved.'
    if (next && returnTo !== '/') {
      for (const link of [switchLink, ...document.querySelectorAll('#account-nav a')]) {
        const url = new URL(link.href)
        url.searchParams.set('next', returnTo)
        link.href = url.href
      }
    }
  }
  const toggle = $('.password-toggle')
  toggle?.addEventListener('click', () => {
    const password = $('#password')
    const show = password.type === 'password'
    password.type = show ? 'text' : 'password'
    toggle.textContent = show ? 'Hide' : 'Show'
    toggle.setAttribute('aria-pressed', String(show))
  })
  bindForm(form, async data => {
    await post(mode, data)
    location.assign(page === 'admin_login' ? '/admin' : returnTo)
  })
}

export async function showBooking() {
  const form = $('#booking-form')
  const slots = $('#slots')
  const submit = $('button[type=submit]', form)
  const dates = await api('/booking/dates')
  form.elements.date.min = dates.min
  form.elements.date.max = dates.max
  form.elements.date.value = dates.min

  let version = 0
  async function loadSlots() {
    const date = form.elements.date.value
    const guests = form.elements.guests.value
    const serial = ++version
    submit.disabled = true
    if (!date || !form.elements.date.validity.valid) {
      slots.innerHTML = '<p class="muted">Choose a date within the next 30 days.</p>'
      return
    }
    slots.innerHTML = '<p class="muted">Checking tables…</p>'
    try {
      const data = await api(`/booking/slots?${new URLSearchParams({ date, guests })}`)
      if (version !== serial) return
      slots.innerHTML = data.slots.length ? data.slots.map(time =>
        `<label class="slot"><input type="radio" name="time" value="${esc(time)}" required> ${timeLabel(time)}</label>`
      ).join('') : '<p class="muted">No tables are available. Try another date or group size.</p>'
    } catch (error) {
      if (version === serial) slots.innerHTML = `<p class="form-message">${esc(error.message)}</p>`
    }
  }
  for (const input of [form.elements.date, form.elements.guests]) {
    input.addEventListener('change', () => {
      message(form, '')
      loadSlots()
    })
  }
  slots.addEventListener('change', () => { submit.disabled = false })
  bindForm(form, async data => {
    try {
      const booking = await post('/bookings', { ...data, guests: numeric(data.guests) })
      const confirmation = $('#booking-confirmation')
      confirmation.hidden = false
      confirmation.innerHTML = `<h2>Reservation confirmed</h2>
        <p>Booking ID <strong>${esc(booking.id)}</strong></p>
        <p>${dateLabel(booking.date)} at ${timeLabel(booking.time)} IST · ${esc(booking.table_name)} · ${booking.guests} guest${booking.guests === 1 ? '' : 's'}</p>
        <div class="actions confirmation-actions"><a class="btn secondary" href="/booking">Make another reservation</a></div>`
      form.hidden = true
      $('.booking-aside').hidden = true
      confirmation.tabIndex = -1
      confirmation.focus()
    } catch (error) {
      if (error.status === 409) {
        await loadSlots()
        setTimeout(() => { submit.disabled = !$('input[name=time]:checked', slots) }, 0)
      }
      throw error
    }
  })
  await loadSlots()
}

export function showContact() {
  const form = $('#contact-form')
  bindForm(form, async data => {
    const result = await post('/contact', data)
    form.hidden = true
    const confirmation = $('#contact-confirmation')
    confirmation.hidden = false
    confirmation.innerHTML = `<h2>Message received</h2><p>Your reference is <strong>${esc(result.id)}</strong>.</p>`
    confirmation.tabIndex = -1
    confirmation.focus()
  })
}

function itemSummary(items) {
  return items.map(item =>
    `<div class="summary-line"><span>${item.quantity} × ${esc(item.name)}</span><span>${money(item.line_total_paise)}</span></div>`
  ).join('')
}

export function showCheckout() {
  const form = $('#checkout-form')
  const summary = $('#checkout-summary')
  const address = $('#delivery-address')
  const cart = state.cart
  const payMode = state.session.payment_mode
  if (!cart.items.length || cart.has_changes) {
    summary.outerHTML = !cart.items.length
      ? empty('Your cart is empty', 'Add dishes before starting checkout.', '/menu', 'Browse menu')
      : empty('Review the menu changes', 'Some dishes changed price or availability.', '/cart', 'Review cart')
    return
  }
  const preview = payMode === 'preview'
  if (preview) {
    $('.payment-field', form).hidden = true
    $('button[type=submit]', form).textContent = 'Save preview order'
  }
  const offline = payMode === 'disabled'
  const cash = form.querySelector('[value="cod"]')
  if (state.session.is_sites) cash.closest('label').hidden = true
  if (offline) {
    form.elements.mode.value = 'delivery'
    cash.checked = true
    for (const input of form.elements.payment_method) input.disabled = input !== cash
  }
  function updateSummary() {
    const delivery = form.elements.mode.value === 'delivery'
    cash.disabled = !delivery
    if (!delivery && cash.checked) {
      cash.checked = false
      if (!offline) form.elements.payment_method.value = 'online'
    }
    if (offline && delivery) cash.checked = true
    const button = form.querySelector('button[type=submit]')
    button.disabled = offline && !delivery
    button.textContent = cash.checked ? 'Place cash order' : preview ? 'Save preview order' : 'Continue to payment'
    address.hidden = !delivery
    form.elements.address.disabled = !delivery
    form.elements.address.required = delivery
    const method = paymentMethodLabel(form.elements.payment_method.value)
    summary.innerHTML = `<h2>Order summary</h2>${itemSummary(cart.items)}
      ${totals(cart, delivery ? cart.delivery_fee_paise : 0)}
      <p class="field-help">${cash.checked ? 'Pay the full total in cash on delivery.' : offline ? 'Choose delivery to pay in cash. Online payments are paused.' : preview ? 'Preview only · orders stay unpaid here.' :
        method + (payMode === 'demo' ? ' · Local simulation. No money is charged.' : ' · Razorpay Test Mode')}</p>`
  }
  form.hidden = false
  form.addEventListener('change', updateSummary)
  updateSummary()
  bindForm(form, async data => {
    try {
      const order = await post('/orders', { ...data, checkout_key: cart.checkout_key })
      location.assign(order.status_url)
    } catch (error) {
      if (!error.details?.review_cart) throw error
      updateCart(await api('/cart'))
      form.hidden = true
      summary.outerHTML = empty('Review the menu changes', error.message, '/cart', 'Review cart')
    }
  })
}

export async function showOrders() {
  const list = $('#orders-list')
  const response = await api('/orders')
  list.innerHTML = response.orders.length ? response.orders.map(order =>
    `<article class="panel record">
      <div><h2>${esc(order.id)}</h2><p class="muted">${dateTime(order.created_at)} IST · ${order.mode === 'pickup' ? 'Pickup' : 'Delivery'}</p>
        <p>${order.items.map(item => `${item.quantity} × ${esc(item.name)}`).join(' · ')}</p>
        <div class="badges">${badge(order.payment_status, 'Payment · ')}${badge(order.fulfillment_status, 'Order · ')}</div>
      </div>
      <div class="actions"><span class="price">${money(order.total_paise)}</span><a class="btn secondary" href="${esc(order.status_url)}">View order</a></div>
    </article>`
  ).join('') : empty('No orders yet', 'Your orders will appear here after checkout.', '/menu', 'Explore menu')
}

let hostedCheckout
function loadRazorpay() {
  if (window.Razorpay) return Promise.resolve(window.Razorpay)
  if (hostedCheckout) return hostedCheckout
  hostedCheckout = new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = 'https://checkout.razorpay.com/v1/checkout.js'
    script.onload = () => window.Razorpay ? resolve(window.Razorpay) : reject(new Error('Razorpay Checkout could not initialize.'))
    script.onerror = () => {
      script.remove()
      reject(new Error('Razorpay Checkout could not load. Try again.'))
    }
    document.head.append(script)
  }).catch(error => {
    hostedCheckout = null
    throw error
  })
  return hostedCheckout
}

function orderButtons(order) {
  if (order.payment_mode === 'cod') return order.payment_status === 'paid'
    ? '<p>Cash collected.</p>' : '<p>Order confirmed. Pay in cash on delivery.</p>'
  if (order.payment_status === 'paid' || !state.session.customer) return ''
  if (state.session.payment_mode === 'preview') {
    return '<p class="notice neutral">This private preview saves orders with payment pending. Use the Flask app for test payments.</p>'
  }
  if (order.payment_mode !== state.session.payment_mode) {
    return '<p class="notice neutral">The payment method for this order is currently unavailable.</p>'
  }
  const demo = order.payment_mode === 'demo'
  const qr = order.payment_method === 'upi_qr' && !order.awaiting_capture ? `<figure class="payment-qr">
    <img src="/static/images/demo-upi-qr.png" alt="Scan a demo QR that contains a practice message" width="168" height="168">
    <figcaption><strong>Demo UPI QR</strong><p>This code is for practice. ${demo
      ? 'Use a simulation below to update the order.'
      : 'Use Razorpay UPI Test Mode below to test the payment.'}</p></figcaption>
  </figure>` : ''
  if (demo) {
    return `${qr}<p class="notice neutral">Local payment simulation. Choose an outcome for this order. No money will be charged.</p>
      <div class="actions payment-actions">
        <button type="button" class="btn primary" data-demo="success">Simulate success</button>
        <button type="button" class="btn secondary" data-demo="failed">Simulate failure</button>
        <button type="button" class="btn secondary" data-demo="canceled">Simulate cancellation</button>
        <button type="button" class="btn secondary" data-demo="pending">Simulate pending</button>
      </div>`
  }
  return `${qr}<p class="field-help">Razorpay Checkout · Test Mode</p><div class="actions payment-actions">
    ${order.awaiting_capture ? '' : `<button type="button" class="btn primary" data-pay>${
      ['failed', 'canceled'].includes(order.payment_status) ? 'Retry test payment' : 'Open Razorpay Test Checkout'
    }</button>`}
    <button type="button" class="btn secondary" data-check>Check payment status</button></div>`
}

export async function showOrder() {
  const view = $('#order-detail')
  const ref = location.pathname.split('/').filter(Boolean).at(-1)
  const path = `/orders/${encodeURIComponent(ref)}`
  let order = await api(path)
  function draw() {
    view.innerHTML = `<div class="two-column">
      <article class="panel order-panel"><h2>${esc(order.id)}</h2>
        <div class="badges">${badge(order.payment_status, 'Payment · ')}${badge(order.fulfillment_status, 'Order · ')}</div>
        <dl class="details"><div><dt>Placed</dt><dd>${dateTime(order.created_at)} IST</dd></div>
          <div><dt>Fulfillment method</dt><dd>${order.mode === 'pickup' ? 'Pickup' : 'Delivery'}</dd></div>
          <div><dt>Payment method</dt><dd>${paymentMethodLabel(order.payment_method)}</dd></div>
          <div><dt>Name</dt><dd>${esc(order.customer_name)}</dd></div><div><dt>Phone number</dt><dd>${esc(order.phone)}</dd></div>
          ${order.mode === 'delivery' ? `<div><dt>Delivery address</dt><dd>${esc(order.address)}</dd></div>` : ''}
        </dl>
        ${order.awaiting_capture ? '<p class="notice neutral">Payment was authorized. We’re waiting for Razorpay to confirm capture.</p>' : ''}
        ${order.payment_status === 'failed' ? '<p class="notice">Payment failed. Retry with this order reference when you’re ready.</p>' : ''}
        ${order.payment_status === 'canceled' ? '<p class="notice neutral">Checkout was canceled. You can retry using this same order reference.</p>' : ''}
        ${order.payment_status === 'paid' && order.payment_mode === 'demo' ? '<p class="field-help">Paid in simulation.</p>' : ''}
        ${orderButtons(order)}
      </article>
      <aside class="panel summary-panel"><h2>Order items</h2>${itemSummary(order.items)}${totals(order, order.delivery_fee_paise)}</aside>
    </div>`
  }
  function update(next, note) {
    order = next
    draw()
    if (note) toast(note)
  }
  async function realPayment() {
    const result = await post(path + '/payment/start')
    if (!result.checkout) {
      update(result.order, 'Payment status updated.')
      return
    }
    const Razorpay = await loadRazorpay()
    let processing = false
    await new Promise((resolve, reject) => {
      const finish = async (route, data, note) => {
        if (processing) return
        processing = true
        try {
          const updated = await post(path + '/payment/' + route, data)
          update(updated, note)
          resolve()
        } catch (error) {
          reject(error)
        }
      }
      const checkout = new Razorpay({
        ...result.checkout,
        handler: data => finish('verify', data, 'Payment status updated.'),
        modal: { ondismiss: () => finish('notice', { event: 'canceled' }, 'Checkout closed.') },
        retry: { enabled: false },
      })
      checkout.on('payment.failed', () => finish('notice', { event: 'failed' }, 'Payment status updated.'))
      checkout.open()
    })
  }
  view.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button) return
    busy(button, async () => {
      if (button.dataset.demo) {
        update(await post(path + '/payment/demo', { outcome: button.dataset.demo }), 'Simulated payment status updated.')
      } else if (button.hasAttribute('data-check')) {
        update(await post(path + '/payment/check'), 'Payment status updated.')
      } else if (button.hasAttribute('data-pay')) {
        await realPayment()
      }
    })
  })
  draw()
}
