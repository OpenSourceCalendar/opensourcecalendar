-- Blog posts already sent to IndexNow (src/worker/blog/indexnow.ts): one row per post version.
CREATE TABLE blog_pings (
  slug TEXT NOT NULL,
  updated TEXT NOT NULL,
  pinged_at INTEGER NOT NULL,
  PRIMARY KEY (slug, updated)
);
