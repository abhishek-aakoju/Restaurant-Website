"""Complete HTTP flows against an isolated MongoDB database.

The provider client is replaced in payment tests. No Razorpay requests leave the test process.
"""

import json
import os
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from threading import Barrier, Event
from uuid import uuid4

import pytest
from pymongo import MongoClient

from nirvana import create_app
from nirvana.common import IST, SEED, seed_database
from nirvana.payments import signature

PASSWORD = "test-account-only-123"
PHONE = "9000000011"


@pytest.fixture
def database():
    uri = os.environ.get("NIRVANA_TEST_MONGO_URI", "mongodb://127.0.0.1:27017")
    with MongoClient(uri, serverSelectionTimeoutMS=2000) as mongo:
        mongo.admin.command("ping")
        isolated = mongo["nirvana_test_" + uuid4().hex]
        yield isolated
        mongo.drop_database(isolated.name)


def make_app(database, mode="demo"):
    app = create_app({
        "TESTING": True, "APP_ENV": "testing", "SECRET_KEY": "testing-session-key-only-32-characters",
        "PAYMENT_MODE": mode,
        "RAZORPAY_KEY_ID": "rzp_test_FakeKey", "RAZORPAY_KEY_SECRET": "fake-checkout-secret",
        "RAZORPAY_WEBHOOK_SECRET": "fake-webhook-secret",
    }, database)
    seed_database(database)
    result = app.test_cli_runner().invoke(args=["create-admin", "--email", "staff@example.test"],
                                         input=f"{PASSWORD}\n{PASSWORD}\n")
    assert result.exit_code == 0, result.output
    return app


@pytest.fixture
def app(database):
    return make_app(database)


class Browser:
    def __init__(self, app, copy=None):
        self.client = app.test_client()
        if copy:
            source = copy.client.get_cookie("nirvana_session")
            self.client.set_cookie("nirvana_session", source.value)
        self.refresh()

    def refresh(self):
        result = self.client.get("/api/session")
        assert result.status_code == 200
        self.csrf = result.json["csrf"]

    def write(self, path, data=None, method="POST"):
        result = self.client.open(path, method=method, json=data if data is not None else {},
                                  headers={"X-CSRF-Token": self.csrf})
        if result.is_json and result.json.get("csrf"):
            self.csrf = result.json["csrf"]
        return result

    def get(self, path):
        return self.client.get(path)

    def register(self, email="Customer@Example.Test"):
        result = self.write("/api/register", {"name": "Test Customer", "email": email, "password": PASSWORD})
        assert result.status_code == 201, result.json

    def admin_login(self):
        result = self.write("/api/admin/login", {"email": "staff@example.test", "password": PASSWORD})
        assert result.status_code == 200, result.json

    def cart(self, item="chicken-biryani"):
        result = self.write("/api/cart", {"id": item, "delta": 1})
        assert result.status_code == 200, result.json
        return result.json

    def order(self, cart=None, **data):
        cart = cart if cart else self.get("/api/cart").json
        return self.write("/api/orders", {"checkout_key": cart["checkout_key"], "mode": "pickup",
                                          "phone": PHONE, **data})


