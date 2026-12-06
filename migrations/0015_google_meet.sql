-- Google Meet: a "Video call" service can ask for a new Meet link for each booking.
ALTER TABLE services ADD COLUMN google_meet INTEGER NOT NULL DEFAULT 0;
-- The link Google made for this appointment's event (set by the Google push; cleared when the event is removed).
ALTER TABLE appointments ADD COLUMN meet_url TEXT;
