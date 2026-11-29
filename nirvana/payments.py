"""Razorpay Test Mode and a development-only payment simulator."""

import hashlib
import hmac
import json
import re
from datetime import datetime, timedelta, timezone

import requests
from flask import Blueprint, current_app, request
from pymongo import ReturnDocument

from .common import ApiError, body, customer_required, db, identifier, now_iso, same_token
from .orders import UPI_METHODS, lookup, public_order

bp = Blueprint("payments", __name__, url_prefix="/api")
GATEWAY_ORDER = re.compile(r"order_[A-Za-z0-9]{6,64}")
GATEWAY_PAYMENT = re.compile(r"pay_[A-Za-z0-9]{6,64}")
API = "https://api.razorpay.com/v1"


def signature(secret, payload):
    return hmac.new(secret.encode(), payload, hashlib.sha256).hexdigest()


def razorpay(method, path, **kwargs):
    # The path is constructed from a stored or validated provider ID, never a URL.
    try:
        response = requests.request(
            method, API + path,
            auth=(current_app.config["RAZORPAY_KEY_ID"], current_app.config["RAZORPAY_KEY_SECRET"]),
            timeout=(3, 9), allow_redirects=False, **kwargs,
        )
        response.raise_for_status()
        result = response.json()
        if not response.ok or not isinstance(result, dict):
            raise ValueError("Unexpected Razorpay response")
    except (requests.RequestException, ValueError):
        raise ApiError("Razorpay is temporarily unavailable. Your order is saved. Try again shortly.", 502) from None
    return result


def payment_order(ref, expected=None):
    order = lookup(ref, allow_admin=False)
    if order["payment_mode"] == "cod":
        raise ApiError("This order is payable in cash.", 409)
    if order["payment_mode"] != current_app.config["PAYMENT_MODE"] or (
        expected and order["payment_mode"] != expected
    ):
        raise ApiError("This order’s payment method is unavailable in the current environment.", 409)
    return order


def read_order(order):
    return db().orders.find_one({"_id": order["_id"]})


def recover_gateway_order(order):
    """The unique restaurant reference is also the provider's receipt."""
    result = razorpay("GET", "/orders", params={"receipt": order["_id"], "count": 100})
    return next((row for row in result.get("items", []) if row.get("receipt") == order["_id"]), None)


def ensure_gateway_order(order):
    if order.get("gateway_id"):
        return order
    now = datetime.now(timezone.utc)
    tag = identifier()
    current = db().orders.find_one_and_update({
        "_id": order["_id"], "gateway_id": {"$exists": False},
        "$or": [{"gateway_lock_until": {"$exists": False}}, {"gateway_lock_until": {"$lte": now}}],
    }, {"$set": {"gateway_lock": tag, "gateway_lock_until": now + timedelta(seconds=90)}},
        return_document=ReturnDocument.AFTER)
    if current is None:
        order = read_order(order)
        if order.get("gateway_id"):
            return order
        raise ApiError("Payment setup is in progress. Try again shortly.", 409)
    begin = current.get("gateway_attempted_at")
    gateway = None
    try:
        if begin:
            gateway = recover_gateway_order(current)
        if gateway is None:
            locked = db().orders.update_one({"_id": current["_id"], "gateway_lock": tag}, {"$set": {
                "gateway_attempted_at": begin or int(now.timestamp()),
            }})
            if not locked.matched_count:
                raise ApiError("Payment setup is in progress. Try again shortly.", 409)
            gateway = razorpay("POST", "/orders", json={
                "amount": current["total_paise"], "currency": "INR",
                "receipt": current["_id"], "partial_payment": False,
            })
        gateway_id = gateway.get("id")
        if not isinstance(gateway_id, str) or not GATEWAY_ORDER.fullmatch(gateway_id) or (
            gateway.get("amount") != current["total_paise"] or gateway.get("currency") != "INR"
            or gateway.get("receipt") != current["_id"]
        ):
            raise ApiError("Razorpay returned an order that does not match this checkout.", 502)
        saved = db().orders.find_one_and_update(
            {"_id": current["_id"], "gateway_lock": tag, "gateway_id": {"$exists": False}},
            {"$set": {"gateway_id": gateway_id, "updated_at": now_iso()},
             "$unset": {"gateway_lock": "", "gateway_lock_until": ""}},
            return_document=ReturnDocument.AFTER,
        )
        if saved is None:
            raise ApiError("Payment setup is still being reconciled. Try again shortly.", 409)
        return saved
    except ApiError:
        # Keep a short lease after an uncertain provider response. The next request looks
        # for the deterministic receipt before attempting to create another provider order.
        db().orders.update_one({"_id": current["_id"], "gateway_lock": tag}, {"$set": {
            "gateway_lock_until": datetime.now(timezone.utc) + timedelta(seconds=15),
        }})
        raise