def test_cart_checkout_account_history_and_order_ownership(app, database):
    customer = Browser(app)
    cart = customer.cart()
    assert customer.get("/cart").status_code == 200
    assert customer.get("/api/cart").json == cart
    assert customer.get("/checkout").location == "/login?next=/checkout"
    assert customer.order(cart).status_code == 401
    customer.register()
    assert database.customers.find_one()["email"] == "customer@example.test"
    assert database.customers.find_one()["password_hash"] != PASSWORD
    assert customer.get("/checkout").status_code == 200
    assert customer.get("/api/cart").json == cart
    assert customer.get("/api/admin/orders").status_code == 403
    assert customer.order(cart, mode="delivery").status_code == 400
    address = "Road 10, Test Area, Hyderabad"
    assert customer.order(cart, payment_method="card").status_code == 400
    order_response = customer.order(cart, mode="delivery", address=address, total_paise=1, payment_method="upi_qr")
    assert order_response.status_code == 201, order_response.json
    order = order_response.json
    assert order["total_paise"] == 26996
    assert order["address"] == address
    assert order["payment_status"] == "pending"
    assert order["payment_method"] == "upi_qr"
    assert database.orders.find_one()["items"][0]["price_paise"] == 21900
    assert customer.order(cart, mode="delivery", address=address).json["id"] == order["id"]
    assert database.orders.count_documents({}) == 1
    assert customer.get("/api/cart").json["count"] == 0

    path = "/api" + order["status_url"]
    for outcome, expected in (("failed", "failed"), ("canceled", "canceled"), ("pending", "pending"),
                              ("success", "paid"), ("failed", "paid")):
        result = customer.write(path + "/payment/demo", {"outcome": outcome})
        assert result.status_code == 200, result.json
        assert result.json["payment_status"] == expected
        assert result.json["id"] == order["id"]

    assert customer.write("/api/logout").status_code == 200
    assert customer.get("/api/orders").status_code == 401
    assert customer.write("/api/login", {"email": " CUSTOMER@example.test ", "password": PASSWORD}).status_code == 200
    assert customer.get("/api/orders").json["orders"][0]["id"] == order["id"]

    stranger = Browser(app)
    duplicate = stranger.write("/api/register", {"name": "Duplicate", "email": "customer@example.test", "password": PASSWORD})
    assert duplicate.status_code == 409
    stranger.register("other@example.test")
    assert stranger.get(order["status_url"]).status_code == 404
    assert stranger.get(path).status_code == 404
    assert stranger.write(path + "/payment/demo", {"outcome": "success"}).status_code == 404
    for action in ("start", "check"):
        assert stranger.write(path + "/payment/" + action).status_code == 404
    assert stranger.get("/api/orders").json["orders"] == []

    admin = Browser(app)
    admin.admin_login()
    assert admin.get("/admin").status_code == 200
    saved_for_admin = admin.get("/api/admin/orders").json["items"][0]
    assert saved_for_admin["id"] == order["id"]
    assert saved_for_admin["payment_method"] == "upi_qr"
    staff_path = f"/api/admin/orders/{order['id']}"
    assert admin.write(staff_path, {"status": "completed"}, "PATCH").status_code == 409
    for stage in ("preparing", "out_for_delivery", "completed"):
        updated = admin.write(staff_path, {"status": stage}, "PATCH")
        assert updated.json["fulfillment_status"] == stage
        assert updated.json["payment_status"] == "paid"
    assert customer.get(path).json["fulfillment_status"] == "completed"


def test_menu_crud_surfaces_server_price_changes(app):
    admin = Browser(app)
    admin.admin_login()
    customer = Browser(app)
    data = {"name": "Saffron Soda", "image": "/static/images/mango-lassi.webp", "category": "Drinks",
            "description": "Lightly sparkling, saffron and lime.", "price_paise": 15000, "available": True, "rating_tenths": 43}
    assert admin.client.post("/api/admin/menu", json=data).status_code == 403
    created = admin.write("/api/admin/menu", data)
    assert created.status_code == 201
    dish = created.json["id"]
    path = f"/api/admin/menu/{dish}"
    assert next(item for item in customer.get("/api/menu").json["items"] if item["id"] == dish)["rating_tenths"] == 43
    customer.register()
    cart = customer.cart(dish)
    assert admin.write(path, {**data, "price_paise": 18000}, "PATCH").status_code == 200
    rejected = customer.order(cart)
    assert rejected.status_code == 409 and rejected.json["review_cart"]
    changed = customer.get("/api/cart").json["items"][0]
    assert changed["previous_price_paise"] == 15000 and changed["price_paise"] == 18000 and changed["changed"]
    stale = customer.write("/api/cart/review", {"checkout_key": cart["checkout_key"]})
    assert stale.status_code == 409 and stale.json["review_cart"]
    latest = customer.get("/api/cart").json
    reviewed = customer.write("/api/cart/review", {"checkout_key": latest["checkout_key"]}).json
    assert reviewed["has_changes"] is False
    assert reviewed["subtotal_paise"] == 18000
    assert admin.write(path, {"available": False}, "PATCH").json["available"] is False
    assert customer.order(reviewed).status_code == 409
    assert customer.write("/api/cart", {"id": dish, "delta": 1}).status_code == 409
    assert admin.write(path, method="DELETE").status_code == 200
    assert all(item["id"] != dish for item in customer.get("/api/menu").json["items"])
    assert customer.write("/api/cart", {"id": dish, "quantity": 0}).json["count"] == 0


