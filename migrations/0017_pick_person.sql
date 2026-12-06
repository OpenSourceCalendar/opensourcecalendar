-- A round-robin service may let the customer choose who they see ("Anyone available" stays the default choice).
ALTER TABLE services ADD COLUMN pick_person INTEGER NOT NULL DEFAULT 0;
