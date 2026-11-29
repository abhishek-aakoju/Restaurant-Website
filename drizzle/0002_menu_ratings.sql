ALTER TABLE menu ADD COLUMN rating_tenths INTEGER CHECK (rating_tenths BETWEEN 10 AND 50);
