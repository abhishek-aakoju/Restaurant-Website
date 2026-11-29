import { $, api, busy, empty, esc, money, post, state, toast, updateCart } from './core.js'

let cartQueue = Promise.resolve()
export function changeCart(change) {
  const work = cartQueue.then(async () => {
    const cart = await post('/cart', change)
    updateCart(cart)
    return cart
  })
  cartQueue = work.catch(() => {})
  return work
}

function dishRating(item) {
  if (item.rating_tenths == null) return ''
  const rating = (item.rating_tenths / 10).toFixed(1)
  return `<span class="dish-rating" aria-label="Rating ${rating} out of 5"><span aria-hidden="true">★</span> ${rating}</span>`
}

function dishCard(item) {
  const href = "/menu/" + encodeURIComponent(item.id)
  return `<article class="dish">
    <div class="dish-media">
      <a href="${href}" tabindex="-1" aria-hidden="true"><img src="${esc(item.image)}" alt="" width="530" height="290" loading="lazy" referrerpolicy="no-referrer"></a>
    </div>
    <div class="dish-body">
      <div class="dish-meta"><span class="dish-tag">${esc(item.category)}</span>${dishRating(item)}</div>
      <h3><a href="${href}">${esc(item.name)}</a></h3>
      <p>${esc(item.description)}</p>
      <div class="dish-footer"><div><span class="price">${money(item.price_paise)}</span>${item.gst_paise != null ? `<small class="stock">+ ${money(item.gst_paise)} GST</small>` : ''}<small class="stock">${item.available ? 'Available' : 'Sold out'}</small></div>
        <button class="btn secondary" type="button" data-add="${esc(item.id)}" aria-label="${item.available ? 'Add ' + esc(item.name) + ' to cart' : esc(item.name) + ' unavailable'}" ${item.available ? '' : 'disabled'}>
          ${item.available ? '+ Add' : 'Unavailable'}
        </button>
      </div>
    </div>
  </article>`
}

export async function showMenu(featured) {
  const grid = $('#menu-grid')
  const { items, categories } = await api('/menu')
  let active = 'All dishes'
  const search = $('#menu-search')
  const buttons = $('#categories')
  const choices = ['All dishes', ...categories]
  function draw() {
    const query = search?.value.trim().toLowerCase() ?? ''
    const visible = featured
      ? items.filter(item => item.featured && item.available).sort((a, b) => a.featured - b.featured).slice(0, 3)
      : items.filter(item => (active === 'All dishes' || item.category === active) &&
          `${item.name} ${item.description} ${item.category}`.toLowerCase().includes(query))
    grid.innerHTML = visible.length ? visible.map(dishCard).join('') :
      empty('No dishes to show', featured ? 'See the full menu for current dishes.' : 'Try a different category or search term.', featured ? '/menu' : '', 'Browse menu')
  }
  if (buttons) {
    buttons.innerHTML = choices.map((choice, index) =>
      `<button class="chip" type="button" data-category="${esc(choice)}" aria-pressed="${index === 0}">${esc(choice)}</button>`
    ).join('')
    buttons.addEventListener('click', event => {
      const button = event.target.closest('[data-category]')
      if (!button) return
      active = button.dataset.category
      buttons.querySelectorAll('button').forEach(chip => chip.setAttribute('aria-pressed', String(chip === button)))
      draw()
    })
    search.addEventListener('input', draw)
  }
  wireAddButton(grid, id => items.find(item => item.id === id))
  grid.addEventListener('error', event => {
    if (event.target instanceof HTMLImageElement) event.target.hidden = true
  }, true)
  draw()
  grid.removeAttribute('aria-busy')
}

function wireAddButton(section, getItem) {
  section.addEventListener('click', event => {
    const button = event.target.closest('[data-add]')
    if (!button) return
    const item = getItem(button.dataset.add)
    if (!item) return
    busy(button, async () => {
      await changeCart({ id: item.id, delta: 1 })
      const count = $('#cart-count')
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
        count.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.25)' }, { transform: 'scale(1)' }], 300)
      }
      toast(`${item.name} added to your cart.`)
    })
  })
}

export async function showDish() {
  const detail = $('#dish-detail')
  const id = location.pathname.split('/').filter(Boolean).at(-1)
  const item = await api('/menu/' + encodeURIComponent(id))
  detail.innerHTML = `<img class="dish-detail-photo" src="${esc(item.image)}" alt="${esc(item.name)}" width="660" height="500" referrerpolicy="no-referrer">
    <article class="panel">
      <div class="dish-kicker"><p class="eyebrow"><span></span> ${esc(item.category)}</p>${dishRating(item)}</div>
      <h1>${esc(item.name)}</h1>
      <p class="muted">${esc(item.description)}</p>
      <p class="price">${money(item.price_paise)}</p>
      <div class="actions"><button type="button" class="btn primary" data-add="${esc(item.id)}" ${item.available ? '' : 'disabled'}>${item.available ? 'Add to cart' : 'Unavailable'}</button></div>
    </article>`
  wireAddButton(detail, () => item)
}

