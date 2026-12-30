import { createHash, randomBytes } from 'node:crypto';
import { audit, requireAdmin } from './adminUsers.js';
import { pool, withTransaction } from './db.js';
import { characterForGame } from './gameCharacter.js';
import { hashToken } from './auth.js';
import { clientAddress, getBearerToken, HttpError } from './http.js';
import { assertDataRateAllowed } from './requestRateLimit.js';

// The narrow door for Misty Vale, the digital game: it learns who somebody is, and the rules of a character when the
// person takes one along (gameCharacter.js), and nothing else. The browser brings
// the game a one-time code, and the game's server exchanges it here for the person's id and username. The code is
// tied to the attempt it was made for (PKCE), so it is of no use to anyone who only sees the address.

const CODE_SECONDS = 60;
const IDENTITY_REQUESTS_PER_MINUTE = 300;
const PASS_REQUESTS_PER_MINUTE = 600;
const RETURN_PATH = '/draconi/tagasi';
const STATE = /^[A-Za-z0-9_-]{20,100}$/;
const SHA256_BASE64URL = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9_-]{43,128}$/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// Only the person's own, whoever is asking: a Game Master sees the others in the campaign, the game does not.
const CHARACTERS = `SELECT c.id, c.name, c.kin, c.profession, c.age, c.attributes, c.max_hp, c.max_wp, c.skill_levels,
    c.trained_skills, c.heroic_ability, c.spells, c.prepared_spells, c.equipment, c.weak_spot, c.memento, s.name AS school_name
  FROM characters c LEFT JOIN magic_schools s ON s.id = c.magic_school WHERE c.user_id = $1`;

const sha256 = (value, encoding = 'hex') => createHash('sha256').update(String(value)).digest(encoding);

/**
 * Where the game lives (GAME_ORIGIN), or null when the connection is off. People are only ever sent back there.
 * It may be a folder of this very site, such as https://draconi.example/mistyvale.
 */
export function gameOrigin(env = process.env) {
  const raw = env.GAME_ORIGIN?.trim();
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    url = null;
  }
  const local = url?.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
  const address = raw.replace(/\/$/, '');
  const folder = url?.pathname.replace(/\/$/, '');
  if (!url || (url.protocol !== 'https:' && !local) || !/^(\/[a-z0-9-]+)*$/.test(folder) || url.origin + folder !== address) {
    throw new Error('GAME_ORIGIN must be an https address such as https://game.example.com or https://example.com/game');
  }
  return address;
}

const ORIGIN = gameOrigin();

function requireGame(origin) {
  if (!origin) throw new HttpError(404, 'The game is not connected to this site.', 'GAME_OFF');
}

export async function gameStatus(user, origin = ORIGIN) {
  if (!origin) return { enabled: false, allowed: false, consented: false, origin: null };
  const { rows } = await pool.query('SELECT consented_at FROM game_access WHERE user_id = $1', [user.id]);
  const allowed = rows.length > 0;
  // Who has no access has no use for the address either.
  return { enabled: true, allowed, consented: Boolean(rows[0]?.consented_at), origin: allowed ? origin : null };
}

/** The person's characters, and for each why it cannot go to the game, or null. */
export async function gameCharacters(user, origin = ORIGIN) {
  requireGame(origin);
  const { rows } = await pool.query(`${CHARACTERS} ORDER BY c.updated_at DESC, c.id LIMIT 200`, [user.id]);
  return {
    characters: rows.map((row) => ({
      id: row.id, name: row.name, kin: row.kin, profession: row.profession, age: row.age, problem: characterForGame(row).problem,
    })),
  };
}

export async function createGameCode(request, user, { state, challenge, consent, character = null } = {}, origin = ORIGIN) {
  requireGame(origin);
  if (!STATE.test(state ?? '') || !SHA256_BASE64URL.test(challenge ?? '')) {
    throw new HttpError(400, 'This sign-in link is not complete. Start again from the game.', 'INVALID_GAME_LINK');
  }
  if (character !== null && (typeof character !== 'string' || !UUID.test(character))) throw new HttpError(400, 'Invalid character id', 'INVALID_CHARACTER');
  const code = randomBytes(32).toString('base64url');
  await withTransaction(async (client) => {
    const { rows } = await client.query('SELECT consented_at FROM game_access WHERE user_id = $1 FOR UPDATE', [user.id]);
    if (!rows[0]) throw new HttpError(403, 'Your account does not have access to the game yet.', 'GAME_ACCESS_REQUIRED');
    if (!rows[0].consented_at) {
      if (consent !== true) throw new HttpError(409, 'Confirm that the game may see your username.', 'GAME_CONSENT_REQUIRED');
      await client.query('UPDATE game_access SET consented_at = now() WHERE user_id = $1', [user.id]);
    }
    if (character) {
      const { rows: [row] } = await client.query(`${CHARACTERS} AND c.id = $2`, [user.id, character]);
      if (!row) throw new HttpError(404, 'This character is not yours or no longer exists.', 'CHARACTER_NOT_FOUND');
      const { problem } = characterForGame(row);
      if (problem) throw new HttpError(422, `This character cannot go to the game. ${problem}`, 'CHARACTER_NOT_READY');
    }
    // One open attempt at a time: a new code replaces the one before it.
    await client.query('DELETE FROM game_codes WHERE user_id = $1', [user.id]);
    await client.query(
      `INSERT INTO game_codes (code_hash, user_id, session_hash, challenge, character_id, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + ($6::integer * interval '1 second'))`,
      [sha256(code), user.id, hashToken(getBearerToken(request)), challenge, character, CODE_SECONDS],
    );
  });
  return { redirect: `${origin}${RETURN_PATH}?${new URLSearchParams({ code, state })}` };
}