def test_competing_reservations_and_cancel_release_table(app, database):
    first, second = Browser(app), Browser(app)
    admin = Browser(app)
    admin.admin_login()
    day = (datetime.now(IST).date() + timedelta(days=1)).isoformat()
    payload = {"date": day, "time": "18:00", "guests": 12, "name": "Test group", "phone": PHONE}
    url = f"/api/booking/slots?date={day}&guests=12"
    assert "18:00" in first.get(url).json["slots"]
    assert first.write("/api/bookings", {**payload, "guests": 13}).status_code == 400
    assert first.write("/api/bookings", {**payload, "date": "2000-01-01"}).status_code == 400
    assert first.write("/api/bookings", {**payload, "time": "17:15"}).status_code == 409
    barrier = Barrier(2)

    def compete(browser):
        barrier.wait(timeout=5)
        return browser.write("/api/bookings", payload)

    with ThreadPoolExecutor(2) as pool:
        attempts = list(pool.map(compete, (first, second)))
    assert sorted(attempt.status_code for attempt in attempts) == [201, 409]
    reservation = next(attempt.json for attempt in attempts if attempt.status_code == 201)
    assert database.reservations.count_documents({"date": day, "status": "confirmed"}) == 1
    assert "18:00" not in first.get(url).json["slots"]
    canceled = admin.write(f"/api/admin/bookings/{reservation['id']}/cancel")
    assert canceled.json["status"] == "canceled"
    assert "18:00" in first.get(url).json["slots"]
    assert first.write("/api/bookings", payload).status_code == 201

    table = admin.write("/api/admin/tables", {"name": "Test Table", "capacity": 12, "active": True})
    assert table.status_code == 201
    assert "18:00" in first.get(url).json["slots"]
    assert admin.write(f"/api/admin/tables/{table.json['id']}", method="DELETE").status_code == 200
    assert "18:00" not in first.get(url).json["slots"]
    assert admin.write("/api/admin/slots", {"enabled": ["12:00"]}, "PATCH").json["enabled"] == ["12:00"]
    assert first.get(url).json["slots"] == ["12:00"]


def test_competing_checkout_submissions_save_one_order(app, database):
    customer = Browser(app)
    customer.register()
    cart = customer.cart()
    second = Browser(app, copy=customer)
    start = Barrier(2)

    def compete(browser):
        start.wait(timeout=5)
        return browser.order(cart)

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(compete, (customer, second)))
    assert sorted(row.status_code for row in results) == [200, 201]
    assert results[0].json["id"] == results[1].json["id"]
    assert database.orders.count_documents({}) == 1