export function totals(bill, deliveryFee = 0) {
  const subtotal = bill.subtotal_paise
  const tax = (bill.cgst_paise ?? 0) + (bill.sgst_paise ?? 0)
  const rate = (bill.gst_component_bps ?? 0) / 100
  return `<div class="summary-line"><span>Subtotal</span><span>${money(subtotal)}</span></div>
    ${bill.gst_component_bps == null ? '' : `<div class="summary-line"><span>CGST (${rate}%)</span><span>${money(bill.cgst_paise)}</span></div>
    <div class="summary-line"><span>SGST (${rate}%)</span><span>${money(bill.sgst_paise)}</span></div>`}
    ${deliveryFee ? `<div class="summary-line"><span>Delivery</span><span>${money(deliveryFee)}</span></div>` : ''}
    <div class="summary-line summary-total"><span>Total</span><span class="price">${money(bill.total_paise ?? (subtotal + tax + deliveryFee))}</span></div>`
}

function cartRow(item) {
  const name = esc(item.name)
  const hint = !item.available ? 'Unavailable. Remove this dish to check out.'
    : item.changed ? `Price changed from ${money(item.previous_price_paise)} to ${money(item.price_paise)} each.`
      : `${money(item.price_paise)} each`
  return `<article class="cart-row">${item.image ? `<img class="cart-thumb" src="${esc(item.image)}" alt="" loading="lazy" width="68" height="68">` : '<span class="cart-thumb" aria-hidden="true"></span>'}<div><h3>${name}</h3><p class="field-help">${hint}</p>
    <div class="qty-controls" data-id="${esc(item.id)}">
      <button type="button" class="icon-btn" data-delta="-1" aria-label="Decrease quantity of ${name}">−</button>
      <span aria-label="Quantity">${item.quantity}</span>
      <button type="button" class="icon-btn" data-delta="1" aria-label="Increase quantity of ${name}" ${!item.available || item.quantity >= 20 ? 'disabled' : ''}>＋</button>
      <button type="button" class="text-button" data-remove aria-label="Remove ${name}">Remove</button>
    </div></div><span class="price cart-price">${item.available ? money(item.line_total_paise) : '—'}</span></article>`
}

export function showCart() {
  const view = $('#cart-view')
  function draw() {
    const cart = state.cart
    if (!cart.items.length) {
      view.innerHTML = empty('Your cart is empty', 'Add a few dishes from the menu to get started.', '/menu', 'Browse menu')
      return
    }
    const pricesChanged = cart.items.some(item => item.available && item.changed)
    const review = cart.has_changes ? `<div class="notice neutral">
      The menu changed since you added these dishes. Review the changes below before checking out.
      ${pricesChanged ? '<button type="button" class="text-button" id="accept-prices">Accept updated prices</button>' : ''}
    </div>` : ''
    view.innerHTML = `<div class="two-column"><div class="panel">
       <h2>Selected dishes</h2>${review}${cart.items.map(cartRow).join('')}
       </div><aside class="panel summary-panel"><h2>Order summary</h2>${totals(cart)}
       <p class="field-help">Choose pickup or delivery at checkout.</p>
       ${cart.has_changes ? '<button class="btn primary" type="button" disabled>Checkout</button>'
         : '<a class="btn primary" href="/checkout">Checkout</a>'}</aside></div>`
  }
  view.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button) return
    const id = button.closest('[data-id]')?.dataset.id
    if (id) {
      busy(button, async () => {
        await changeCart(button.hasAttribute('data-remove') ? { id, quantity: 0 } : { id, delta: Number(button.dataset.delta) })
        draw()
        const next = [...view.querySelectorAll('[data-id]')].find(control => control.dataset.id === id)
        const target = next && [...next.querySelectorAll('button')].find(el => el.dataset.delta === button.dataset.delta && !el.disabled)
        const fallback = $('.qty-controls button:not(:disabled)', view) || $('a', view)
        const focus = target ?? fallback
        focus?.focus()
      })
    } else if (button.id === 'accept-prices') {
      busy(button, async () => {
        try {
          updateCart(await post('/cart/review', { checkout_key: state.cart.checkout_key }))
        } catch (error) {
          if (!error.details?.review_cart) throw error
          updateCart(await api('/cart'))
          draw()
          toast(error.message)
          return
        }
        draw()
        toast('Updated prices accepted.')
        $('.summary-panel a', view)?.focus()
      })
    }
  })
  draw()
}