/** Called by the game's server. A code is spent by the first try, right or wrong. */
export async function redeemGameCode(request, { code, verifier } = {}, origin = ORIGIN) {
  requireGame(origin);
  assertDataRateAllowed({ id: `game-identity:${clientAddress(request)}` }, Date.now(), IDENTITY_REQUESTS_PER_MINUTE);
  const refused = new HttpError(400, 'The code is not valid.', 'INVALID_CODE');
  if (!SHA256_BASE64URL.test(code ?? '') || !VERIFIER.test(verifier ?? '')) throw refused;
  const { rows: [spent] } = await pool.query(
    'DELETE FROM game_codes WHERE code_hash = $1 RETURNING user_id, session_hash, challenge, character_id, expires_at > now() AS fresh',
    [sha256(code)],
  );
  if (!spent?.fresh || spent.challenge !== sha256(verifier, 'base64url')) throw refused;
  // Asked again here: the account or its access may have been closed since the code was made.
  const { rows: [person] } = await pool.query(
    `SELECT u.id, u.username FROM users u JOIN game_access g ON g.user_id = u.id
     WHERE u.id = $1 AND u.is_active = true AND u.is_email_verified IS NOT FALSE AND g.consented_at IS NOT NULL`,
    [spent.user_id],
  );
  if (!person) throw refused;
  const identity = { id: person.id, username: person.username || 'Adventurer' };
  if (!spent.character_id) return { ...identity, pass: await createPass(person.id, spent.session_hash) };
  // As it stands now. It may have been given away or changed since the code was made.
  const { rows: [row] } = await pool.query(`${CHARACTERS} AND c.id = $2`, [spent.user_id, spent.character_id]);
  const { character } = row ? characterForGame(row) : { character: null };
  if (!character) throw refused;
  return { ...identity, pass: await createPass(person.id, spent.session_hash), character };
}

/**
 * What the game's server shows when it asks again. It opens nothing here: it only answers yes or no. It belongs to
 * the session the person signed in with, one to a session, and goes with it: whoever signs out here is out there too.
 */
async function createPass(userId, sessionHash) {
  const pass = randomBytes(32).toString('base64url');
  await pool.query(
    `INSERT INTO game_passes (session_hash, user_id, pass_hash) VALUES ($1, $2, $3)
     ON CONFLICT (session_hash) DO UPDATE SET pass_hash = EXCLUDED.pass_hash`,
    [sessionHash, userId, sha256(pass)],
  );
  return pass;
}

/** Called by the game's server while somebody plays: may they still? Signing out or losing the access deletes the pass. */
export async function checkGamePass(request, { pass } = {}, origin = ORIGIN) {
  requireGame(origin);
  assertDataRateAllowed({ id: `game-pass:${clientAddress(request)}` }, Date.now(), PASS_REQUESTS_PER_MINUTE);
  if (!SHA256_BASE64URL.test(pass ?? '')) throw new HttpError(400, 'The pass is not valid.', 'INVALID_PASS');
  const { rows } = await pool.query(
    `SELECT 1 FROM game_passes p JOIN app_sessions s ON s.token_hash = p.session_hash JOIN users u ON u.id = p.user_id
     WHERE p.pass_hash = $1 AND s.expires_at > now() AND u.is_active = true AND u.is_email_verified IS NOT FALSE`,
    [sha256(pass)],
  );
  return { allowed: rows.length > 0 };
}

export async function setGameAccess(actor, id, { allowed } = {}, origin = ORIGIN) {
  requireAdmin(actor);
  requireGame(origin);
  if (typeof allowed !== 'boolean') throw new HttpError(400, 'allowed must be true or false', 'INVALID_ACCESS');
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) throw new HttpError(400, 'Invalid user id', 'INVALID_ID');
  await withTransaction(async (client) => {
    const { rows: [target] } = await client.query('SELECT id, email FROM users WHERE id = $1 FOR UPDATE', [id]);
    if (!target) throw new HttpError(404, 'User not found', 'USER_NOT_FOUND');
    const change = allowed
      ? await client.query('INSERT INTO game_access (user_id, granted_by) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, actor.id])
      : await client.query('DELETE FROM game_access WHERE user_id = $1', [id]);
    if (!allowed) await client.query('DELETE FROM game_codes WHERE user_id = $1', [id]);
    if (change.rowCount) await audit(client, actor, allowed ? 'user.game_access_grant' : 'user.game_access_revoke', target);
  });
  return { allowed };
}
