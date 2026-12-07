-- First migration. Add new files as NNN_short_name.sql; never edit an applied one.
CREATE TABLE IF NOT EXISTS app_info (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO app_info (key, value) VALUES ('name', '__APP_NAME__') ON CONFLICT (key) DO NOTHING;
