-- Sign-up with email and password: the new account's password hash waits on its confirm link (never the password),
-- and is put on the account only if that link creates it. Cleared when the link is used or expires.
ALTER TABLE login_links ADD COLUMN password_hash TEXT;
