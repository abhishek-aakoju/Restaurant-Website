"""Staff-only menu, seating, reservation, and fulfillment endpoints."""

from flask import Blueprint
from pymongo import ReturnDocument

from .booking import enabled_slots
from .cart import public_item
from .common import (
    ApiError, CATEGORIES, SEED, admin_required, body, bool_field, cleaned_text, db,
    document, identifier, image_value, int_field, now_iso,
)
from .orders import public_order

bp = Blueprint("admin", __name__, url_prefix="/api/admin")


def menu_fields(data):
    category = data.get("category")
    if category not in CATEGORIES:
        raise ApiError("Choose a menu category.")
    fields = {
        "name": cleaned_text(data.get("name"), "Dish name", 2, 80),
        "description": cleaned_text(data.get("description"), "Description", 5, 280),
        "category": category, "price_paise": int_field(data.get("price_paise"), "Price in paise", 100, 1_000_000),
        "image": image_value(data.get("image")), "available": bool_field(data.get("available"), "Availability"),
    }
    if "rating_tenths" in data:
        rating = data["rating_tenths"]
        fields["rating_tenths"] = None if rating is None else int_field(rating, "Rating in tenths", 10, 50)
    return fields


@bp.get("/menu")
@admin_required
def menu():
    items = db().menu.find({"deleted": {"$ne": True}}).sort("name", 1)
    return {"items": [public_item(item) for item in items], "categories": CATEGORIES}


@bp.post("/menu")
@admin_required
def add_item():
    item = {"_id": identifier(), **menu_fields(body()), "featured": 0}
    db().menu.insert_one(item)
    return public_item(item), 201


@bp.patch("/menu/<item_id>")
@admin_required
def change_item(item_id):
    data = body()
    fields = {"available": bool_field(data["available"], "Availability")} if set(data) == {"available"} else menu_fields(data)
    item = db().menu.find_one_and_update({"_id": item_id, "deleted": {"$ne": True}},
                                         {"$set": fields}, return_document=ReturnDocument.AFTER)
    if not item:
        raise ApiError("Dish unavailable.", 404)
    return public_item(item)


@bp.delete("/menu/<item_id>")
@admin_required
def remove_item(item_id):
    result = db().menu.update_one({"_id": item_id, "deleted": {"$ne": True}},
                                  {"$set": {"deleted": True, "available": False}})
    if not result.matched_count:
        raise ApiError("Dish unavailable.", 404)
    return {"ok": True}


def table_fields(data):
    return {
        "name": cleaned_text(data.get("name"), "Table name", 2, 40),
        "capacity": int_field(data.get("capacity"), "Seats", 1, 12),
        "active": bool_field(data.get("active"), "Active"),
    }


@bp.get("/tables")
@admin_required
def tables():
    items = db().tables.find({"deleted": {"$ne": True}}).sort([("capacity", 1), ("name", 1)])
    return {"items": [document(item) for item in items]}


@bp.post("/tables")
@admin_required
def add_table():
    table = {"_id": identifier(), **table_fields(body())}
    db().tables.insert_one(table)
    return document(table), 201


@bp.patch("/tables/<table_id>")
@admin_required
def change_table(table_id):
    table = db().tables.find_one_and_update({"_id": table_id, "deleted": {"$ne": True}},
                                           {"$set": table_fields(body())}, return_document=ReturnDocument.AFTER)
    if not table:
        raise ApiError("Table unavailable.", 404)
    return document(table)


@bp.delete("/tables/<table_id>")
@admin_required
def remove_table(table_id):
    result = db().tables.update_one({"_id": table_id, "deleted": {"$ne": True}},
                                    {"$set": {"deleted": True, "active": False}})
    if not result.matched_count:
        raise ApiError("Table unavailable.", 404)
    return {"ok": True}


@bp.get("/slots")
@admin_required
def slots():
    return {"options": SEED["hours_slots"], "enabled": enabled_slots()}


@bp.patch("/slots")
@admin_required
def update_slots():
    proposed = body().get("enabled")
    if not isinstance(proposed, list) or any(slot not in SEED["hours_slots"] for slot in proposed):
        raise ApiError("Select the seatings to offer within restaurant hours.")
    enabled = [slot for slot in SEED["hours_slots"] if slot in proposed]
    db().settings.update_one({"_id": "slots"}, {"$set": {"enabled": enabled}}, upsert=True)
    return {"options": SEED["hours_slots"], "enabled": enabled}


@bp.get("/bookings")
@admin_required
def reservations():
    items = db().reservations.find().sort([("date", -1), ("time", 1)])
    return {"items": [document(item) for item in items]}


@bp.post("/bookings/<ref>/cancel")
@admin_required
def cancel_booking(ref):
    item = db().reservations.find_one_and_update({"_id": ref, "status": "confirmed"}, {
        "$set": {"status": "canceled", "canceled_at": now_iso()},
    }, return_document=ReturnDocument.AFTER)
    if not item:
        item = db().reservations.find_one({"_id": ref})
    if not item:
        raise ApiError("Reservation unavailable.", 404)
    return document(item)


def next_status(order):
    cash_due = order.get("payment_mode") == "cod" and order["payment_status"] == "cash_due"
    if order["payment_status"] != "paid" and not cash_due:
        return None
    return {
        "received": "preparing",
        "preparing": "ready_for_pickup" if order["mode"] == "pickup" else "out_for_delivery",
        "ready_for_pickup": "completed", "out_for_delivery": "completed",
    }.get(order["fulfillment_status"])


def staff_order(order):
    return {**public_order(order), "next_status": next_status(order)}


@bp.get("/orders")
@admin_required
def orders():
    items = db().orders.find().sort("created_at", -1)
    return {"items": [staff_order(order) for order in items]}


@bp.patch("/orders/<ref>")
@admin_required
def update_order(ref):
    order = db().orders.find_one({"_id": ref})
    if not order:
        raise ApiError("Order unavailable.", 404)
    target = next_status(order)
    if not target or body().get("status") != target:
        raise ApiError("That fulfillment transition is unavailable.", 409)
    changes = {"fulfillment_status": target, "updated_at": now_iso()}
    if order.get("payment_mode") == "cod" and target == "completed":
        if body().get("cash_collected") is not True:
            raise ApiError("Confirm cash collection before completing delivery.", 409)
        changes.update(payment_status="paid", paid_at=changes["updated_at"])
    result = db().orders.find_one_and_update({
        "_id": ref, "payment_status": order["payment_status"], "fulfillment_status": order["fulfillment_status"],
    }, {"$set": changes},
        return_document=ReturnDocument.AFTER)
    if not result:
        raise ApiError("The order changed. Reload the order before trying again.", 409)
    return staff_order(result)


@bp.get("/messages")
@admin_required
def messages():
    rows = db().contact_messages.find().sort("created_at", -1)
    return {"items": [document(row) for row in rows]}
