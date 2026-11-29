"""Order creation snapshots the cart; account ownership protects order history."""

import re

from flask import Blueprint, current_app, g
from pymongo.errors import DuplicateKeyError

from .cart import cart_view, replace_cart
from .common import ApiError, body, cleaned_text, customer_required, db, now_iso, phone_value, public_reference

bp = Blueprint("orders", __name__, url_prefix="/api")
UPI_METHODS = ("upi", "upi_qr")
PAYMENT_METHODS = ("online", *UPI_METHODS, "cod")
REFERENCE = re.compile(r"NV-[A-F0-9]{20}")
FIELDS = (
    "_id", "customer_name", "items", "subtotal_paise", "delivery_fee_paise", "total_paise",
    "cgst_paise", "sgst_paise", "gst_component_bps", "currency", "mode", "address", "phone", "payment_status", "fulfillment_status",
    "payment_mode", "payment_method", "created_at", "updated_at", "paid_at", "authorized_payment_id",
)


def valid_ref(ref):
    return bool(REFERENCE.fullmatch(ref))


def public_order(order):
    payload = {key: order[key] for key in FIELDS if key in order and key not in {"_id", "authorized_payment_id"}}
    payload["id"] = order["_id"]
    payload["awaiting_capture"] = bool(order.get("authorized_payment_id") and order["payment_status"] != "paid")
    payload["status_url"] = f"/orders/{order['_id']}"
    return payload


def lookup(ref, allow_admin=True):
    if not valid_ref(ref):
        raise ApiError("Order unavailable.", 404)
    query = {"_id": ref}
    if not (allow_admin and g.admin):
        if not g.customer:
            raise ApiError("Log in to continue.", 401)
        query["customer_id"] = g.customer["_id"]
    order = db().orders.find_one(query)
    if not order:
        raise ApiError("Order unavailable.", 404)
    return order


def accessible_order(ref):
    # A signed-in customer is restricted to their own orders on customer routes.
    return lookup(ref, allow_admin=not g.customer)


@bp.get("/orders")
@customer_required
def list_orders():
    results = db().orders.find({"customer_id": g.customer["_id"]}).sort("created_at", -1)
    return {"orders": [public_order(order) for order in results]}


@bp.get("/orders/<ref>")
def get_order(ref):
    return public_order(accessible_order(ref))


@bp.post("/orders")
@customer_required
def create_order():
    data = body()
    key = data.get("checkout_key")
    if not isinstance(key, str) or not re.fullmatch(r"[a-f0-9]{64}", key):
        raise ApiError("Reload checkout and review your order.")
    customer_id = g.customer["_id"]
    duplicate = {"customer_id": customer_id, "checkout_key": key}
    existing = db().orders.find_one(duplicate)
    cart = cart_view()
    if existing:
        if cart["checkout_key"] == key:
            replace_cart({})
        return public_order(existing)
    if not cart["items"]:
        raise ApiError("Your cart is empty.", 409)
    if key != cart["checkout_key"] or cart["has_changes"]:
        raise ApiError("Your cart or menu prices changed. Review the cart and try again.", 409, review_cart=True)
    payment_mode = current_app.config["PAYMENT_MODE"]
    mode = data.get("mode")
    if mode not in ("pickup", "delivery"):
        raise ApiError("Choose pickup or delivery.")
    payment_method = data.get("payment_method", "online")
    if payment_method not in PAYMENT_METHODS:
        raise ApiError("Select an available payment method.")
    cash = payment_method == "cod"
    if cash:
        if mode != "delivery":
            raise ApiError("Choose delivery to pay in cash.")
        payment_mode = "cod"
    elif payment_mode == "disabled":
        raise ApiError("Online payments are paused. Choose delivery to pay in cash.", 503)
    address = cleaned_text(data.get("address"), "Delivery address", 8, 300) if mode == "delivery" else ""
    delivery_fee = cart["delivery_fee_paise"] if mode == "delivery" else 0
    now = now_iso()
    order = {
        "_id": public_reference("NV"), "customer_id": customer_id, "customer_name": g.customer["name"],
        "checkout_key": key,
        "items": [{field: item[field] for field in ("id", "name", "price_paise", "quantity", "line_total_paise", "cgst_paise", "sgst_paise")}
                  for item in cart["items"]],
        "subtotal_paise": cart["subtotal_paise"], "delivery_fee_paise": delivery_fee,
        **{key: cart[key] for key in ("cgst_paise", "sgst_paise", "gst_component_bps")},
        "total_paise": cart["subtotal_paise"] + cart["cgst_paise"] + cart["sgst_paise"] + delivery_fee, "currency": "INR", "mode": mode,
        "phone": phone_value(data.get("phone")), "address": address, "payment_mode": payment_mode,
        "payment_method": payment_method, "payment_status": "cash_due" if cash else "pending",
        "fulfillment_status": "received" if cash else "awaiting_payment",
        "created_at": now, "updated_at": now,
    }
    status = 201
    try:
        db().orders.insert_one(order)
    except DuplicateKeyError:
        order = db().orders.find_one(duplicate)
        if not order:
            raise ApiError("Could not save your order. Try again.", 409) from None
        status = 200
    replace_cart({})
    return public_order(order), status
