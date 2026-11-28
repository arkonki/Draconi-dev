/* global fetch, WebSocket */
// A fight played by several people at once: players mark their turns and change their HP while the
// GM deals damage, advances rounds and edits the fight. Every request must succeed, PostgreSQL must
// report no deadlocks (see server/campaignLock.js for why they used to happen), and a live
// subscriber must receive every change the fight wrote (see server/changeHorizon.js).
import assert from 'node:assert/strict';
import console from 'node:console';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { clearTimeout, setTimeout } from 'node:timers';
import process from 'node:process';
import { URL } from 'node:url';
import pg from 'pg';

const { Client } = pg;
const apiBase = (process.env.CONCURRENCY_TEST_API || 'http://localhost:8080/api').replace(/\/$/, '');
const databaseUrl = process.env.CONCURRENCY_TEST_DATABASE_URL;
const players = Number(process.env.CONCURRENCY_TEST_PLAYERS || 6);
const seconds = Number(process.env.CONCURRENCY_TEST_SECONDS || 8);

if (!databaseUrl) throw new Error('Set CONCURRENCY_TEST_DATABASE_URL for the disposable test data.');

const suffix = randomUUID().slice(0, 8);
const emails = Array.from({ length: players + 1 }, (_, index) => `cc-${suffix}-${index}@example.com`);
const database = new Client({ connectionString: databaseUrl });
const counts = {};
const failures = {};

