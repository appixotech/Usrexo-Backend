-- Run this once against PostgreSQL after `npx prisma migrate dev --name init`
-- Enforces strict concurrency-safe prevention of overlapping active bookings.

CREATE EXTENSION IF NOT EXISTS btree_gist;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'no_overlapping_active_bookings'
  ) THEN
    ALTER TABLE "Booking"
    ADD CONSTRAINT no_overlapping_active_bookings
    EXCLUDE USING gist (
      "productId" WITH =,
      daterange("startDate"::date, "endDate"::date, '[]') WITH &&
    )
    WHERE (status IN ('ACCEPTED', 'PAYMENT_PENDING', 'CONFIRMED', 'ACTIVE', 'RETURN_PENDING'));
  END IF;
END $$;