def test_razorpay_mock_capture_retry_and_webhook_replay(database, monkeypatch):
    app = make_app(database, "razorpay")
    customer = Browser(app)
    customer.register()
    order = customer.order(customer.cart(), payment_method="upi").json
    path = f"/api/orders/{order['id']}/payment"
    provider_order = "order_Mock1234567"
    provider_payment = "pay_Mock1234567"
    payment = {"id": provider_payment, "order_id": provider_order, "amount": order["total_paise"],
               "currency": "INR", "method": "upi", "status": "failed", "captured": False}
    attempts = []
    listed = []

    def provider(method, route, **kwargs):
        if method == "POST":
            attempts.append(kwargs["json"])
            assert database.orders.find_one({"_id": order["id"]})["payment_status"] == "pending"
            return {"id": provider_order, **kwargs["json"]}
        if route.endswith("/payments"):
            return {"items": listed}
        assert route == "/payments/" + provider_payment
        return payment

    monkeypatch.setattr("nirvana.payments.razorpay", provider)

    result = customer.write(path + "/start")
    assert result.status_code == 200, result.json
    assert result.json["checkout"]["order_id"] == provider_order
    assert result.json["checkout"]["config"]["display"]["blocks"]["nirvana_upi"]["instruments"] == [{"method": "upi"}]
    assert len(attempts) == 1 and attempts[0]["amount"] == 22996
    assert customer.write(path + "/notice", {"event": "canceled"}).json["payment_status"] == "canceled"
    assert customer.write(path + "/start").json["checkout"]["order_id"] == provider_order
    assert len(attempts) == 1
    assert customer.write(path + "/notice", {"event": "failed"}).json["payment_status"] == "failed"
    listed.append(payment)
    assert customer.write(path + "/start").json["checkout"]["order_id"] == provider_order
    assert len(attempts) == 1
    data = {"razorpay_order_id": provider_order, "razorpay_payment_id": provider_payment,
            "razorpay_signature": signature("fake-checkout-secret", f"{provider_order}|{provider_payment}".encode())}
    assert customer.write(path + "/verify", {**data, "razorpay_signature": "bad"}).status_code == 400
    assert customer.write(path + "/verify", {**data, "razorpay_order_id": "order_other123"}).status_code == 409
    payment["amount"] += 100
    assert customer.write(path + "/verify", data).status_code == 409
    payment["amount"] -= 100
    payment["currency"] = "USD"
    assert customer.write(path + "/verify", data).status_code == 409
    payment.update(currency="INR", method="card", status="authorized")
    assert customer.write(path + "/verify", data).status_code == 409
    payment["method"] = "upi"
    pending = customer.write(path + "/verify", data)
    assert pending.json["payment_status"] == "pending" and pending.json["awaiting_capture"]
    assert "checkout" not in customer.write(path + "/start").json

    def webhook(event, event_id, signed=True):
        raw = json.dumps({"event": event, "payload": {"payment": {"entity": payment}}}).encode()
        return customer.client.post("/api/payments/razorpay/webhook", data=raw, content_type="application/json", headers={
            "X-Razorpay-Signature": signature("fake-webhook-secret", raw) if signed else "bad",
            "X-Razorpay-Event-Id": event_id,
        })

    payment.update(status="captured", captured=True)
    assert webhook("payment.captured", "capture-test", signed=False).status_code == 400
    assert webhook("payment.captured", "capture-test").status_code == 200
    after_capture = customer.get(f"/api/orders/{order['id']}").json
    assert after_capture["payment_status"] == "paid"
    assert database.orders.find_one({"_id": order["id"]})["gateway_payment_id"] == provider_payment
    assert webhook("payment.captured", "capture-test").status_code == 200
    assert customer.write(path + "/verify", data).json["payment_status"] == "paid"
    payment.update(status="failed", captured=False)
    assert webhook("payment.failed", "late-failed-test").status_code == 200
    assert customer.get(f"/api/orders/{order['id']}").json["paid_at"] == after_capture["paid_at"]
    assert database.orders.count_documents({}) == 1
    assert database.webhook_events.count_documents({}) == 2


def test_flask_rejects_simulator_in_production(database):
    with pytest.raises(RuntimeError, match="Demo payments are only available"):
        create_app({"APP_ENV": "production", "PAYMENT_MODE": "demo", "SECRET_KEY": "long-enough-test-secret-for-nirvana"}, database)


def test_original_menu_upgrade_and_contact_inbox(database):
    for row in SEED["previous_preview_menu"]:
        entry = {key: value for key, value in row.items() if key != "id"}
        if row["id"] == "paneer-tikka":
            entry["price_paise"] = 26700  # A staff edit must survive the upgrade.
        database.menu.insert_one({"_id": row["id"], **entry})

    app = make_app(database)
    guest = Browser(app)
    admin = Browser(app)
    admin.admin_login()
    catalog = {item["id"]: item for item in guest.get("/api/menu").json["items"]}
    assert len(catalog) == 18
    assert catalog["paneer-tikka"]["price_paise"] == 26700
    assert catalog["chicken-biryani"]["price_paise"] == 21900
    assert catalog["chicken-biryani"]["rating_tenths"] == 50
    assert catalog["dragon-chicken"]["price_paise"] == 30000
    assert "corn-soup" not in catalog
    assert guest.get("/dum").location == "/menu/chicken-biryani"
    assert guest.get("/menu/chicken-biryani").status_code == 200
    assert guest.get("/api/menu/chicken-biryani").json["name"] == "Dum Biryani"
    assert guest.get("/api/menu/no-such-dish").status_code == 404

    contact = {"name": "Test Guest", "email": "Guest@Example.Test", "subject": "Dine-in inquiry",
               "message": "Do you have a 12-seat table available?"}
    assert guest.get("/contacts").status_code == 200
    assert guest.write("/api/contact", {**contact, "message": "Hi"}).status_code == 400
    saved = guest.write("/api/contact", contact)
    assert saved.status_code == 201
    assert guest.get("/api/admin/messages").status_code == 403
    message = admin.get("/api/admin/messages").json["items"][0]
    assert message["id"] == saved.json["id"]
    assert message["email"] == "guest@example.test"
    assert message["message"] == contact["message"]


