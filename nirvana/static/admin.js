import { $, api, badge, bindForm, busy, dateLabel, dateTime, empty, esc, label, money, numeric, paymentMethodLabel, post, timeLabel, toast } from './core.js'

const sections = [
  ['orders', 'Orders'], ['bookings', 'Reservations'], ['menu', 'Menu'],
  ['tables', 'Tables'], ['slots', 'Booking slots'], ['messages', 'Messages'],
]
let active = 'orders'
let orderFilter = 'all'
const send = (path, method, data) => api('/admin' + path, { method, data })
const options = (values, current) => values.map(value => `<option${value === current ? ' selected' : ''}>${esc(value)}</option>`).join('')

function dishForm(item, categories) {
  return `<h2>${item ? 'Edit dish' : 'Add a dish'}</h2>
    <form method="post" class="edit-form">
      <label>Dish name<input name="name" required minlength="2" maxlength="80" value="${esc(item?.name)}"></label>
      <label>Description<textarea name="description" required minlength="5" maxlength="280" rows="3">${esc(item?.description)}</textarea></label>
      <div class="field-grid">
        <label>Category<select name="category">${options(categories, item?.category)}</select></label>
        <label>Price (₹)<input name="price" type="number" min="1" max="10000" step=".01" required value="${item ? item.price_paise / 100 : ''}"></label>
      </div>
      <label>Image URL<input name="image" required maxlength="500" value="${esc(item?.image ?? '/static/images/nirvana-biryani.webp')}"></label>
      <label>Rating (optional)<input name="rating" type="number" min="1" max="5" step=".1" value="${item?.rating_tenths == null ? '' : item.rating_tenths / 10}" placeholder="1 to 5"></label>
      <label class="choice availability-control"><input name="available" type="checkbox" ${item?.available === false ? '' : 'checked'}><span><strong>Available to order</strong><small>Turn this off to keep the dish visible without accepting orders.</small></span></label>
      <div class="form-message" role="alert" hidden></div>
      <button class="btn primary" type="submit">${item ? 'Save dish' : 'Add dish'}</button>
      ${item ? '<button class="btn secondary" type="button" data-reset>Cancel edit</button>' : ''}
    </form>`
}

function tableForm(item) {
  return `<h2>${item ? 'Edit table' : 'Add a table'}</h2>
    <form method="post" class="edit-form">
      <label>Table name<input name="name" required minlength="2" maxlength="40" value="${esc(item?.name)}"></label>
      <label>Seats<input name="capacity" type="number" min="1" max="12" step="1" required value="${item?.capacity ?? 2}"></label>
      <label class="choice"><input name="active" type="checkbox" ${item?.active === false ? '' : 'checked'}> Available for bookings</label>
      <div class="form-message" role="alert" hidden></div>
      <button class="btn primary" type="submit">${item ? 'Save table' : 'Add table'}</button>
      ${item ? '<button class="btn secondary" type="button" data-reset>Cancel edit</button>' : ''}
    </form>`
}

