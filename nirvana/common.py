"""Shared input validation, MongoDB constraints, and access helpers."""

import hmac
import json
import re
import secrets
from datetime import datetime, timedelta, timezone
from functools import wraps
from pathlib import Path
from urllib.parse import urlsplit

from flask import current_app, g, redirect, request, session
from pymongo import ASCENDING, DESCENDING

SEED = json.loads(Path(__file__).with_name("seed.json").read_text(encoding="utf-8"))
CATEGORIES = ("Starters", "Soups", "Biryani", "Desserts", "Drinks")
IST = timezone(timedelta(hours=5, minutes=30))
MAX_GUESTS = 12
BOOKING_DAYS = 30
SAFE_RETURN_PATHS = {"/", "/checkout", "/orders", "/cart"}
DOCUMENT_ID = re.compile(r"[a-z0-9-]{1,40}")


class ApiError(Exception):
    def __init__(self, message, status=400, **details):
        super().__init__(message)
        self.message = message
        self.status = status
        self.details = details


def db():
    return current_app.extensions["nirvana_db"]


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def identifier():
    return secrets.token_hex(12)


def public_reference(prefix):
    return f"{prefix}-{secrets.token_hex(10).upper()}"


def document(doc):
    return {"id": doc["_id"], **{k: v for k, v in doc.items() if k != "_id"}}


def body():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise ApiError("Send a JSON object.")
    return data


def cleaned_text(value, label, minimum, maximum):
    if not isinstance(value, str) or not minimum <= len(value.strip()) <= maximum:
        raise ApiError(f"{label} must be {minimum}–{maximum} characters.")
    return value.strip()


def int_field(value, label, minimum, maximum):
    if type(value) is not int or not minimum <= value <= maximum:
        raise ApiError(f"{label} must be a whole number from {minimum} to {maximum}.")
    return value


def bool_field(value, label):
    if type(value) is not bool:
        raise ApiError(f"{label} must be true or false.")
    return value


def email_value(value):
    result = cleaned_text(value, "Email address", 3, 254).lower()
    if not re.fullmatch(r"[^@\s]+@[^@\s.]+(?:\.[^@\s.]+)+", result):
        raise ApiError("Enter a valid email address.")
    return result


def password_value(value):
    if not isinstance(value, str) or not 8 <= len(value) <= 128:
        raise ApiError("Password must be 8–128 characters.")
    return value


def phone_value(value):
    value = cleaned_text(value, "Phone number", 10, 24)
    if not re.fullmatch(r"\+?[0-9 ()-]+", value):
        raise ApiError("Enter a valid phone number.")
    result = re.sub(r"[ ()-]", "", value)
    if not re.fullmatch(r"\+?[0-9]{10,15}", result):
        raise ApiError("Enter a phone number with 10–15 digits.")
    return result


def image_value(value):
    value = cleaned_text(value, "Image URL", 3, 500)
    if re.fullmatch(r"/static/images/[a-z0-9-]+\.(?:webp|png|jpg|jpeg)", value):
        return value
    try:
        url = urlsplit(value)
        if url.scheme == "https" and url.hostname and not url.username and not url.password and not re.search(r"\s", value):
            return value
    except ValueError:
        pass
    raise ApiError("Use an HTTPS image URL or a local /static/images/ path.")


def csrf_token():
    if "csrf" not in session:
        session["csrf"] = secrets.token_urlsafe(32)
    return session["csrf"]


def same_token(left, right):
    return isinstance(left, str) and isinstance(right, str) and hmac.compare_digest(
        left.encode("utf-8"), right.encode("utf-8")
    )


def rotate_csrf():
    session.pop("csrf", None)
    return csrf_token()


def customer_required(view):
    @wraps(view)
    def guarded(*args, **kwargs):
        if not g.customer:
            if request.path.startswith("/api/"):
                raise ApiError("Log in to continue.", 401)
            return redirect("/login?next=" + request.path if request.path in SAFE_RETURN_PATHS else "/login?next=/orders")
        return view(*args, **kwargs)
    return guarded


def admin_required(view):
    @wraps(view)
    def guarded(*args, **kwargs):
        if not g.admin:
            if request.path.startswith("/api/"):
                raise ApiError("Admin login required.", 403)
            return redirect("/admin/login")
        return view(*args, **kwargs)
    return guarded


def ensure_indexes(database):
    database.customers.create_index("email", unique=True)
    database.admins.create_index("email", unique=True)
    database.reservations.create_index(
        [("date", ASCENDING), ("time", ASCENDING), ("table_id", ASCENDING)],
        name="one_confirmed_reservation_per_table_slot",
        unique=True,
        partialFilterExpression={"status": "confirmed"},
    )
    database.reservations.create_index([("date", ASCENDING), ("time", ASCENDING)])
    database.orders.create_index([("customer_id", ASCENDING), ("checkout_key", ASCENDING)], unique=True)
    database.orders.create_index([("customer_id", ASCENDING), ("created_at", DESCENDING)])
    database.orders.create_index("gateway_id", unique=True, sparse=True)
    database.orders.create_index("gateway_payment_id", unique=True, sparse=True)
    database.contact_messages.create_index("created_at")
    database.webhook_events.create_index("seen_at", expireAfterSeconds=60 * 60 * 24 * 30)


def seed_database(database):
    if not database.settings.find_one({"_id": "original_menu_seeded"}):
        original_items = {item["id"]: item for item in SEED["menu"]}
        for preview in SEED["previous_preview_menu"]:
            item_id = preview["id"]
            before = {key: value for key, value in preview.items() if key != "id"}
            original = original_items.get(item_id)
            after = (
                {key: value for key, value in original.items() if key != "id"}
                if original else {"available": False, "deleted": True}
            )
            database.menu.update_one(
                {"_id": item_id, "deleted": {"$ne": True}, **before}, {"$set": after}
            )
        database.settings.update_one(
            {"_id": "original_menu_seeded"}, {"$setOnInsert": {"value": True}}, upsert=True
        )
    for name in ("menu", "tables"):
        collection = database[name]
        for item in SEED[name]:
            identifier = item["id"]
            collection.update_one(
                {"_id": identifier},
                {"$setOnInsert": {k: v for k, v in item.items() if k != "id"}},
                upsert=True,
            )
    database.settings.update_one({"_id": "slots"}, {"$setOnInsert": {"enabled": SEED["enabled_slots"]}}, upsert=True)
    if not database.settings.find_one({"_id": "menu_ratings_seeded"}):
        for item in SEED["menu"]:
            rating = item.get("rating_tenths")
            if rating is not None:
                database.menu.update_one(
                    {"_id": item["id"], "name": item["name"], "rating_tenths": {"$exists": False}},
                    {"$set": {"rating_tenths": rating}},
                )
        database.settings.update_one(
            {"_id": "menu_ratings_seeded"}, {"$setOnInsert": {"value": True}}, upsert=True
        )