async function post(path, body, token, label) {
  const response = await fetch(`${apiBase}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (label) counts[label] = (counts[label] || 0) + 1;
  if (!response.ok) {
    const key = `${label || path}: ${response.status} ${payload?.error?.message || ''}`.trim();
    failures[key] = (failures[key] || 0) + 1;
    if (!label) throw new Error(`${path} returned ${response.status}: ${JSON.stringify(payload)}`);
    return null;
  }
  return payload;
}
const query = async (token, body, label) => (await post('/data/query', body, token, label))?.data;
const rpc = (token, name, args, label) => post(`/rpc/${name}`, args, token, label);

async function session(userId) {
  const token = randomBytes(32).toString('base64url');
  await database.query(
    "INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
    [createHash('sha256').update(token).digest('hex'), userId],
  );
  return token;
}

function waitForMessage(socket, type) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`No ${type} message from the realtime socket`)), 5000);
    const handle = (event) => {
      const message = JSON.parse(String(event.data));
      if (message.type !== type) return;
      clearTimeout(timeout);
      socket.removeEventListener('message', handle);
      resolve(message);
    };
    socket.addEventListener('message', handle);
  });
}

async function listen(token, bindings) {
  const { lastId } = await post('/realtime/events', { afterId: null, bindings }, token);
  const url = new URL(`${apiBase}/realtime/socket`);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('Could not open the realtime socket')), { once: true });
  });
  const received = new Set();
  socket.addEventListener('message', (event) => {
    for (const change of JSON.parse(String(event.data)).events || []) received.add(Number(change.id));
  });
  let reply = waitForMessage(socket, 'authenticated');
  socket.send(JSON.stringify({ type: 'authenticate', accessToken: token }));
  await reply;
  reply = waitForMessage(socket, 'subscribed');
  socket.send(JSON.stringify({ type: 'subscribe', afterId: lastId, bindings }));
  await reply;
  return { socket, received, baseline: lastId };
}

const deadlockCount = async () => Number((await database.query(
  'SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()',
)).rows[0].deadlocks);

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
  const [gm, ...team] = users;
  const [party] = await query(gm.token, { table: 'parties', action: 'insert', payload: { name: `CC Party ${suffix}` } });
  const characters = [];
  for (const player of team) {
    const [character] = await query(player.token, {
      table: 'characters',
      action: 'insert',
      payload: {
        name: `CC Hero ${suffix}`, max_hp: 30, current_hp: 30, max_wp: 10, current_wp: 10,
        attributes: { STR: 12, CON: 12, AGL: 12, INT: 12, WIL: 12, CHA: 12 },
      },
    });
    await rpc(player.token, 'join_party_with_character', { invite_code: party.invite_code, character_id: character.id });
    characters.push(character);
  }
  const [encounter] = await query(gm.token, {
    table: 'encounters', action: 'insert', payload: { party_id: party.id, name: `CC Fight ${suffix}`, status: 'active', current_round: 1 },
  });
  const fighters = [];
  for (const character of characters) {
    const [fighter] = await query(gm.token, {
      table: 'encounter_combatants',
      action: 'insert',
      payload: {
        encounter_id: encounter.id, character_id: character.id, is_player_character: true, display_name: character.name,
        current_hp: 30, max_hp: 30, current_wp: 10, max_wp: 10,
      },
    });
    fighters.push(fighter);
  }

  const listener = await listen(gm.token, ['characters', 'encounters', 'encounter_combatants']
    .map((table) => ({ schema: 'public', table, event: '*' })));
  const deadlocksBefore = await deadlockCount();
  const deadline = Date.now() + seconds * 1000;
  const loop = async (step) => {
    for (let turn = 0; Date.now() < deadline; turn += 1) await step(turn);
  };
  await Promise.all([
    ...team.map((player, index) => loop((turn) => (turn % 2
      ? query(player.token, {
        table: 'encounter_combatants', action: 'update',
        filters: [{ operator: 'eq', column: 'id', value: fighters[index].id }],
        payload: { has_acted: turn % 4 === 1 },
      }, 'player marks turn')
      : query(player.token, {
        table: 'characters', action: 'update',
        filters: [{ operator: 'eq', column: 'id', value: characters[index].id }],
        payload: { current_hp: 20 + (turn % 10) },
      }, 'player changes HP')))),
    loop((turn) => rpc(gm.token, 'apply_encounter_damage', {
      p_encounter_id: encounter.id,
      p_entries: [{ combatant_id: fighters[turn % fighters.length].id, damage: turn % 2 ? 1 : -1, armor: 0 }],
    }, 'GM deals damage')),
    loop(() => rpc(gm.token, 'advance_encounter_round', { p_encounter_id: encounter.id }, 'GM advances round')),
    loop((turn) => query(gm.token, {
      table: 'encounters', action: 'update',
      filters: [{ operator: 'eq', column: 'id', value: encounter.id }],
      payload: { description: `Turn ${turn}` },
    }, 'GM edits fight')),
  ]);
  const deadlocks = (await deadlockCount()) - deadlocksBefore;
  await new Promise((resolve) => setTimeout(resolve, 2000));
  listener.socket.close();
  const { rows: written } = await database.query(
    `SELECT id FROM app_change_events
     WHERE id > $1 AND (
       (table_name = 'characters' AND record_id = ANY($2::uuid[]))
       OR (table_name = 'encounter_combatants' AND record_id = ANY($3::uuid[]))
       OR (table_name = 'encounters' AND record_id = $4))`,
    [listener.baseline, characters.map((row) => row.id), fighters.map((row) => row.id), encounter.id],
  );
  const missed = written.map((row) => Number(row.id)).filter((id) => !listener.received.has(id));

  console.log(JSON.stringify({ players, seconds, requests: counts, deadlocks, failures, changes: written.length, missedChanges: missed.length }, null, 2));
  assert.deepEqual(failures, {}, 'Every request in the fight succeeds');
  assert.equal(deadlocks, 0, 'PostgreSQL reported no deadlocks');
  assert.deepEqual(missed, [], 'The live subscriber received every change the fight wrote');
  for (const label of ['player marks turn', 'player changes HP', 'GM deals damage', 'GM advances round', 'GM edits fight']) {
    assert.ok((counts[label] || 0) >= 5, `${label} ran repeatedly (${counts[label] || 0} times)`);
  }
} finally {
  await database.query('DELETE FROM parties WHERE created_by IN (SELECT id FROM users WHERE email = ANY($1::text[]))', [emails]);
  await database.query('DELETE FROM users WHERE email = ANY($1::text[])', [emails]);
  await database.end();
}
