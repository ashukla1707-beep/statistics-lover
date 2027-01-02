CREATE TABLE IF NOT EXISTS playback_authorization_cache (
  cache_key TEXT PRIMARY KEY NOT NULL,
  drive_file_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_playback_authorization_cache_expires_at
  ON playback_authorization_cache (expires_at);
