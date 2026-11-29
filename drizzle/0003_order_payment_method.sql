ALTER TABLE orders ADD COLUMN payment_method TEXT CHECK (payment_method IN ('upi', 'upi_qr'));
