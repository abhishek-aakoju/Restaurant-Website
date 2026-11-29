# Nirvana Restaurant

A full-stack restaurant website for Huzurabad, Telangana, built with Flask, PyMongo, MongoDB, Jinja, HTML, CSS and vanilla JavaScript. Browse 18 sample dishes, reserve one of seven tables, and order food for pickup or delivery. Prices are in INR. The site includes the original menu photography, restaurant video and contact inbox.

## Run locally on Windows

Install Python 3.11 or later with the Windows Python launcher. Use one of the MongoDB options below. Extract the ZIP and open PowerShell in the `nirvana-restaurant` folder containing `requirements.txt`.

### 1. Start MongoDB

Choose one option.

- **MongoDB Community on Windows.** Install it as a Windows service. If the service is stopped, open PowerShell as administrator and run the following commands. [MongoDB Windows installation guide](https://www.mongodb.com/docs/manual/tutorial/install-mongodb-on-windows/)

  ```powershell
  Get-Service MongoDB
  Start-Service MongoDB
  ```

- **Docker Desktop.** With Docker running, create a local MongoDB container with a persistent volume. On subsequent runs, use `docker start nirvana-mongo`.

  ```powershell
  docker run --name nirvana-mongo -d -p 127.0.0.1:27017:27017 -v nirvana-mongo-data:/data/db mongo:7.0
  ```

- **MongoDB Atlas.** Create a database user with read/write access to the restaurant database and add your machine's IP address to the Atlas network access list. After the next step, put your connection string in `MONGO_URI` in `.env`. The database name is `MONGO_DB=nirvana_restaurant`. [Atlas connection guide](https://www.mongodb.com/docs/atlas/driver-connection/)

### 2. Install and configure Flask

```powershell
py -3 -m venv .venv
$python = ".\.venv\Scripts\python.exe"
& $python -m pip install -r requirements.txt

if (!(Test-Path .env)) {
    $sessionKey = & $python -c "import secrets; print(secrets.token_hex(32))"
    (Get-Content .env.example) -replace '^SECRET_KEY=$', "SECRET_KEY=$sessionKey" | Set-Content .env -Encoding ascii
}
```

The generated configuration uses local MongoDB at `mongodb://127.0.0.1:27017`, a private random session key, and the local payment simulator. If you chose Atlas or need a different database port, run `notepad .env` and edit `MONGO_URI` before seeding. Keep the same session key across restarts.

### 3. Seed, create an admin and start the server

```powershell
& $python -m flask --app nirvana seed
& $python -m flask --app nirvana create-admin
& $python -m flask --app nirvana run --host 127.0.0.1 --port 5000
```

The admin command prompts for an email address and a password of 8–128 characters. It hashes the password. Run this command once per staff account. You can rerun the seed command without losing staff edits, bookings, customers or orders.

Open the [restaurant](http://127.0.0.1:5000/) or [staff login](http://127.0.0.1:5000/admin/login). Customers use **Sign up**. Visitors can reserve a table and fill a cart. Checkout requires a customer account and returns to the saved cart's checkout after either login or registration.

For subsequent launches, open PowerShell in the same folder, start MongoDB and run:

```powershell
.\.venv\Scripts\python.exe -m flask --app nirvana run --host 127.0.0.1 --port 5000
```

## Try a complete order

1. Open **Menu**, search for `dum`, and add **Dum Biryani**. Change the quantity to two in the cart and refresh. At the seeded price of ₹219 each, the subtotal is ₹438.
2. Click **Checkout**, sign up, then choose pickup or delivery. Delivery adds ₹40 and asks for an address. Pickup requires a contact phone number. Both flows show the total before you continue.
3. Continue to payment. The app saves an unpaid MongoDB order and opens its private status page. In local demo mode, choose **Simulate failure**, then **Simulate success** on that same page. It also supports a pending result and cancellation.
4. Sign out and sign back in. **My orders** shows the saved reference, dishes, quantities, total, payment and fulfillment. **View order** opens the itemized order and retry controls.
5. Open the staff login in another browser profile. Under **Orders**, move the paid ticket to **Preparing**, then **Ready for pickup** or **Out for delivery**, and finally **Completed**. A signed-in staff member who switches to a customer account must sign in as staff again to manage the restaurant.

## Test Razorpay Checkout

Stop the server with Ctrl+C. In the Razorpay Dashboard, switch to **Test Mode**, generate test API keys and configure automatic capture. In the same PowerShell window as setup, run these commands. They read the secrets without displaying them. Environment variables override the values in `.env` for this terminal session.

```powershell
$env:PAYMENT_MODE = "razorpay"
$env:RAZORPAY_KEY_ID = Read-Host "Razorpay test key ID starting with rzp_test_"
$env:RAZORPAY_KEY_SECRET = [System.Net.NetworkCredential]::new("", (Read-Host "Razorpay test key secret" -AsSecureString)).Password
$env:RAZORPAY_WEBHOOK_SECRET = [System.Net.NetworkCredential]::new("", (Read-Host "Secret chosen for the test webhook" -AsSecureString)).Password
.\.venv\Scripts\python.exe -m flask --app nirvana run --host 127.0.0.1 --port 5000
```

You can also place these four settings in your local `.env`. Place a **new order** after changing modes. Each saved order keeps its original payment mode. Select **Online payment** for the standard hosted Checkout, or **UPI** to request the UPI-only flow. **UPI QR** displays a clearly labeled practice QR. It contains a text message and cannot transfer money. The actual test payment uses Razorpay's hosted interface.

Open **Razorpay Test Checkout** on the saved order, complete a supported test payment, then confirm **Paid** in both My orders and the staff dashboard. Try canceling Checkout and retrying on the same reference. Use **Check payment status** to reconcile a payment after a lost callback or while waiting for capture. [Standard Checkout integration and test flows](https://razorpay.com/docs/payments/payment-gateway/web-integration/standard/integration-steps/)

### Deliver webhooks

Deploy the Flask application at an HTTPS address reachable by Razorpay. Configure a Test Mode webhook for the following path and events. Enter the same webhook secret in the Razorpay Dashboard and the Flask environment.

```text
https://YOUR-FLASK-HOST/api/payments/razorpay/webhook

payment.authorized
payment.captured
payment.failed
```

Test a captured and failed attempt and check the matching restaurant order. Redeliver the same event and confirm that the paid time and fulfillment status remain stable. A localhost URL is suitable for the browser Checkout callback and local reconciliation. Direct delivery from Razorpay needs a reachable endpoint. [Razorpay webhook validation and testing](https://razorpay.com/docs/webhooks/validate-test/)

## How records stay consistent

| Flow | Server behavior |
| --- | --- |
| Menu and cart | Flask signs the session cart. It stores selections and the prices originally seen. Every quote loads the current menu from MongoDB. An unavailable item must be removed. A new price must be accepted. If the menu changes during review, the app shows the newest quote. |
| Reservations | The server checks the date, future seating time, enabled slots and guest count in IST. It tries the smallest suitable active table. A partial unique index on date, time and table applies to confirmed reservations. Canceling releases the table and keeps the booking record. |
| Order creation | The server calculates all amounts in integer paise, saves item and price snapshots, and associates the reference with the customer ID. A unique customer-and-checkout-key index handles duplicate submissions. |
| Payment verification | Flask uses its saved gateway order ID in the HMAC signature check. It fetches the provider payment and verifies its order, amount, currency and capture state. The paid transition is conditional and advances fulfillment once. No customer payment credentials enter the restaurant forms. |
| Payment recovery | Retries use the same restaurant order and Razorpay order. A short database lock serializes gateway order creation. If a provider response is lost, Flask searches Razorpay by the unique restaurant receipt before creating another order. |
| Webhook delivery | The webhook authenticates the raw body using its own secret and reconciles against the provider. Processed event IDs are recorded after successful handling. Duplicate or out-of-order notifications cannot reverse a paid order. |
| Account access | Customer and staff credentials are hashed in separate collections. Normalized customer emails have a unique index. CSRF-protected writes and server-side role and ownership checks protect account, payment and admin routes. |

## Verification

Ten Flask integration tests ran against a real MongoDB 7.0.22 instance. Five additional tests passed for the private Sites preview. The Flask tests isolate their databases using unique names and remove only those test databases.

| Checked locally | Observed result |
| --- | --- |
| Admin menu changes | A new dish appeared on the customer menu. A price edit required review. Unavailable dishes could no longer be ordered. Removed dishes disappeared. |
| Simultaneous bookings | Two requests for the last eligible table produced one confirmation and one conflict. Staff cancellation released the slot. |
| Cart and accounts | Quantities survived refresh and sign-in. Unauthenticated checkout returned to login. Duplicate email registration was rejected. Switching between staff and customer accounts removed the previous role. |
| Order history and privacy | The same order reappeared after logout and login. A second customer received 404 for the private page, order API and payment retry. Staff could see orders and advance only the applicable fulfillment stage. |
| Price integrity | A client-supplied total and currency were ignored. Existing order names, quantities and prices stayed fixed after edits to the menu. |
| Payments | Local simulation exercised success, failure, cancellation and pending. Mock Razorpay responses exercised signature checks, amount and currency mismatches, UPI and standard Checkout, authorized versus captured, a lost create-order response, duplicate starts and concurrent callback/webhook delivery. |
| Browser | From the menu, search and a category filter located Dum Biryani. Two portions survived refresh at ₹438. The sign-in and sign-up links preserved the checkout destination. A table for four produced a booking reference. Menu, populated cart, booking, login and registration fit 360 px and 768 px frames without horizontal scrolling. |

**External checks still required.** Actual Razorpay-hosted test payment success, decline and capture need your test account credentials. Real webhook delivery and redelivery need the deployed HTTPS Flask endpoint. The automated provider tests used controlled responses.

To rerun the Flask suite, keep MongoDB running and use a second PowerShell window in the project folder.

```powershell
.\.venv\Scripts\python.exe -m pip install -r requirements-dev.txt
$env:NIRVANA_TEST_MONGO_URI = "mongodb://127.0.0.1:27017"
.\.venv\Scripts\python.exe -m pytest -q
```

## Deployment

**Flask and MongoDB.** On a Python host, install `requirements.txt`, set `APP_ENV=production`, supply a stable `SECRET_KEY`, `MONGO_URI`, `MONGO_DB` and the Razorpay Test Mode settings above. Seed the same database and create the staff account. Serve over HTTPS. A Linux WSGI start command is `gunicorn app:app`. Production rejects `PAYMENT_MODE=demo` at startup and uses secure session cookies. `PAYMENT_MODE=disabled` pauses new checkouts.

**Private Sites preview.** The Site serves the same screens with a Worker and a separate D1 database. Menu, cart, bookings, customer accounts, staff administration and order history function there. Its checkout can save a clearly labeled unpaid preview order. Paid test orders and webhook verification run in the Flask application. Existing preview records remain in the preview database. The preview staff portal uses the private Site's owner identity and configured staff credentials.

To build and test this preview locally, use the installed Python dependencies and Node.js 22.13 or later.

```powershell
.\.venv\Scripts\python.exe scripts/build_sites.py
node scripts/validate-artifact.mjs
npm test
```

The shared templates and browser assets are in `nirvana/templates` and `nirvana/static`. Seed data is in `nirvana/seed.json`. The original food photos and logo are bundled. Self-hosted font licenses are in `nirvana/static/fonts`.