def provider_payment_matches(order, payment):
    payment_id = payment.get("id")
    return (
        isinstance(payment_id, str) and GATEWAY_PAYMENT.fullmatch(payment_id)
        and payment.get("order_id") == order.get("gateway_id")
        and payment.get("amount") == order["total_paise"]
        and payment.get("currency") == order["currency"]
        and (order.get("payment_method") not in UPI_METHODS or payment.get("method") == "upi")
    )


def set_paid(order, payment_id=None):
    now = now_iso()
    fields = {
        "payment_status": "paid", "fulfillment_status": "received", "paid_at": now, "updated_at": now,
    }
    if payment_id:
        fields["gateway_payment_id"] = payment_id
    db().orders.update_one(
        {"_id": order["_id"], "payment_status": {"$ne": "paid"}},
        {"$set": fields, "$unset": {"authorized_payment_id": ""}},
    )
    return read_order(order)


def apply_provider_payment(order, payment):
    if not provider_payment_matches(order, payment):
        raise ApiError("The payment does not match this order.", 409)
    status = payment.get("status")
    if status == "captured" and payment.get("captured") is True:
        return set_paid(order, payment["id"])
    unpaid = {"_id": order["_id"], "payment_status": {"$ne": "paid"}}
    if status == "authorized":
        db().orders.update_one(unpaid, {"$set": {
            "payment_status": "pending", "authorized_payment_id": payment["id"], "updated_at": now_iso(),
        }})
    elif status in ("failed", "refunded"):
        unpaid["$or"] = [
            {"authorized_payment_id": {"$exists": False}}, {"authorized_payment_id": payment["id"]},
        ]
        db().orders.update_one(unpaid, {
            "$set": {"payment_status": "failed", "updated_at": now_iso()},
            "$unset": {"authorized_payment_id": ""},
        })
    return read_order(order)


def reconcile(order):
    if order["payment_status"] == "paid" or not order.get("gateway_id"):
        return order
    data = razorpay("GET", f"/orders/{order['gateway_id']}/payments")
    matches = [payment for payment in data.get("items", []) if provider_payment_matches(order, payment)]
    for payment_status in ("captured", "authorized", "failed", "refunded"):
        matching = next((payment for payment in matches if payment.get("status") == payment_status), None)
        if matching:
            return apply_provider_payment(order, matching)
    return read_order(order)


@bp.post("/orders/<ref>/payment/start")
@customer_required
def start(ref):
    order = payment_order(ref)
    if order["payment_status"] == "paid" or order["payment_mode"] == "demo":
        return {"order": public_order(order), "mode": order["payment_mode"]}
    order = reconcile(ensure_gateway_order(order))
    result = {"order": public_order(order), "mode": "razorpay"}
    if order["payment_status"] == "paid" or order.get("authorized_payment_id"):
        return result
    result["checkout"] = {
        "key": current_app.config["RAZORPAY_KEY_ID"], "amount": order["total_paise"],
        "currency": order["currency"], "order_id": order["gateway_id"], "name": "Nirvana Restaurant",
        "description": f"Order {ref}", "theme": {"color": "#9b7035"},
    }
    if order.get("payment_method") in UPI_METHODS:
        result["checkout"]["config"] = {"display": {
            "blocks": {"nirvana_upi": {"name": "Pay by UPI", "instruments": [{"method": "upi"}]}},
            "sequence": ["block.nirvana_upi"],
            "preferences": {"show_default_blocks": False},
        }}
    return result


@bp.post("/orders/<ref>/payment/check")
@customer_required
def check(ref):
    order = payment_order(ref)
    return public_order(reconcile(order) if order["payment_mode"] == "razorpay" else order)


