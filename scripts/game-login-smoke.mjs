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
  assert.equal(target.origin, status.origin);
  assert.equal(target.searchParams.get('state'), a.state);
  const who = await redeem(codeOf(first), a.verifier);
  assert.equal(who.status, 200);
  assert.deepEqual(who.body, { id: alice.id, username: `game0${suffix}` });
  assert.equal((await redeem(codeOf(first), a.verifier)).status, 400, 'a code works once');

  // A wrong verifier spends the code; a newer code replaces the older one.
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
  assert.equal((await ask(alice.token, a)).status, 403);
  assert.equal((await ask(bob.token, a, { consent: true })).status, 403);

  const log = await database.query("SELECT action FROM admin_audit_log WHERE target_user_id = $1 AND action LIKE 'user.game%' ORDER BY id", [alice.id]);
  assert.deepEqual(log.rows.map((row) => row.action), ['user.game_access_grant', 'user.game_access_revoke']);
  assert.equal((await call('GET', '/admin/users', { token: admin })).body.users.find((u) => u.id === alice.id).game_access, false);

  // The tables are not reachable through the general data endpoint, and expired codes are cleaned up.
  assert.ok((await call('POST', '/data/query', { token: admin, body: { table: 'game_codes', action: 'select' } })).status >= 400);
  await database.query("INSERT INTO game_codes VALUES ($1, $2, 'x', now() - interval '30 days')", [`old-${suffix}`, bob.id]);
  await call('POST', '/admin/housekeeping/run', { token: admin, body: {} });
  assert.equal((await database.query('SELECT 1 FROM game_codes WHERE code_hash = $1', [`old-${suffix}`])).rowCount, 0);
  console.log('Game sign-in: all checks passed');
} finally {
  await database.query('DELETE FROM users WHERE email = ANY($1::text[])', [emails]);
  await database.query('DELETE FROM admin_audit_log WHERE target_email = ANY($1::text[])', [emails]);
  await database.end();
}
