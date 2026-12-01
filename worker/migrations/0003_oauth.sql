ALTER TABLE api_keys ADD COLUMN invite_id INTEGER;
CREATE TABLE IF NOT EXISTS invites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sha256 TEXT NOT NULL UNIQUE,
  label TEXT,
  max_uses INTEGER,
  uses INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL,
  expires INTEGER,
  revoked INTEGER
);
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  redirect_uris TEXT NOT NULL,
  created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_finishes (
  sha256 TEXT PRIMARY KEY,
  key_id INTEGER NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT '',
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  sha256 TEXT PRIMARY KEY,
  key_id INTEGER NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  sha256 TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  key_id INTEGER NOT NULL,
  client_id TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_tokens_key ON oauth_tokens (key_id);
CREATE INDEX IF NOT EXISTS oauth_tokens_client ON oauth_tokens (client_id);
CREATE INDEX IF NOT EXISTS oauth_tokens_expires ON oauth_tokens (expires);