def test_standard_checkout_snapshot_and_lost_gateway_response(database, monkeypatch):
    from nirvana.common import ApiError

    app = make_app(database, "razorpay")
    buyer = Browser(app)
    buyer.register()
    first = buyer.cart()
    cart = buyer.write("/api/cart", {"id": first["items"][0]["id"], "quantity": 2}).json
    assert buyer.get("/api/cart").json["count"] == 2
    saved = buyer.order(cart, total_paise=1, currency="USD", address="Ignore for pickup").json
    ref = saved["id"]
    path = "/api/orders/" + ref + "/payment/"
    assert saved["payment_method"] == "online" and saved["payment_status"] == "pending"
    assert saved["address"] == "" and saved["total_paise"] == 45990 and saved["currency"] == "INR"
    database.menu.update_one({"_id": "chicken-biryani"}, {"$set": {"name": "Revised dish", "price_paise": 29900}})
    item = buyer.get("/api/orders/" + ref).json["items"][0]
    assert (item["name"], item["price_paise"], item["quantity"], item["line_total_paise"]) == ("Dum Biryani", 21900, 2, 43800)

    gateway = {"id": "order_StoredAtProvider", "receipt": ref, "amount": 45990, "currency": "INR"}
    attempts = []
    payment = {"id": "pay_CardCaptured", "order_id": gateway["id"], "method": "card",
               "amount": 45990, "currency": "INR", "status": "captured", "captured": False}

    def provider(method, route, **kwargs):
        if method == "POST":
            assert route == "/orders"
            attempts.append(kwargs["json"])
            raise ApiError("Simulated response timeout", 502)
        if route == "/orders":
            assert kwargs["params"]["receipt"] == ref
            return {"items": [gateway]}
        if route.endswith("/payments"):
            return {"items": []}
        assert route == "/payments/" + payment["id"]
        return payment

    monkeypatch.setattr("nirvana.payments.razorpay", provider)
    assert buyer.write(path + "start").status_code == 502
    assert database.orders.count_documents({"_id": ref, "payment_status": "pending"}) == 1
    # Expire the test lease without sleeping.
    database.orders.update_one({"_id": ref}, {"$unset": {"gateway_lock_until": ""}})
    checkout = buyer.write(path + "start").json["checkout"]
    assert checkout["order_id"] == gateway["id"] and checkout["amount"] == 45990
    assert "config" not in checkout and len(attempts) == 1
    fields = {"razorpay_order_id": gateway["id"], "razorpay_payment_id": payment["id"],
              "razorpay_signature": signature("fake-checkout-secret", f"{gateway['id']}|{payment['id']}".encode())}
    assert buyer.write(path + "verify", fields).json["payment_status"] == "pending"
    payment["captured"] = True
    assert buyer.write(path + "verify", fields).json["payment_status"] == "paid"
    assert buyer.write(path + "start").json["order"]["id"] == ref
    assert len(attempts) == database.orders.count_documents({}) == 1


def test_customer_staff_switch_and_pickup_fulfillment(app):
    person = Browser(app)
    person.register()
    assert person.get("/admin").location == "/admin/login"
    cart = person.cart()
    person.admin_login()
    assert person.get("/api/session").json["customer"] is None
    assert person.order(cart).status_code == 401
    person.write("/api/login", {"email": "customer@example.test", "password": PASSWORD})
    assert person.get("/api/session").json["admin"] is False
    assert person.get("/api/admin/menu").status_code == 403
    order = person.order(cart).json
    staff = Browser(app)
    staff.admin_login()
    url = "/api/admin/orders/" + order["id"]
    assert staff.write(url, {"status": "preparing"}, "PATCH").status_code == 409
    person.write("/api/orders/" + order["id"] + "/payment/demo", {"outcome": "success"})
    assert staff.write(url, {"status": "preparing"}, "PATCH").status_code == 200
    assert staff.write(url, {"status": "out_for_delivery"}, "PATCH").status_code == 409
    assert staff.write(url, {"status": "ready_for_pickup"}, "PATCH").status_code == 200
    assert staff.write(url, {"status": "completed"}, "PATCH").json["fulfillment_status"] == "completed"


