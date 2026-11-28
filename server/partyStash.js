import { lockCampaigns } from './campaignLock.js';
import { HttpError } from './http.js';

// Changes to a party's stash, worked out from the quantities in the database at that moment rather than from a
// list a browser loaded earlier. All of one request's changes happen together or not at all, and the campaign is
// locked first (see campaignLock.js), so two people taking from or adding to the same pile never overwrite each
// other's counts.
//
//   { take: { id, quantity, upTo } }        take that many from a row; the row goes when nothing is left. Without
//                                            `upTo` there must still be that many, otherwise nothing is changed
//                                            (409 STASH_CHANGED); with it, as many as are left are taken.
//   { add: { name, description, category, quantity, storedIn, stackByName } }
//                                            add to the matching pile in the stash (or on the vehicle `storedIn`),
//                                            or start one. Piles match on name and description; coins (stackByName)
//                                            on name alone.
//   { move: { id, quantity, to } }          move that many onto a vehicle (or back into the stash with `to: null`),
//                                            joining a matching pile there.

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CHANGES = 100;
const MAX_QUANTITY = 1_000_000;

const changed = (message) => new HttpError(409, message, 'STASH_CHANGED');

function uuid(value, label, { nullable = false } = {}) {
  if (nullable && (value === null || value === undefined)) return null;
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw new HttpError(400, `${label} must be an id`);
  return value;
}

function quantity(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > MAX_QUANTITY) {
    throw new HttpError(400, `quantity must be a whole number between 1 and ${MAX_QUANTITY}`);
  }
  return number;
}

function text(value, label, maximum) {
  const result = String(value ?? '').trim();
  if (result.length > maximum) throw new HttpError(400, `${label} is longer than ${maximum} characters`);
  return result;
}

async function lockedRow(client, partyId, id) {
  const { rows } = await client.query(
    'SELECT * FROM party_inventory WHERE id = $1 AND party_id = $2 FOR UPDATE',
    [id, partyId],
  );
  return rows[0] || null;
}

async function findPile(client, partyId, { name, description, storedIn, stackByName, exceptId = null }) {
  const { rows } = await client.query(
    `SELECT * FROM party_inventory
     WHERE party_id = $1
       AND stored_in IS NOT DISTINCT FROM $2::uuid
       AND lower(trim(name)) = lower(trim($3))
       AND ($4::boolean OR COALESCE(description, '') = COALESCE($5, ''))
       AND ($6::uuid IS NULL OR id <> $6::uuid)
     ORDER BY created_at, id
     LIMIT 1
     FOR UPDATE`,
    [partyId, storedIn, name, stackByName, description, exceptId],
  );
  return rows[0] || null;
}

async function assertVehicle(client, partyId, id) {
  if (id === null) return;
  const { rows } = await client.query('SELECT 1 FROM party_inventory WHERE id = $1 AND party_id = $2', [id, partyId]);
  if (!rows[0]) throw changed('That vehicle is no longer in the stash');
}

async function addToPile(client, partyId, pile, amount) {
  if (pile.existing) {
    await client.query('UPDATE party_inventory SET quantity = quantity + $2 WHERE id = $1', [pile.existing.id, amount]);
    return;
  }
  await client.query(
    `INSERT INTO party_inventory (party_id, name, quantity, category, description, stored_in)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [partyId, pile.name, amount, pile.category, pile.description, pile.storedIn],
  );
}

async function takeFrom(client, row, amount) {
  if (row.quantity > amount) {
    await client.query('UPDATE party_inventory SET quantity = quantity - $2 WHERE id = $1', [row.id, amount]);
  } else {
    await client.query('DELETE FROM party_inventory WHERE id = $1', [row.id]);
  }
}

async function applyChange(client, partyId, change) {
  if (change?.take) {
    const id = uuid(change.take.id, 'take.id');
    const wanted = quantity(change.take.quantity);
    const row = await lockedRow(client, partyId, id);
    if (!row) {
      if (change.take.upTo) return { take: id, quantity: 0 };
      throw changed('Something you chose is no longer in the stash');
    }
    if (row.quantity < wanted && !change.take.upTo) {
      throw changed(`Only ${row.quantity} ${row.name} ${row.quantity === 1 ? 'is' : 'are'} left in the stash`);
    }
    const amount = Math.min(wanted, row.quantity);
    await takeFrom(client, row, amount);
    return { take: id, name: row.name, quantity: amount };
  }

  if (change?.add) {
    const name = text(change.add.name, 'name', 200);
    if (!name) throw new HttpError(400, 'An item needs a name');
    const amount = quantity(change.add.quantity);
    const storedIn = uuid(change.add.storedIn, 'add.storedIn', { nullable: true });
    await assertVehicle(client, partyId, storedIn);
    const description = text(change.add.description, 'description', 4000);
    const stackByName = change.add.stackByName === true;
    const existing = await findPile(client, partyId, { name, description, storedIn, stackByName });
    const category = text(change.add.category, 'category', 60) || 'LOOT';
    await addToPile(client, partyId, { existing, name, description, category, storedIn }, amount);
    return { add: name, quantity: amount };
  }

  if (change?.move) {
    const id = uuid(change.move.id, 'move.id');
    const to = uuid(change.move.to, 'move.to', { nullable: true });
    if (to === id) throw new HttpError(400, 'Something cannot be loaded into itself');
    const row = await lockedRow(client, partyId, id);
    if (!row) throw changed('Something you chose is no longer in the stash');
    const amount = Math.min(quantity(change.move.quantity), row.quantity);
    if ((row.stored_in ?? null) === to) return { move: id, quantity: 0 };
    await assertVehicle(client, partyId, to);
    const existing = await findPile(client, partyId, {
      name: row.name, description: row.description, storedIn: to, stackByName: false, exceptId: row.id,
    });
    if (amount === row.quantity && !existing) {
      // The whole pile moves as it is, keeping its id (and anything loaded onto it).
      await client.query('UPDATE party_inventory SET stored_in = $2 WHERE id = $1', [row.id, to]);
    } else {
      await addToPile(client, partyId, {
        existing, name: row.name, description: row.description || '', category: row.category || 'LOOT', storedIn: to,
      }, amount);
      await takeFrom(client, row, amount);
    }
    return { move: id, quantity: amount };
  }

  throw new HttpError(400, 'Each stash change must be a take, an add or a move');
}

/** Runs inside the RPC transaction. */
export async function changePartyStash(client, access, partyId, changes) {
  if (!access?.canWrite) throw new HttpError(403, 'Permission denied');
  if (!Array.isArray(changes) || changes.length === 0 || changes.length > MAX_CHANGES) {
    throw new HttpError(400, `p_changes must hold between 1 and ${MAX_CHANGES} changes`);
  }
  await lockCampaigns(client, [partyId]);
  const results = [];
  for (const change of changes) results.push(await applyChange(client, partyId, change));
  return { changes: results };
}
