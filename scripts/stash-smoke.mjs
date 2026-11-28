/* global fetch */
// The party stash under load: several players take from and add to the same piles at once, and every count
// must come out exact (see server/partyStash.js). Also checks who may change the stash and what is refused.
import assert from 'node:assert/strict';
import console from 'node:console';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import process from 'node:process';
import pg from 'pg';

const { Client } = pg;
const apiBase = (process.env.STASH_TEST_API || 'http://localhost:8080/api').replace(/\/$/, '');
const databaseUrl = process.env.STASH_TEST_DATABASE_URL;
const players = Number(process.env.STASH_TEST_PLAYERS || 8);
if (!databaseUrl) throw new Error('Set STASH_TEST_DATABASE_URL for the disposable test data.');

const suffix = randomUUID().slice(0, 8);
const emails = [...Array.from({ length: players + 1 }, (_, index) => `st-${suffix}-${index}@example.com`), `st-${suffix}-outsider@example.com`];
const database = new Client({ connectionString: databaseUrl });

async function post(path, body, token) {
  const response = await fetch(`${apiBase}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: response.status, payload: await response.json().catch(() => ({})) };
}
const query = (token, body) => post('/data/query', body, token);
const stash = (token, partyId, changes) => post('/rpc/change_party_stash', { p_party_id: partyId, p_changes: changes }, token);

async function session(userId) {
  const token = randomBytes(32).toString('base64url');
  await database.query(
    "INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
    [createHash('sha256').update(token).digest('hex'), userId],
  );
  return token;
}

const piles = async (partyId) => (await database.query(
  'SELECT id, name, quantity, stored_in FROM party_inventory WHERE party_id = $1 ORDER BY name, stored_in NULLS FIRST',
  [partyId],
)).rows;

await database.connect();
try {
  const users = [];
  for (const [index, email] of emails.entries()) {
    const { rows } = await database.query(
      'INSERT INTO users (email, username, role) VALUES ($1, $2, $3) RETURNING id',
      [email, email.split('@')[0], index === 0 ? 'dm' : 'player'],
    );
    users.push({ id: rows[0].id, token: await session(rows[0].id) });
  }
  const gm = users[0];
  const team = users.slice(1, players + 1);
  const outsider = users.at(-1);
  const party = (await query(gm.token, { table: 'parties', action: 'insert', payload: { name: `ST Party ${suffix}` } })).payload.data[0];
  for (const player of team) {
    const character = (await query(player.token, {
      table: 'characters', action: 'insert',
      payload: { name: `ST Hero ${suffix}`, max_hp: 10, current_hp: 10, max_wp: 10, current_wp: 10 },
    })).payload.data[0];
    const joined = await post('/rpc/join_party_with_character', { invite_code: party.invite_code, character_id: character.id }, player.token);
    assert.equal(joined.status, 200, `join: ${JSON.stringify(joined.payload)}`);
  }

  const created = await stash(gm.token, party.id, [
    { add: { name: 'Torch', description: 'Burns for an hour', category: 'LIGHT', quantity: 40 } },
    { add: { name: 'Gold', description: 'Gold coins', category: 'CURRENCY', quantity: 100, stackByName: true } },
    { add: { name: 'Cart', category: 'VEHICLE', quantity: 1 } },
  ]);
  assert.equal(created.status, 200, `create piles: ${JSON.stringify(created.payload)}`);
  const start = await piles(party.id);
  const torch = start.find((row) => row.name === 'Torch');
  const cart = start.find((row) => row.name === 'Cart');

  // Who may change the stash, and what is refused.
  assert.equal((await stash(outsider.token, party.id, [{ add: { name: 'Rock', quantity: 1 } }])).status, 403, 'an outsider cannot add');
  assert.equal((await stash(team[0].token, party.id, [{ take: { id: torch.id, quantity: 41 } }])).status, 409, 'cannot take more than is there');
  assert.equal((await stash(team[0].token, party.id, [{ take: { id: torch.id, quantity: 0 } }])).status, 400, 'a quantity must be positive');
  assert.equal((await stash(team[0].token, party.id, [{ add: { name: '  ', quantity: 1 } }])).status, 400, 'an item needs a name');
  assert.equal((await stash(team[0].token, party.id, [{ move: { id: cart.id, quantity: 1, to: cart.id } }])).status, 400, 'nothing loads into itself');
  const halfDone = await stash(team[0].token, party.id, [
    { take: { id: torch.id, quantity: 1 } },
    { take: { id: randomUUID(), quantity: 1 } },
  ]);
  assert.equal(halfDone.status, 409, 'a change that cannot finish is refused');
  assert.equal((await piles(party.id)).find((row) => row.name === 'Torch').quantity, 40, 'and none of it happens');

  // Every player at once: take two torches, pay three gold, put one torch on the cart, and add a rope, each in a
  // separate request so they interleave. The counts must be exact.
  await Promise.all(team.map(async (player) => {
    const results = await Promise.all([
      stash(player.token, party.id, [{ take: { id: torch.id, quantity: 2 } }]),
      stash(player.token, party.id, [{ add: { name: 'gold', description: 'other words', quantity: 3, stackByName: true } }]),
      stash(player.token, party.id, [{ move: { id: torch.id, quantity: 1, to: cart.id } }]),
      stash(player.token, party.id, [{ add: { name: 'Rope', description: '10 m', category: 'GEAR', quantity: 1 } }]),
    ]);
    for (const result of results) assert.equal(result.status, 200, `concurrent change: ${JSON.stringify(result.payload)}`);
  }));

  const end = await piles(party.id);
  const count = (name, storedIn = null) => end.filter((row) => row.name.toLowerCase() === name.toLowerCase() && (row.stored_in ?? null) === storedIn)
    .reduce((total, row) => total + row.quantity, 0);
  const pileCount = (name, storedIn = null) => end.filter((row) => row.name.toLowerCase() === name.toLowerCase() && (row.stored_in ?? null) === storedIn).length;
  const report = {
    players,
    torchesInStash: count('Torch'),
    torchesOnCart: count('Torch', cart.id),
    gold: count('Gold'),
    rope: count('Rope'),
    piles: { torchOnCart: pileCount('Torch', cart.id), gold: pileCount('Gold'), rope: pileCount('Rope') },
  };
  console.log(JSON.stringify(report, null, 2));
  assert.equal(report.torchesInStash, 40 - players * 3, 'every torch taken or loaded is gone from the stash');
  assert.equal(report.torchesOnCart, players, 'every loaded torch is on the cart');
  assert.equal(report.gold, 100 + players * 3, 'every coin added is there');
  assert.equal(report.rope, players, 'every rope added is there');
  assert.deepEqual(report.piles, { torchOnCart: 1, gold: 1, rope: 1 }, 'additions join one pile each');

  // Taking "up to" what is left empties a pile without failing.
  const rest = await stash(gm.token, party.id, [{ take: { id: torch.id, quantity: 1000, upTo: true } }]);
  assert.equal(rest.status, 200);
  assert.equal(rest.payload.data.changes[0].quantity, report.torchesInStash, 'it takes what was left');
  assert.equal((await piles(party.id)).some((row) => row.id === torch.id), false, 'an emptied pile is removed');
} finally {
  await database.query('DELETE FROM parties WHERE created_by IN (SELECT id FROM users WHERE email = ANY($1::text[]))', [emails]);
  await database.query('DELETE FROM users WHERE email = ANY($1::text[])', [emails]);
  await database.end();
}
