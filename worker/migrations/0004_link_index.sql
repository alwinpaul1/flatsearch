CREATE TABLE IF NOT EXISTS link_index (
  key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS link_index_expires ON link_index (expires);