function paintEditable(view, response, type, refresh, selectedId) {
  const isMenu = type === 'menu'
  const heading = isMenu ? 'Menu items' : 'Tables'
  const selection = response.items.find(item => item.id === selectedId)
  const rows = response.items.map(item => {
    const enabled = isMenu ? item.available : item.active
    const status = enabled ? (isMenu ? 'Available' : 'Active') : (isMenu ? 'Unavailable' : 'Inactive')
    const description = isMenu ? `${esc(item.category)} · ${money(item.price_paise)}${
      item.rating_tenths == null ? '' : ' · ★ ' + (item.rating_tenths / 10).toFixed(1)
    }` : `${item.capacity} seats`
    return `<div class="admin-row"><div class="admin-item">
      ${isMenu ? `<img src="${esc(item.image)}" alt="" width="54" height="54" loading="lazy" referrerpolicy="no-referrer">` : ''}
      <div><strong>${esc(item.name)}</strong><p class="field-help">${description}</p>
      <span class="badge ${enabled ? 'good' : 'wait'}">${status}</span></div>
      </div><div class="admin-tools">
        <button class="btn secondary" type="button" data-edit="${esc(item.id)}">Edit</button>
        ${isMenu ? `<button class="btn secondary" type="button" data-toggle="${esc(item.id)}">${item.available ? 'Mark unavailable' : 'Make available'}</button>` : ''}
        <button class="btn secondary" type="button" data-remove="${esc(item.id)}">Remove</button>
      </div></div>`
  }).join('')
  view.innerHTML = `<div class="admin-grid"><section class="panel"><h2>${heading}</h2>
    ${rows || '<p class="muted">Nothing has been added yet.</p>'}</section>
    <section class="panel" id="editor">${isMenu ? dishForm(selection, response.categories) : tableForm(selection)}</section></div>`
  const edit = $('.edit-form', view)
  const path = '/' + type
  const itemPath = item => path + '/' + encodeURIComponent(item.id)
  bindForm(edit, async fields => {
    const payload = isMenu ? {
      name: fields.name, description: fields.description, category: fields.category,
      price_paise: Math.round(numeric(fields.price) * 100), image: fields.image, available: !!fields.available,
      rating_tenths: fields.rating ? Math.round(numeric(fields.rating) * 10) : null,
    } : { name: fields.name, capacity: numeric(fields.capacity), active: !!fields.active }
    await send(selection ? itemPath(selection) : path, selection ? 'PATCH' : 'POST', payload)
    toast(selection ? 'Changes saved.' : isMenu ? 'Dish added.' : 'Table added.')
    await refresh()
  })
  $('[data-reset]', view)?.addEventListener('click', () => paintEditable(view, response, type, refresh))
  view.querySelectorAll('[data-edit]').forEach(button => button.addEventListener('click', () => {
    paintEditable(view, response, type, refresh, button.dataset.edit)
    $('#editor input', view)?.focus()
  }))
  view.querySelectorAll('[data-remove]').forEach(button => button.addEventListener('click', () => {
    const item = response.items.find(row => row.id === button.dataset.remove)
    if (!window.confirm(`Remove ${item.name}?${isMenu ? '' : ' Existing reservations stay on the dashboard.'}`)) return
    busy(button, async () => {
      await send(itemPath(item), 'DELETE')
      toast(isMenu ? 'Dish removed.' : 'Table removed.')
      await refresh()
    })
  }))
  view.querySelectorAll('[data-toggle]').forEach(button => button.addEventListener('click', () => {
    const item = response.items.find(row => row.id === button.dataset.toggle)
    busy(button, async () => {
      await send(itemPath(item), 'PATCH', { available: !item.available })
      toast('Menu availability updated.')
      await refresh()
    })
  }))
}

function paintSlots(view, response) {
  view.innerHTML = `<form method="post" class="panel slot-admin"><h2>Booking slots</h2>
    <p class="muted">Enable 90-minute seatings during restaurant hours. Existing reservations remain active.</p>
    ${response.options.map(time => `<label class="choice">
      <input type="checkbox" name="enabled" value="${esc(time)}" ${response.enabled.includes(time) ? 'checked' : ''}> ${timeLabel(time)} IST
    </label>`).join('')}
    <div class="form-message" role="alert" hidden></div><button class="btn primary" type="submit">Save booking slots</button></form>`
  const form = $('form', view)
  bindForm(form, async () => {
    await send('/slots', 'PATCH', { enabled: new FormData(form).getAll('enabled') })
    toast('Booking slots saved.')
  })
}

function paintBookings(view, response, refresh) {
  view.innerHTML = response.items.length ? `<div class="record-list">${response.items.map(item =>
    `<article class="panel admin-record"><div class="row-heading"><h2>${esc(item.name)} · ${esc(item.table_name)}</h2>${badge(item.status)}</div>
      <p class="muted">${dateLabel(item.date)} · ${timeLabel(item.time)} IST · ${item.guests} guests</p>
      <p>${esc(item.phone)} · ${esc(item.id)}</p>
      ${item.status === 'confirmed' ? `<div class="actions"><button type="button" class="btn secondary" data-cancel="${esc(item.id)}">Cancel reservation</button></div>` : ''}
    </article>`).join('')}</div>` : empty('No reservations yet', 'New reservations will appear here.')
  view.querySelectorAll('[data-cancel]').forEach(button => button.addEventListener('click', () => {
    if (!window.confirm('Cancel this reservation and reopen the table?')) return
    busy(button, async () => {
      await post(`/admin/bookings/${encodeURIComponent(button.dataset.cancel)}/cancel`)
      toast('Reservation canceled.')
      await refresh()
    })
  }))
}

