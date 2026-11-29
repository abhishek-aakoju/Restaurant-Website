"""Customer and staff accounts use separate collections and session keys."""

from flask import Blueprint, g, session
from pymongo.errors import DuplicateKeyError
from werkzeug.security import check_password_hash, generate_password_hash

from .common import (
    ApiError, body, cleaned_text, db, email_value, identifier, now_iso,
    password_value, rotate_csrf,
)

bp = Blueprint("auth", __name__, url_prefix="/api")
DUMMY_HASH = generate_password_hash("nirvana-dummy-credential")


def login_account(collection, key):
    data = body()
    email = email_value(data.get("email"))
    password = password_value(data.get("password"))
    account = collection.find_one({"email": email})
    if not check_password_hash(account["password_hash"] if account else DUMMY_HASH, password) or not account:
        raise ApiError("Email address or password is incorrect.", 401)
    session.pop("admin_id" if key == "customer_id" else "customer_id", None)
    session[key] = account["_id"]
    return {"ok": True, "csrf": rotate_csrf()}


@bp.post("/register")
def register():
    data = body()
    account = {
        "_id": identifier(),
        "name": cleaned_text(data.get("name"), "Name", 2, 80),
        "email": email_value(data.get("email")),
        "password_hash": generate_password_hash(password_value(data.get("password"))),
        "created_at": now_iso(),
    }
    try:
        db().customers.insert_one(account)
    except DuplicateKeyError:
        raise ApiError("An account with this email already exists.", 409) from None
    session.pop("admin_id", None)
    session["customer_id"] = account["_id"]
    return {"ok": True, "csrf": rotate_csrf()}, 201


@bp.post("/login")
def login():
    return login_account(db().customers, "customer_id")


@bp.post("/logout")
def logout():
    session.pop("customer_id", None)
    return {"ok": True, "csrf": rotate_csrf()}


@bp.post("/admin/login")
def admin_login():
    return login_account(db().admins, "admin_id")


@bp.post("/admin/logout")
def admin_logout():
    if not g.admin:
        raise ApiError("Admin login required.", 403)
    session.pop("admin_id", None)
    return {"ok": True, "csrf": rotate_csrf()}
