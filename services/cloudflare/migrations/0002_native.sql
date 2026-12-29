-- A single conditional UPDATE consumes a code and issues its bearer atomically.
CREATE TABLE native_grant (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  sid TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  code TEXT UNIQUE,
  challenge TEXT,
  token TEXT UNIQUE,
  expires INTEGER NOT NULL,
  CHECK ((code IS NULL AND challenge IS NULL AND token IS NOT NULL)
      OR (code IS NOT NULL AND challenge IS NOT NULL AND token IS NULL))
);
CREATE INDEX grant_expiry ON native_grant(expires);
CREATE INDEX grant_session ON native_grant(sid);
CREATE TABLE workspace (
  owner TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  machine TEXT NOT NULL,
  terminal TEXT NOT NULL,
  PRIMARY KEY (owner, id)
);
