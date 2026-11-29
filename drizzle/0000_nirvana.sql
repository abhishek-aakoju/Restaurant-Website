CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
--> statement-breakpoint
CREATE TABLE menu (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, category TEXT NOT NULL,
  image TEXT NOT NULL, price_paise INTEGER NOT NULL CHECK (price_paise > 0),
  available INTEGER NOT NULL, featured INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE dining_tables (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, capacity INTEGER NOT NULL CHECK (capacity BETWEEN 1 AND 12),
  active INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE booking_slots (time TEXT PRIMARY KEY, enabled INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE reservations (
  id TEXT PRIMARY KEY, date TEXT NOT NULL, time TEXT NOT NULL, table_id TEXT NOT NULL REFERENCES dining_tables(id),
  table_name TEXT NOT NULL, name TEXT NOT NULL, phone TEXT NOT NULL, guests INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('confirmed','canceled')), created_at TEXT NOT NULL, canceled_at TEXT
);
--> statement-breakpoint
CREATE UNIQUE INDEX reservations_table_slot ON reservations(date, time, table_id) WHERE status = 'confirmed';
--> statement-breakpoint
CREATE TABLE customers (
  id TEXT PRIMARY KEY, site_user_id TEXT NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL,
  salt TEXT NOT NULL, password_hash TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE (site_user_id, email)
);
--> statement-breakpoint
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, site_user_id TEXT NOT NULL,
  csrf TEXT NOT NULL, customer_id TEXT REFERENCES customers(id), admin INTEGER NOT NULL DEFAULT 0,
  cart TEXT NOT NULL DEFAULT '{}', cart_id TEXT NOT NULL, expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX sessions_expiry ON sessions(expires_at);
--> statement-breakpoint
CREATE TABLE orders (
  id TEXT PRIMARY KEY, customer_id TEXT NOT NULL REFERENCES customers(id), customer_name TEXT NOT NULL,
  checkout_key TEXT NOT NULL, items TEXT NOT NULL, subtotal_paise INTEGER NOT NULL,
  delivery_fee_paise INTEGER NOT NULL, total_paise INTEGER NOT NULL, currency TEXT NOT NULL DEFAULT 'INR',
  mode TEXT NOT NULL CHECK (mode IN ('pickup','delivery')), phone TEXT NOT NULL, address TEXT NOT NULL,
  payment_mode TEXT NOT NULL DEFAULT 'demo', payment_status TEXT NOT NULL DEFAULT 'pending',
  fulfillment_status TEXT NOT NULL DEFAULT 'awaiting_payment', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, paid_at TEXT,
  UNIQUE (customer_id, checkout_key)
);
--> statement-breakpoint
CREATE INDEX orders_customer_created ON orders(customer_id, created_at DESC);