def test_concurrent_payment_start_and_capture_notifications(database, monkeypatch):
    app = make_app(database, "razorpay")
    first = Browser(app)
    first.register()
    order = first.order(first.cart()).json
    second = Browser(app, copy=first)
    ref = order["id"]
    gateway = {"id": "order_Concurrent123", "amount": order["total_paise"], "currency": "INR", "receipt": ref}
    payment = {"id": "pay_Concurrent123", "order_id": gateway["id"], "amount": order["total_paise"],
               "currency": "INR", "method": "card", "captured": True, "status": "captured"}
    entered, release = Event(), Event()
    created = []

    def provider(method, path, **kwargs):
        if method == "POST":
            created.append(kwargs["json"]["receipt"])
            entered.set()
            assert release.wait(5)
            return gateway
        if path.endswith("/payments"):
            return {"items": []}
        assert path == "/payments/" + payment["id"]
        return payment

    monkeypatch.setattr("nirvana.payments.razorpay", provider)
    base = "/api/orders/" + ref + "/payment/"
    with ThreadPoolExecutor(2) as pool:
        starting = pool.submit(first.write, base + "start")
        try:
            assert entered.wait(5)
            assert second.write(base + "start").status_code == 409
        finally:
            release.set()
        assert starting.result().json["checkout"]["order_id"] == gateway["id"]
    assert second.write(base + "start").json["checkout"]["order_id"] == gateway["id"]
    assert created == [ref]

    data = {"razorpay_order_id": gateway["id"], "razorpay_payment_id": payment["id"],
            "razorpay_signature": signature("fake-checkout-secret", f"{gateway['id']}|{payment['id']}".encode())}
    raw = json.dumps({"event": "payment.captured", "payload": {"payment": {"entity": payment}}}).encode()
    headers = {"X-Razorpay-Event-Id": "one-test-event", "X-Razorpay-Signature": signature("fake-webhook-secret", raw)}
    third = Browser(app)
    start = Barrier(3)

    def notify(browser, checkout=False):
        start.wait(5)
        if checkout:
            return browser.write(base + "verify", data)
        return browser.client.post("/api/payments/razorpay/webhook", data=raw, headers=headers, content_type="application/json")

    with ThreadPoolExecutor(3) as pool:
        results = [pool.submit(notify, first, True), pool.submit(notify, second), pool.submit(notify, third)]
        assert [job.result().status_code for job in results] == [200, 200, 200]
    assert database.orders.count_documents({}) == database.orders.count_documents({"_id": ref, "payment_status": "paid"}) == 1
    assert database.webhook_events.count_documents({}) == 1


@pytest.mark.parametrize("mode", ["disabled", "razorpay"])
def test_screenshot_cart_and_cash_checkout(database, mode):
    app = make_app(database, mode)
    buyer, staff = Browser(app), Browser(app)
    buyer.register()
    buyer.cart()
    buyer.cart()
    buyer.cart("dragon-chicken")
    cart = buyer.cart("gulab-jamun")
    assert (cart["subtotal_paise"], cart["cgst_paise"], cart["sgst_paise"]) == (88800, 2220, 2220)
    assert buyer.order(cart, payment_method="cod").status_code == 400
    delivery = {"mode": "delivery", "payment_method": "cod", "address": "12 Test Road, Huzurabad"}
    order = buyer.order(cart, **delivery).json
    assert order["total_paise"] == 97240
    assert (order["payment_status"], order["fulfillment_status"]) == ("cash_due", "received")
    assert buyer.order(cart, **delivery).json["id"] == order["id"]
    assert buyer.write("/api" + order["status_url"] + "/payment/start").status_code == 409
    staff.admin_login()
    path = "/api/admin/orders/" + order["id"]
    for stage in ("preparing", "out_for_delivery"):
        assert staff.write(path, {"status": stage}, "PATCH").json["payment_status"] == "cash_due"
    assert staff.write(path, {"status": "completed"}, "PATCH").status_code == 409
    assert staff.write(path, {"status": "completed", "cash_collected": True}, "PATCH").json["payment_status"] == "paid"
