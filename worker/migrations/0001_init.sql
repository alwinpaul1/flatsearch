CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  label TEXT NOT NULL,
  salt TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  created TEXT NOT NULL,
  revoked TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS api_keys_active_label ON api_keys (label) WHERE revoked IS NULL;
CREATE TABLE IF NOT EXISTS ad_seen (
  owner TEXT NOT NULL,
  site TEXT NOT NULL,
  id TEXT NOT NULL,
  first_seen REAL NOT NULL,
  PRIMARY KEY (owner, site, id)
);
CREATE TABLE IF NOT EXISTS ad_status (
  owner TEXT NOT NULL,
  site TEXT NOT NULL,
  id TEXT NOT NULL,
  status TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  updated REAL NOT NULL,
  PRIMARY KEY (owner, site, id)
);
