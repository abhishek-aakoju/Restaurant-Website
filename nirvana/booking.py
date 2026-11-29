"""Seat reservations use a unique MongoDB index to arbitrate simultaneous bookings."""

import re
from datetime import date, datetime, timedelta

from flask import Blueprint, request
from pymongo.errors import DuplicateKeyError

from .common import (
    ApiError, BOOKING_DAYS, IST, MAX_GUESTS, SEED, body, cleaned_text, db, int_field,
    now_iso, phone_value, public_reference,
)

bp = Blueprint("booking", __name__, url_prefix="/api")


def booking_date(value):
    now = datetime.now(IST)
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        raise ApiError("Choose a valid reservation date.")
    try:
        selected = date.fromisoformat(value)
    except ValueError:
        raise ApiError("Choose a valid reservation date.") from None
    if not now.date() <= selected <= now.date() + timedelta(days=BOOKING_DAYS):
        raise ApiError("Choose a date from today through 30 days ahead.")
    return selected


def enabled_slots():
    setting = db().settings.find_one({"_id": "slots"})
    return setting["enabled"] if setting else []


def valid_times(selected):
    now = datetime.now(IST)
    enabled = set(enabled_slots())
    return [time for time in SEED["hours_slots"] if time in enabled
            and (selected > now.date() or time > now.strftime("%H:%M"))]


def suitable_tables(guests):
    return list(db().tables.find({"active": True, "capacity": {"$gte": guests}}).sort([
        ("capacity", 1), ("name", 1), ("_id", 1),
    ]))


@bp.get("/booking/dates")
def booking_dates():
    today = datetime.now(IST).date()
    return {"min": today.isoformat(), "max": (today + timedelta(days=BOOKING_DAYS)).isoformat()}


@bp.get("/booking/slots")
def available_slots():
    selected = booking_date(request.args.get("date"))
    raw_guests = request.args.get("guests", "")
    guests = int_field(int(raw_guests) if re.fullmatch(r"[0-9]{1,2}", raw_guests) else None,
                       "Guest count", 1, MAX_GUESTS)
    tables = suitable_tables(guests)
    ids = {table["_id"] for table in tables}
    reserved = {}
    for row in db().reservations.find({"date": selected.isoformat(), "status": "confirmed", "table_id": {"$in": sorted(ids)}}):
        reserved.setdefault(row["time"], set()).add(row["table_id"])
    return {"slots": [time for time in valid_times(selected) if ids - reserved.get(time, set())]}


@bp.post("/bookings")
def reserve():
    data = body()
    selected = booking_date(data.get("date"))
    guests = int_field(data.get("guests"), "Guest count", 1, MAX_GUESTS)
    name = cleaned_text(data.get("name"), "Name", 2, 80)
    phone = phone_value(data.get("phone"))
    time = data.get("time")
    if time not in valid_times(selected):
        raise ApiError("That seating is unavailable. Choose another time.", 409)
    for table in suitable_tables(guests):
        ref = public_reference("NB")
        try:
            db().reservations.insert_one({
                "_id": ref, "date": selected.isoformat(), "time": time, "guests": guests,
                "table_id": table["_id"], "table_name": table["name"], "name": name,
                "phone": phone, "status": "confirmed", "created_at": now_iso(),
            })
        except DuplicateKeyError:
            continue
        return {"id": ref, "date": selected.isoformat(), "time": time,
                "guests": guests, "table_name": table["name"]}, 201
    raise ApiError("That seating just filled. Choose another time or date.", 409)
