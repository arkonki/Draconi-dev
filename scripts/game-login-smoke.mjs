/* global fetch, URL */
// Signing in to the game against a running API that has GAME_ORIGIN set. Everything it makes is removed again.
import assert from 'node:assert/strict';
import console from 'node:console';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import process from 'node:process';
import pg from 'pg';

const apiBase = (process.env.GAME_TEST_API || 'http://localhost:8080/api').replace(/\/$/, '');
const databaseUrl = process.env.GAME_TEST_DATABASE_URL;
const adminEmail = process.env.GAME_TEST_EMAIL || 'admin@example.com';
const adminPassword = process.env.GAME_TEST_PASSWORD;
if (!adminPassword || !databaseUrl) throw new Error('Set GAME_TEST_PASSWORD and GAME_TEST_DATABASE_URL.');

const suffix = randomUUID().slice(0, 8);
const password = `Game-${suffix}-123!`;
const emails = ['alice', 'bob'].map((name) => `game-${name}-${suffix}@example.com`);
const database = new pg.Client({ connectionString: databaseUrl });

async function call(method, path, { token, body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${apiBase}${path}`, { method, headers, body: body && JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
const signIn = async (email, pass) => (await call('POST', '/auth/sign-in', { body: { email, password: pass } })).body;
const attempt = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, state: randomBytes(32).toString('base64url'), challenge: createHash('sha256').update(verifier).digest('base64url') };
};
const ask = (token, { state, challenge }, extra) => call('POST', '/game/code', { token, body: { state, challenge, ...extra } });
const redeem = (code, verifier) => call('POST', '/game/identity', { body: { code, verifier } });
const still = (pass) => call('POST', '/game/access', { body: { pass } });
const codeOf = (answer) => new URL(answer.body.redirect).searchParams.get('code');

await database.connect();
try {
  const admin = (await signIn(adminEmail, adminPassword)).session.access_token;
  const people = [];
  for (const [index, email] of emails.entries()) {
    const made = await call('POST', '/auth/sign-up', { token: admin, body: { email, password, options: { data: { username: `game${index}${suffix}` } } } });
    assert.ok(made.status < 300, JSON.stringify(made.body));
    const session = await signIn(email, password);
    people.push({ id: session.user.id, token: session.session.access_token });
  }
  const [alice, bob] = people;
  const access = (person, allowed, token = admin) => call('PUT', `/admin/users/${person.id}/game-access`, { token, body: { allowed } });

  assert.equal((await call('GET', '/game/status')).status, 401);
  let status = (await call('GET', '/game/status', { token: alice.token })).body;
  assert.deepEqual([status.enabled, status.allowed, status.origin], [true, false, null]);
  assert.equal((await ask(alice.token, attempt(), { consent: true })).status, 403);
  assert.equal((await access(alice, true, alice.token)).status, 403);
  assert.equal((await access({ id: randomUUID() }, true)).status, 404);
  assert.equal((await access(alice, true)).status, 200);
  assert.equal((await access(alice, true)).status, 200);

  // The first time asks for consent, later ones do not.
  let a = attempt();
  assert.equal((await ask(alice.token, a)).body.error.code, 'GAME_CONSENT_REQUIRED');
  const first = await ask(alice.token, a, { consent: true });
  assert.equal(first.status, 200);
  status = (await call('GET', '/game/status', { token: alice.token })).body;
  assert.equal(status.consented, true);
  const target = new URL(first.body.redirect);
  assert.equal(target.href.split('?')[0], `${status.origin}/draconi/tagasi`);
  assert.equal(target.searchParams.get('state'), a.state);
  const who = await redeem(codeOf(first), a.verifier);
  assert.equal(who.status, 200);
  const { pass, ...identity } = who.body;
  assert.deepEqual(identity, { id: alice.id, username: `game0${suffix}` });
  assert.equal((await redeem(codeOf(first), a.verifier)).status, 400, 'a code works once');

  // The game asks again with its pass, and hears yes or no.
  assert.deepEqual((await still(pass)).body, { allowed: true });
  assert.deepEqual((await still(randomBytes(32).toString('base64url'))).body, { allowed: false });
  assert.equal((await still('x')).status, 400);
  assert.equal((await database.query('SELECT 1 FROM game_passes WHERE pass_hash = $1', [pass])).rowCount, 0, 'only the hash is kept');
  for (const [change, undo] of [
    ['UPDATE users SET is_active = false WHERE id = $1', 'UPDATE users SET is_active = true WHERE id = $1'],
    ["UPDATE app_sessions SET expires_at = now() - interval '1 second' WHERE user_id = $1", "UPDATE app_sessions SET expires_at = now() + interval '1 day' WHERE user_id = $1"],
  ]) {
    await database.query(change, [alice.id]);
    assert.deepEqual((await still(pass)).body, { allowed: false });
    await database.query(undo, [alice.id]);
    assert.deepEqual((await still(pass)).body, { allowed: true });
  }

  // Signing out here closes the game of that session, and no other's; a code on its way is dead too.
  const second = (await signIn(emails[0], password)).session.access_token;
  const b = attempt();
  const other = (await redeem(codeOf(await ask(second, b)), b.verifier)).body.pass;
  const late = codeOf(await ask(second, b));
  await call('POST', '/auth/sign-out', { token: second });
  assert.deepEqual((await still(other)).body, { allowed: false });
  assert.equal((await redeem(late, b.verifier)).status, 400);
  assert.deepEqual((await still(pass)).body, { allowed: true });

  // A character comes along only when it is one's own, still there and complete.
  const attributes = { STR: 15, CON: 14, AGL: 9, INT: 12, WIL: 13, CHA: 10 };
  const character = async (owner, change = {}) => {
    const row = { name: 'Thora', kin: 'Dwarf', profession: 'Knight', attributes, notes: 'SECRET', ...change };
    return (await database.query(
      `INSERT INTO characters (user_id, name, kin, profession, age, attributes, skill_levels, notes, background, equipment)
       VALUES ($1, $2, $3, $4, 'Adult', $5, '{"Swords": 14}', $6, 'SECRET', '{"equipped": {"weapons": [{"name": "Broadsword"}]}}') RETURNING id`,
      [owner.id, row.name, row.kin, row.profession, row.attributes, row.notes])).rows[0].id;
  };
  const thora = await character(alice);
  const orc = await character(alice, { kin: 'Orc' });
  const foreign = await character(bob);
  assert.equal((await call('GET', '/game/characters')).status, 401);
  const { characters } = (await call('GET', '/game/characters', { token: alice.token })).body;
  assert.deepEqual(characters.map((c) => [c.id, c.problem === null]).sort(), [[thora, true], [orc, false]].sort());
  assert.equal(JSON.stringify(characters).includes('SECRET'), false);
  a = attempt();
  const bring = (id) => ask(alice.token, a, { character: id });
  assert.equal((await bring(foreign)).body.error.code, 'CHARACTER_NOT_FOUND');
  assert.equal((await bring(randomUUID())).status, 404);
  assert.equal((await bring(orc)).body.error.code, 'CHARACTER_NOT_READY');
  assert.equal((await bring('x')).status, 400);
  assert.equal((await bring({ id: thora })).status, 400);
  const sent = await redeem(codeOf(await bring(thora)), a.verifier);
  assert.equal(sent.status, 200);
  assert.deepEqual([sent.body.character.id, sent.body.character.skills, sent.body.character.worn.weapons], [thora, { Swords: 14 }, ['Broadsword']]);
  assert.equal(JSON.stringify(sent.body).includes('SECRET'), false);
  for (const [label, change] of [
    ['made incomplete', "UPDATE characters SET kin = 'Orc' WHERE id = $1"],
    ['given away', `UPDATE characters SET kin = 'Dwarf', user_id = '${bob.id}' WHERE id = $1`],
  ]) {
    const made = codeOf(await bring(thora));
    await database.query(change, [thora]);
    assert.equal((await redeem(made, a.verifier)).status, 400, label);
    await database.query("UPDATE characters SET kin = 'Dwarf', user_id = $2 WHERE id = $1", [thora, alice.id]);
  }
  const lost = codeOf(await bring(thora));
  await database.query('DELETE FROM characters WHERE id = $1', [thora]);
  assert.equal((await redeem(lost, a.verifier)).status, 400, 'deleted');

  // A wrong verifier spends the code; a newer code replaces the older one.
  assert.deepEqual((await still(pass)).body, { allowed: false }, 'a newer pass of the same session replaces it');
  a = attempt();
  const latest = (await redeem(codeOf(await ask(alice.token, a)), a.verifier)).body.pass;
  assert.deepEqual((await still(latest)).body, { allowed: true });
  a = attempt();
  let code = codeOf(await ask(alice.token, a));
  assert.equal((await redeem(code, attempt().verifier)).status, 400);
  assert.equal((await redeem(code, a.verifier)).status, 400);
  code = codeOf(await ask(alice.token, a));
  const newer = codeOf(await ask(alice.token, a));
  assert.equal((await redeem(code, a.verifier)).status, 400);
  const race = await Promise.all([redeem(newer, a.verifier), redeem(newer, a.verifier)]);
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 400]);

  const refusedAfter = async (label, change, undo) => {
    const made = codeOf(await ask(alice.token, a));
    await database.query(change, [alice.id]);
    assert.equal((await redeem(made, a.verifier)).status, 400, label);
    if (undo) await database.query(undo, [alice.id]);
  };
  await refusedAfter('expired', "UPDATE game_codes SET expires_at = now() - interval '1 second' WHERE user_id = $1");
  await refusedAfter('closed account', 'UPDATE users SET is_active = false WHERE id = $1', 'UPDATE users SET is_active = true WHERE id = $1');
  await refusedAfter('unconfirmed email', 'UPDATE users SET is_email_verified = false WHERE id = $1', 'UPDATE users SET is_email_verified = true WHERE id = $1');
  code = codeOf(await ask(alice.token, a));
  assert.equal((await access(alice, false)).status, 200);
  assert.equal((await redeem(code, a.verifier)).status, 400, 'access taken away');
  assert.equal((await database.query('SELECT 1 FROM game_passes WHERE user_id = $1', [alice.id])).rowCount, 0);
  assert.deepEqual((await still(latest)).body, { allowed: false });
  // Given back, the old pass stays dead: the person comes through the sign-in anew.
  await access(alice, true);
  assert.deepEqual((await still(latest)).body, { allowed: false });
  await access(alice, false);
  assert.equal((await ask(alice.token, a)).status, 403);
  assert.equal((await ask(bob.token, a, { consent: true })).status, 403);

  const log = await database.query("SELECT action FROM admin_audit_log WHERE target_user_id = $1 AND action LIKE 'user.game%' ORDER BY id", [alice.id]);
  assert.deepEqual(log.rows.map((row) => row.action), ['user.game_access_grant', 'user.game_access_revoke', 'user.game_access_grant', 'user.game_access_revoke']);
  assert.equal((await call('GET', '/admin/users', { token: admin })).body.users.find((u) => u.id === alice.id).game_access, false);

  // The tables are not reachable through the general data endpoint, and expired codes are cleaned up.
  for (const table of ['game_codes', 'game_passes']) {
    assert.ok((await call('POST', '/data/query', { token: admin, body: { table, action: 'select' } })).status >= 400);
  }
  await database.query("INSERT INTO game_codes (code_hash, user_id, session_hash, challenge, expires_at) SELECT $1, $2, token_hash, 'x', now() - interval '30 days' FROM app_sessions WHERE user_id = $2 LIMIT 1", [`old-${suffix}`, bob.id]);
  await call('POST', '/admin/housekeeping/run', { token: admin, body: {} });
  assert.equal((await database.query('SELECT 1 FROM game_codes WHERE code_hash = $1', [`old-${suffix}`])).rowCount, 0);
  console.log('Game sign-in: all checks passed');
} finally {
  await database.query('DELETE FROM users WHERE email = ANY($1::text[])', [emails]);
  await database.query('DELETE FROM admin_audit_log WHERE target_email = ANY($1::text[])', [emails]);
  await database.end();
}