function paintOrders(view, response, refresh) {
  const groups = [
    ['all', 'All orders', () => true],
    ['unpaid', 'Unpaid', order => order.payment_status !== 'paid'],
    ['active', 'In progress', order => ['paid', 'cash_due'].includes(order.payment_status) && order.fulfillment_status !== 'completed'],
    ['completed', 'Completed', order => order.fulfillment_status === 'completed'],
  ]
  const cohorts = groups.map(([id, name, match]) => ({ id, name, items: response.items.filter(match) }))
  const filtered = cohorts.find(group => group.id === orderFilter).items
  const filters = `<div class="order-overview" aria-label="Filter orders">${cohorts.map(group =>
    `<button type="button" class="order-filter" data-order-filter="${group.id}" aria-pressed="${orderFilter === group.id}">
      <span>${group.name}</span><strong>${group.items.length}</strong>
    </button>`
  ).join('')}</div>`
  const list = filtered.length ? `<div class="record-list">${filtered.map(order =>
    `<article class="panel admin-record">
      <div class="row-heading"><div><h2>${esc(order.customer_name)}</h2><p class="field-help">${esc(order.id)}</p></div><strong class="price">${money(order.total_paise)}</strong></div>
      <p class="muted">${dateTime(order.created_at)} IST · ${order.mode === 'delivery' ? 'Delivery' : 'Pickup'}</p>
      <p>${order.items.map(item => `${item.quantity} × ${esc(item.name)}`).join(' · ')}</p>
      <div class="badges">${badge(order.payment_status, 'Payment · ')}${badge(order.fulfillment_status, 'Order · ')}</div>
      <details><summary>Customer and payment details</summary>
        <p>${esc(order.phone)}${order.address ? ' · ' + esc(order.address) : ''}</p>
        <p class="field-help">${paymentMethodLabel(order.payment_method)} · ${order.payment_mode === 'cod' ? (order.payment_status === 'paid' ? 'Cash collected' : 'Collect cash at delivery') : order.payment_mode === 'preview' ? 'Unpaid preview order' : order.payment_mode === 'demo' ? 'Simulated payment' : 'Razorpay Test Mode'}</p>
      </details>
      ${order.next_status ? `<div class="actions"><button type="button" class="btn primary" data-order="${esc(order.id)}" data-status="${esc(order.next_status)}" ${order.payment_status === 'cash_due' && order.next_status === 'completed' ? 'data-collect' : ''}>${order.payment_status === 'cash_due' && order.next_status === 'completed' ? 'Confirm cash collected &amp; complete' : 'Mark ' + esc(label(order.next_status).toLowerCase())}</button></div>` : ''}
    </article>`).join('')}</div>` : empty('No orders here', response.items.length ? 'Choose another filter to see other orders.' : 'Placed orders will appear here, including unpaid orders.')
  view.innerHTML = filters + list
  view.querySelectorAll('[data-order-filter]').forEach(button => button.addEventListener('click', () => {
    orderFilter = button.dataset.orderFilter
    paintOrders(view, response, refresh)
    view.querySelector(`[data-order-filter="${orderFilter}"]`)?.focus()
  }))
  view.querySelectorAll('[data-order]').forEach(button => button.addEventListener('click', () => busy(button, async () => {
    await send('/orders/' + encodeURIComponent(button.dataset.order), 'PATCH', { status: button.dataset.status, cash_collected: button.hasAttribute('data-collect') })
    toast('Order status updated.')
    await refresh()
  })))
}

function paintMessages(view, response) {
  view.innerHTML = response.items.length ? `<div class="record-list">${response.items.map(item =>
    `<article class="panel admin-record"><h2>${esc(item.subject)}</h2>
      <p class="muted">${esc(item.name)} · ${esc(item.email)} · ${dateTime(item.created_at)} IST</p>
      <p class="message-copy">${esc(item.message)}</p>
    </article>`
  ).join('')}</div>` : empty('No messages yet', 'New contact form messages will appear here.')
}

export async function showAdmin() {
  const tabs = $('#admin-tabs')
  const view = $('#admin-view')
  tabs.innerHTML = sections.map(([key, name]) =>
    `<button type="button" class="chip" data-section="${key}" aria-pressed="${key === active}">${name}</button>`).join('')
  let serial = 0
  async function refresh() {
    const turn = ++serial
    const section = active
    view.setAttribute('aria-busy', 'true')
    try {
      const response = await api('/admin/' + section)
      if (turn !== serial) return
      if (section === 'menu' || section === 'tables') paintEditable(view, response, section, refresh)
      if (section === 'slots') paintSlots(view, response)
      if (section === 'bookings') paintBookings(view, response, refresh)
      if (section === 'orders') paintOrders(view, response, refresh)
      if (section === 'messages') paintMessages(view, response)
    } catch (error) {
      if (turn === serial) view.innerHTML = `<p class="form-message" role="alert">${esc(error.message)}</p>`
    } finally {
      if (turn === serial) view.removeAttribute('aria-busy')
    }
  }
  tabs.addEventListener('click', event => {
    const button = event.target.closest('[data-section]')
    if (!button || button.dataset.section === active) return
    active = button.dataset.section
    tabs.querySelectorAll('button').forEach(el => el.setAttribute('aria-pressed', String(el === button)))
    view.innerHTML = '<p class="muted">Loading…</p>'
    refresh()
  })
  $('#admin-logout').addEventListener('click', event => busy(event.currentTarget, async () => {
    await post('/admin/logout')
    location.assign('/admin/login')
  }))
  await refresh()
}
