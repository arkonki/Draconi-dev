-- Signing in to Misty Vale, the digital game, with a Draconi account (server/gameLogin.js).
-- An administrator decides who gets in: a row here is the permission, and removing it takes the permission away.
-- consented_at is when the person agreed that the game may see their username and the characters they send there.
CREATE TABLE game_access (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  granted_by uuid REFERENCES users(id) ON DELETE SET NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  consented_at timestamptz
);

-- One-time codes the browser carries to the game. Only the hash is kept, and a code is deleted when it is used.
CREATE TABLE game_codes (
  code_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- The character the person takes along, if any. When it is deleted, the code goes with it.
  character_id uuid REFERENCES characters(id) ON DELETE CASCADE,
  challenge text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX game_codes_user_idx ON game_codes(user_id);
CREATE INDEX game_codes_expiry_idx ON game_codes(expires_at);

-- One for every sign-in in the game. The game's server shows it to ask whether the person may still play. Only the
-- hash is kept, and when the permission is taken away, the passes go with it.
CREATE TABLE game_passes (
  pass_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES game_access(user_id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX game_passes_user_idx ON game_passes(user_id);
CREATE INDEX game_passes_expiry_idx ON game_passes(expires_at);
