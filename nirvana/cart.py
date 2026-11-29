"""Store cart selections in the Flask session, with prices read from MongoDB."""

import hashlib
import json
import secrets

from flask import Blueprint, session

from .common import ApiError, CATEGORIES, DOCUMENT_ID, body, db, document, int_field

bp = Blueprint("catalog", __name__, url_prefix="/api")
MAX_LINES = 16
MAX_QUANTITY = 20
DELIVERY_FEE = 4000
PUBLIC_FIELDS = ("id", "name", "description", "category", "image", "price_paise", "available", "featured", "rating_tenths")


GST_COMPONENT_BPS = 250


def line_tax(amount):
    return (amount * GST_COMPONENT_BPS + 5000) // 10000


def public_item(item):
    item = document(item)
    return {**{key: item.get(key) for key in PUBLIC_FIELDS}, "gst_paise": 2 * line_tax(item["price_paise"])}


def current_cart():
    return session.get("cart", {})


def replace_cart(cart):
    session["cart"] = cart
    session["cart_id"] = secrets.token_hex(16)


def cart_view():
    cart = current_cart()
    items = {doc["_id"]: doc for doc in db().menu.find({"_id": {"$in": list(cart)}})}
    lines = []
    for item_id, selection in cart.items():
        item = items.get(item_id)
        price = item["price_paise"] if item else selection["price_paise"]
        available = bool(item and item["available"] and not item.get("deleted"))
        amount = price * selection["quantity"] if available else 0
        component = line_tax(amount)
        lines.append({
            "id": item_id,
            "name": item["name"] if item else "Removed menu item",
            "image": item.get("image") if item else None,
            "quantity": selection["quantity"],
            "price_paise": price,
            "previous_price_paise": selection["price_paise"],
            "available": available,
            "line_total_paise": amount, "cgst_paise": component, "sgst_paise": component,
            "changed": not available or price != selection["price_paise"],
        })
    quote = [[line["id"], line["quantity"], line["price_paise"], line["available"]] for line in sorted(lines, key=lambda line: line["id"])]
    key = hashlib.sha256(json.dumps([session.get("cart_id"), quote, GST_COMPONENT_BPS], separators=(",", ":")).encode()).hexdigest()
    return {
        "items": lines,
        "count": sum(line["quantity"] for line in lines),
        "subtotal_paise": sum(line["line_total_paise"] for line in lines),
        "cgst_paise": sum(line["cgst_paise"] for line in lines),
        "sgst_paise": sum(line["sgst_paise"] for line in lines),
        "gst_component_bps": GST_COMPONENT_BPS,
        "has_changes": any(line["changed"] for line in lines),
        "checkout_key": key,
        "delivery_fee_paise": DELIVERY_FEE,
    }


@bp.get("/menu")
def menu():
    docs = db().menu.find({"deleted": {"$ne": True}}).sort([("featured", -1), ("name", 1)])
    return {"items": [public_item(doc) for doc in docs], "categories": CATEGORIES}


def get_menu_item(item_id):
    item = db().menu.find_one({"_id": item_id, "deleted": {"$ne": True}})
    if not item:
        raise ApiError("Dish unavailable.", 404)
    return public_item(item)


@bp.get("/menu/<item_id>")
def dish(item_id):
    return get_menu_item(item_id)


@bp.get("/cart")
def cart_details():
    return cart_view()


@bp.post("/cart")
def cart_update():
    data = body()
    item_id = data.get("id")
    if not isinstance(item_id, str) or not DOCUMENT_ID.fullmatch(item_id):
        raise ApiError("Select a menu item.")
    cart = dict(current_cart())
    previous = cart.get(item_id)
    current = previous["quantity"] if previous else 0
    if "delta" in data:
        quantity = int_field(current + int_field(data["delta"], "Quantity change", -1, 1), "Quantity", 0, MAX_QUANTITY)
    else:
        quantity = int_field(data.get("quantity"), "Quantity", 0, MAX_QUANTITY)
    if not quantity:
        cart.pop(item_id, None)
    else:
        item = db().menu.find_one({"_id": item_id})
        if quantity > current and (not item or not item["available"] or item.get("deleted")):
            raise ApiError("This dish is currently unavailable.", 409)
        if not previous and len(cart) >= MAX_LINES:
            raise ApiError(f"Your cart can contain up to {MAX_LINES} different dishes.")
        cart[item_id] = {
            "quantity": quantity,
            "price_paise": previous["price_paise"] if previous else item["price_paise"],
        }
    if quantity != current:
        replace_cart(cart)
    return cart_view()


@bp.post("/cart/review")
def cart_review():
    cart = dict(current_cart())
    displayed = body().get("checkout_key")
    latest = cart_view()
    if displayed != latest["checkout_key"]:
        raise ApiError("The menu changed again. Review the updated cart before accepting.", 409, review_cart=True)
    changed = False
    for item in latest["items"]:
        if item["available"] and item["changed"]:
            cart[item["id"]] = {"quantity": item["quantity"], "price_paise": item["price_paise"]}
            changed = True
    if changed:
        replace_cart(cart)
    return cart_view()
