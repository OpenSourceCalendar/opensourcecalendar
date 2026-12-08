-- Sign-up with email and password: the new account's password hash waits on its confirm link (never the password),
-- and is put on the account only if that link creates it. The link creates it only for the browser that signed up
-- (browser_key_hash: SHA-256 of a secret that browser keeps) or for someone who types that password again.
-- Both are cleared when the link is used or expires.
ALTER TABLE login_links ADD COLUMN password_hash TEXT;
ALTER TABLE login_links ADD COLUMN browser_key_hash TEXT;
