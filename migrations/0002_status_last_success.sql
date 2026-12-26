CREATE TABLE IF NOT EXISTS status_last_success (
  component TEXT PRIMARY KEY,
  observed_at INTEGER NOT NULL,
  value_json TEXT NOT NULL
);