@bp.post("/orders/<ref>/payment/verify")
@customer_required
def verify(ref):
    order = payment_order(ref, "razorpay")
    data = body()
    gateway_id = order.get("gateway_id")
    payment_id = data.get("razorpay_payment_id")
    if not gateway_id or data.get("razorpay_order_id") != gateway_id or not (
        isinstance(payment_id, str) and GATEWAY_PAYMENT.fullmatch(payment_id)
    ):
        raise ApiError("This payment does not belong to the order.", 409)
    expected_signature = signature(current_app.config["RAZORPAY_KEY_SECRET"], f"{gateway_id}|{payment_id}".encode())
    if not same_token(expected_signature, data.get("razorpay_signature")):
        raise ApiError("The payment signature could not be verified.", 400)
    payment = razorpay("GET", f"/payments/{payment_id}")
    if payment.get("id") != payment_id:
        raise ApiError("The payment does not match this order.", 409)
    return public_order(apply_provider_payment(order, payment))


@bp.post("/orders/<ref>/payment/notice")
@customer_required
def notice(ref):
    order = payment_order(ref, "razorpay")
    event = body().get("event")
    if event not in ("failed", "canceled"):
        raise ApiError("Invalid payment event.")
    order = reconcile(order)
    earlier_statuses = ["pending", "canceled"] if event == "failed" else ["pending"]
    db().orders.update_one({
        "_id": order["_id"], "payment_status": {"$in": earlier_statuses},
        "authorized_payment_id": {"$exists": False},
    }, {"$set": {"payment_status": event, "updated_at": now_iso()}})
    return public_order(read_order(order))


@bp.post("/orders/<ref>/payment/demo")
@customer_required
def demo(ref):
    order = payment_order(ref, "demo")
    outcome = body().get("outcome")
    if outcome not in ("success", "failed", "canceled", "pending"):
        raise ApiError("Select a simulated payment outcome.")
    if outcome == "success":
        return public_order(set_paid(order))
    db().orders.update_one({"_id": ref, "payment_status": {"$ne": "paid"}}, {"$set": {
        "payment_status": outcome, "updated_at": now_iso(),
    }})
    return public_order(read_order(order))


@bp.post("/payments/razorpay/webhook")
def webhook():
    secret = current_app.config["RAZORPAY_WEBHOOK_SECRET"]
    if current_app.config["PAYMENT_MODE"] != "razorpay" or not secret:
        raise ApiError("Webhook unavailable.", 404)
    raw = request.get_data()
    expected = signature(secret, raw)
    if not same_token(expected, request.headers.get("X-Razorpay-Signature")):
        raise ApiError("Invalid webhook signature.", 400)
    event_id = request.headers.get("X-Razorpay-Event-Id") or hashlib.sha256(raw).hexdigest()
    if len(event_id) > 128:
        raise ApiError("Invalid webhook identifier.")
    if db().webhook_events.find_one({"_id": event_id}):
        return {"ok": True}
    try:
        data = json.loads(raw)
    except (ValueError, UnicodeError):
        raise ApiError("Invalid webhook body.") from None
    if not isinstance(data, dict):
        raise ApiError("Invalid webhook body.")
    if data.get("event") in ("payment.authorized", "payment.captured", "payment.failed"):
        try:
            entity = data["payload"]["payment"]["entity"]
            gateway_id = entity["order_id"]
        except (KeyError, TypeError):
            raise ApiError("Invalid webhook payment.") from None
        order = db().orders.find_one({"gateway_id": gateway_id, "payment_mode": "razorpay"}) if (
            isinstance(gateway_id, str) and GATEWAY_ORDER.fullmatch(gateway_id)
        ) else None
        if order:
            # Fetch current provider state so a delayed event cannot regress a newer capture.
            payment_id = entity.get("id")
            if not isinstance(payment_id, str) or not GATEWAY_PAYMENT.fullmatch(payment_id):
                raise ApiError("Invalid webhook payment identifier.")
            payment = razorpay("GET", f"/payments/{payment_id}")
            if payment.get("id") != payment_id:
                raise ApiError("The payment does not match this event.", 409)
            apply_provider_payment(order, payment)
    db().webhook_events.update_one({"_id": event_id}, {"$setOnInsert": {
        "seen_at": datetime.now(timezone.utc),
    }}, upsert=True)
    return {"ok": True}
