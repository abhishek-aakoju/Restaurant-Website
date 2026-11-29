import { $, api, busy, esc, openProtectedPage, post, state, updateCart } from './core.js'
import { showCart, showDish, showMenu } from './catalog.js'
import { showAuth, showBooking, showCheckout, showContact, showOrder, showOrders } from './customer.js'
import { showAdmin } from './admin.js'

const toggle = $('#nav-toggle')
const nav = $('#navigation')
toggle.addEventListener('click', () => {
  toggle.setAttribute('aria-expanded', String(nav.classList.toggle('open')))
})
nav.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    nav.classList.remove('open')
    toggle.setAttribute('aria-expanded', 'false')
    toggle.focus()
  }
})

async function start() {
  let page = document.body.dataset.page
  state.session = await api('/session')
  if (page === 'access_gate') {
    const staff = location.pathname === '/admin'
    const staffOrder = location.pathname.startsWith('/orders/') && state.session.admin
    if (staff ? !state.session.admin : !state.session.customer && !staffOrder) {
      location.replace(staff ? '/admin/login' : '/login?next=' + encodeURIComponent(location.pathname))
      return
    }
    if (!await openProtectedPage()) return
    page = document.body.dataset.page
  }
  if (state.session.is_sites) {
    if (page === 'admin' && !state.session.admin) {
      location.replace('/admin/login')
      return
    }
    const customerPage = ['checkout', 'orders', 'order'].includes(page)
    const staffReviewingOrder = page === 'order' && state.session.admin
    if (customerPage && !staffReviewingOrder && !state.session.customer) {
      location.replace('/login?next=' + encodeURIComponent(location.pathname))
      return
    }
  }
  if (state.session.admin) {
    $('#account-nav').innerHTML = '<a href="/admin">Dashboard</a><button type="button" id="staff-nav-logout" class="text-button">Log out</button>'
    $('#staff-nav-logout').addEventListener('click', event => busy(event.currentTarget, async () => {
      await post('/admin/logout')
      location.assign('/')
    }))
  } else if (state.session.customer) {
    $('#account-nav').innerHTML = '<a href="/orders">My orders</a><button type="button" id="logout" class="text-button">Log out</button>'
    $('#logout').addEventListener('click', event => busy(event.currentTarget, async () => {
      await post('/logout')
      location.assign('/')
    }))
  }

  // Read the cart after the server has established a CSRF-protected session.
  const cart = api('/cart').then(updateCart)
  const pages = {
    home: () => showMenu(true), menu: () => showMenu(false), cart: async () => { await cart; showCart() },
    login: () => showAuth(page), register: () => showAuth(page), admin_login: () => showAuth(page),
    dish: showDish, contacts: showContact, booking: showBooking, checkout: async () => { await cart; showCheckout() },
    orders: showOrders, order: showOrder, admin: showAdmin,
  }
  await Promise.all([cart, pages[page]?.()])
}

start().catch(error => {
  const target = $('#order-detail') || $('#orders-list') || $('#cart-view') || $('#checkout-summary') || $('#menu-grid') || $('#dish-detail') || $('#admin-view')
  const message = `<p class="form-message" role="alert">${esc(error.message)}</p>`
  if (target) {
    target.removeAttribute('aria-busy')
    target.innerHTML = message
  } else {
    $('#main').insertAdjacentHTML('afterbegin', `<div class="wrap notice">${message}</div>`)
  }
})
