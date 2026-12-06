-- Teams. A team member is a calendar of its own (hours, time off, Google connection, bookings) that belongs to
-- the team's calendar. NULL = an ordinary calendar (which may itself have members).
ALTER TABLE calendars ADD COLUMN team_calendar_id TEXT REFERENCES calendars(id);
-- The person's name, shown to customers ("With Sam"). On the team's own calendar: the owner's name, if they take bookings too.
ALTER TABLE calendars ADD COLUMN member_name TEXT NOT NULL DEFAULT '';
-- 'active' takes round-robin bookings, 'paused' doesn't (a holiday), 'removed' has left the team (its bookings stay).
ALTER TABLE calendars ADD COLUMN member_status TEXT NOT NULL DEFAULT 'active';
-- When a round-robin booking last went to this calendar: whoever has waited longest gets the next one.
ALTER TABLE calendars ADD COLUMN last_assigned_at INTEGER;
CREATE INDEX idx_calendars_team ON calendars(team_calendar_id);

-- A round-robin service is booked with whichever team member is free. It lives on the team's calendar...
ALTER TABLE services ADD COLUMN round_robin INTEGER NOT NULL DEFAULT 0;
-- ...and each member's calendar holds a hidden copy of it, so a booking always uses a service of its own calendar.
ALTER TABLE services ADD COLUMN team_service_id TEXT REFERENCES services(id);
CREATE INDEX idx_services_team ON services(team_service_id);
