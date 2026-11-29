"""Flask application factory and local setup commands."""

import os
from datetime import timedelta
from pathlib import Path

import click
from dotenv import load_dotenv
from flask import Flask, g, jsonify, redirect, render_template, request, session
from pymongo import MongoClient
from pymongo.errors import DuplicateKeyError, PyMongoError
from werkzeug.security import generate_password_hash

from .common import (
    ApiError, SEED, admin_required, csrf_token, customer_required, db, email_value,
    ensure_indexes, identifier, now_iso, password_value, same_token, seed_database,
)

PAGES = {
    "home": "Home", "menu": "Menu", "cart": "Cart", "booking": "Book a table",
    "checkout": "Checkout", "orders": "My orders", "order": "Order status",
    "login": "Log in", "register": "Sign up", "admin_login": "Admin login",
    "admin": "Dashboard", "not_found": "Page unavailable", "dish": "Dish details",
    "about": "About", "services": "Services", "contacts": "Contact",
}


def create_app(config=None, database=None):
    load_dotenv(Path(__file__).resolve().parents[1] / ".env")
    app = Flask(__name__)
    app.config.from_mapping(
        APP_ENV=os.environ.get("APP_ENV", "production"),
        SECRET_KEY=os.environ.get("SECRET_KEY"),
        MONGO_URI=os.environ.get("MONGO_URI", "mongodb://127.0.0.1:27017"),
        MONGO_DB=os.environ.get("MONGO_DB", "nirvana_restaurant"),
        PAYMENT_MODE=os.environ.get("PAYMENT_MODE", "disabled"),
        RAZORPAY_KEY_ID=os.environ.get("RAZORPAY_KEY_ID", ""),
        RAZORPAY_KEY_SECRET=os.environ.get("RAZORPAY_KEY_SECRET", ""),
        RAZORPAY_WEBHOOK_SECRET=os.environ.get("RAZORPAY_WEBHOOK_SECRET", ""),
        MAX_CONTENT_LENGTH=64 * 1024,
        SESSION_COOKIE_NAME="nirvana_session",
        SESSION_COOKIE_HTTPONLY=True,
        SESSION_REFRESH_EACH_REQUEST=False,
        SESSION_COOKIE_SAMESITE="Lax",
        PERMANENT_SESSION_LIFETIME=timedelta(days=7),
    )
    if config:
        app.config.update(config)
    if app.config["APP_ENV"] not in {"development", "testing", "production"}:
        raise RuntimeError("APP_ENV must be development, testing, or production.")
    production = app.config["APP_ENV"] == "production"
    app.config["SESSION_COOKIE_SECURE"] = production
    if len(app.config["SECRET_KEY"] or "") < 32:
        raise RuntimeError("Set SECRET_KEY to a random value of at least 32 characters.")
    mode = app.config["PAYMENT_MODE"]
    if mode not in {"demo", "razorpay", "disabled"}:
        raise RuntimeError("PAYMENT_MODE must be demo, razorpay, or disabled.")
    if mode == "demo" and app.config["APP_ENV"] not in {"development", "testing"}:
        raise RuntimeError("Demo payments are only available in development or testing.")
    if mode == "razorpay" and (
        not app.config["RAZORPAY_KEY_ID"].startswith("rzp_test_") or not app.config["RAZORPAY_KEY_SECRET"]
    ):
        raise RuntimeError("Configure a Razorpay test key ID (rzp_test_…) and secret.")
    if database is None:
        client = MongoClient(app.config["MONGO_URI"], serverSelectionTimeoutMS=3000, timeoutMS=8000)
        database = client[app.config["MONGO_DB"]]
    app.extensions["nirvana_db"] = database
    ensure_indexes(database)

    from . import admin, auth, booking, cart, contact, orders, payments
    for module in (auth, cart, booking, contact, orders, payments, admin):
        app.register_blueprint(module.bp)

    @app.before_request
    def protect_request():
        if request.endpoint in {"static", "payments.webhook"}:
            return
        if request.method not in {"GET", "HEAD", "OPTIONS"} and not same_token(
            session.get("csrf"), request.headers.get("X-CSRF-Token")
        ):
            raise ApiError("Your form session changed. Try submitting again.", 403, code="csrf_mismatch")
        customer_id = session.get("customer_id")
        admin_id = session.get("admin_id")
        g.customer = db().customers.find_one({"_id": customer_id}, {"password_hash": 0}) if customer_id else None
        g.admin = db().admins.find_one({"_id": admin_id}, {"password_hash": 0}) if admin_id else None

    @app.after_request
    def headers(response):
        hosted_checkout = mode == "razorpay"
        scripts = " https://checkout.razorpay.com https://cdn.razorpay.com https://api.razorpay.com" if hosted_checkout else ""
        frames = "https://*.razorpay.com" if hosted_checkout else "'none'"
        connections = " https://*.razorpay.com" if hosted_checkout else ""
        styles = " 'unsafe-inline'" if hosted_checkout else ""  # The Checkout SDK styles its modal.
        response.headers["Content-Security-Policy"] = (
            f"default-src 'self'; script-src 'self'{scripts}; frame-src {frames}; "
            f"connect-src 'self'{connections}; img-src 'self' https: data:; "
            f"style-src 'self'{styles}; object-src 'none'; base-uri 'none'; form-action 'self'"
        )
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["X-Frame-Options"] = "DENY"
        if request.endpoint != "static":
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.errorhandler(ApiError)
    def api_error(error):
        if request.path.startswith("/api/"):
            return jsonify(error=error.message, **error.details), error.status
        return page("not_found"), error.status

    @app.errorhandler(404)
    def not_found(_error):
        return api_error(ApiError("Page unavailable.", 404))

    @app.errorhandler(PyMongoError)
    def database_error(error):
        app.logger.error("MongoDB operation failed (%s)", type(error).__name__)
        return api_error(ApiError("The database is temporarily unavailable. Please try again.", 503))

    def page(name):
        cart_count = sum(item["quantity"] for item in session.get("cart", {}).values())
        return render_template("pages.html", title=PAGES[name], page=name, is_sites=False,
                               signed_in_staff=bool(g.get("admin")), signed_in_customer=bool(g.get("customer")),
                               initial_count=cart_count)

    for name, path in {
        "home": "/", "menu": "/menu", "cart": "/cart", "booking": "/booking",
        "about": "/about", "services": "/services", "contacts": "/contacts",
        "login": "/login", "register": "/register", "admin_login": "/admin/login",
    }.items():
        app.add_url_rule(path, name, lambda name=name: page(name))

    for old_path, new_path in SEED["legacy_routes"].items():
        app.add_url_rule(old_path, f"legacy_{old_path[1:]}", lambda target=new_path: redirect(target))

    @app.get("/menu/<item_id>")
    def dish(item_id):
        cart.get_menu_item(item_id)
        return page("dish")

    @app.get("/api/session")
    def session_info():
        if not session.permanent:
            session.permanent = True
        return {
            "csrf": csrf_token(),
            "customer": {key: g.customer[key] for key in ("name", "email")} if g.customer else None,
            "admin": bool(g.admin),
            "payment_mode": mode,
            "is_sites": False,
        }

    @app.get("/checkout")
    @customer_required
    def checkout():
        return page("checkout")

    @app.get("/orders")
    @customer_required
    def order_history():
        return page("orders")

    @app.get("/orders/<ref>")
    def order_detail(ref):
        if not g.customer and not g.admin:
            return redirect("/login?next=/orders/" + ref) if orders.valid_ref(ref) else not_found(None)
        orders.accessible_order(ref)
        return page("order")

    @app.get("/admin")
    @admin_required
    def dashboard():
        return page("admin")

    @app.cli.command("seed")
    def seed_command():
        """Insert starter dishes, tables and service hours without replacing edits."""
        seed_database(db())
        click.echo("Sample dishes, tables, and slots are ready.")

    @app.cli.command("create-admin")
    @click.option("--email", prompt="Admin email")
    @click.password_option()
    def create_admin(email, password):
        """Create a staff login with a securely hashed password."""
        try:
            db().admins.insert_one({
                "_id": identifier(), "email": email_value(email),
                "password_hash": generate_password_hash(password_value(password)),
                "created_at": now_iso(),
            })
        except ApiError as error:
            raise click.ClickException(error.message) from None
        except DuplicateKeyError:
            raise click.ClickException("An admin with that email already exists.") from None
        click.echo("Admin account created. Open /admin/login to sign in.")

    return app
