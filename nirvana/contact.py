"""Store messages from the contact form for the restaurant staff."""

from flask import Blueprint

from .common import body, cleaned_text, db, email_value, now_iso, public_reference

bp = Blueprint("contact", __name__, url_prefix="/api")


@bp.post("/contact")
def submit():
    data = body()
    ref = public_reference("NM")
    db().contact_messages.insert_one({
        "_id": ref,
        "name": cleaned_text(data.get("name"), "Name", 2, 80),
        "email": email_value(data.get("email")),
        "subject": cleaned_text(data.get("subject"), "Subject", 3, 120),
        "message": cleaned_text(data.get("message"), "Message", 10, 2000),
        "created_at": now_iso(),
    })
    return {"id": ref}, 201
