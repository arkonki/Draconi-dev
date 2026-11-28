import { pool, withTransaction } from './db.js';
import { assertCanCreateCampaign, canCampaignRoleWrite, isCampaignGmRole } from './campaignRoles.js';
import { HttpError } from './http.js';
import { createChangeEventHorizon } from './changeHorizon.js';
import { lockCampaignsTouchedBy } from './campaignLock.js';
import { canEditNote } from '../shared/noteAccess.js';
import { prepareChatMessage } from './chatMessages.js';
import { itemBundle } from '../shared/encumbrance.js';
import { assertUserActionAllowed, assertUserQueryAllowed, assertUserUpdateAllowed, projectUserRow } from './userAccess.js';

const TABLES = new Set([
  'users', 'magic_schools', 'heroic_abilities', 'game_heroic_abilities', 'kin',
  'professions', 'game_skills', 'game_spells', 'game_items', 'monsters', 'bio_data',
  'characters', 'parties', 'party_members', 'campaign_memberships', 'notes', 'messages', 'party_inventory',
  'party_inventory_log', 'party_tasks', 'time_trackers', 'random_tables', 'story_ideas',
  'compendium', 'compendium_templates', 'encounters', 'encounter_combatants',
  'party_maps', 'party_map_pins', 'party_map_drawings', 'party_display_sessions',
  'party_display_slots', 'push_subscriptions', 'user_notification_settings',
  'campaign_events', 'party_table_state', 'table_items', 'table_pings',
]);

const REFERENCE_TABLES = new Set([
  'magic_schools', 'heroic_abilities', 'game_heroic_abilities', 'kin', 'professions',
  'game_skills', 'game_spells', 'game_items', 'bio_data', 'monsters',
]);

// Reference data a campaign can also have its own entries in: custom items and monsters. Rows without a party_id are
// the shared lists everyone reads; rows with one belong to that campaign alone.
const CAMPAIGN_OWNABLE_REFERENCE = new Set(['game_items', 'monsters']);

const PARTY_SCOPED = new Set([
  'messages', 'party_inventory', 'party_inventory_log', 'party_tasks', 'time_trackers',
  'random_tables', 'story_ideas', 'encounters', 'party_maps',
]);

const ACCESS_CONTEXT_TABLES = new Set([
  'parties', 'party_members', 'campaign_memberships', 'characters', 'party_maps',
  'encounters', 'party_display_sessions',
]);

// The columns that decide who owns a row or which campaign it belongs to. An update that leaves all of them alone
// cannot change anyone's access, so the cached access contexts stay valid through it. Keep this list in step with
// log_app_change() in the migrations, which makes the same decision for changes that arrive as notifications.
const ACCESS_COLUMNS = new Set(['user_id', 'party_id', 'created_by', 'role', 'character_id']);

const AUTH_CONTEXT_CACHE_MS = Number(process.env.AUTH_CONTEXT_CACHE_MS || 5_000);
if (!Number.isInteger(AUTH_CONTEXT_CACHE_MS) || AUTH_CONTEXT_CACHE_MS < 0 || AUTH_CONTEXT_CACHE_MS > 60_000) {
  throw new Error('AUTH_CONTEXT_CACHE_MS must be an integer between 0 and 60000');
}

// The most rows one read returns. No screen needs more, and without a ceiling a single request could pull a whole
// table into memory on the server and in the browser. A read that reaches it is logged, so a list that has truly
// outgrown the ceiling is noticed instead of quietly losing rows.
export function maxQueryRows(env = process.env) {
  const raw = env.DATA_QUERY_MAX_ROWS;
  if (raw === undefined || raw === '') return 5_000;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 1_000_000) {
    throw new Error('DATA_QUERY_MAX_ROWS must be an integer between 1 and 1000000');
  }
  return value;
}

const MAX_QUERY_ROWS = maxQueryRows();

/** The limit a read runs with: what was asked for, never more than the ceiling. */
export function boundedQueryLimit(requested, maximum = MAX_QUERY_ROWS) {
  const asked = Number(requested);
  if (requested === undefined || requested === null || !Number.isFinite(asked)) return maximum;
  return Math.min(Math.max(0, Math.trunc(asked)), maximum);
}

const accessContextCache = new Map();
let accessContextGeneration = 0;
const accessContextMetrics = {
  hits: 0,
  misses: 0,
  coalesced: 0,
  loads: 0,
  invalidations: 0,
};

const columnCache = new Map();

export function clearDataSchemaCache() {
  columnCache.clear();
}

function assertTable(table) {
  if (!TABLES.has(table)) throw new HttpError(400, `Unknown table: ${table}`);
}

async function columnsFor(table, client = pool) {
  if (columnCache.has(table)) return columnCache.get(table);
  const { rows } = await client.query(
    `SELECT column_name, data_type, udt_name
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1`,
    [table],
  );
  const map = new Map(rows.map((row) => [row.column_name, row]));
  if (map.size === 0) throw new HttpError(400, `Table is not initialized: ${table}`);
  columnCache.set(table, map);
  return map;
}

function aliasesFor(table, value) {
  const result = { ...value };
  if (table === 'users' && 'last_login' in result) {
    result.last_login_at = result.last_login;
    delete result.last_login;
  }
  if (table === 'monsters' && 'effectsSummary' in result) {
    result.effects_summary = result.effectsSummary;
    delete result.effectsSummary;
  }
  return result;
}

const NUMERIC_OUTPUT_FIELDS = new Map([
  ['party_maps', ['grid_opacity', 'grid_offset_x', 'grid_offset_y', 'grid_rotation', 'scale_px_per_square', 'scale_metres_per_square']],
  ['party_map_pins', ['x', 'y']],
  ['party_map_drawings', ['thickness']],
  ['table_items', ['x', 'y', 'size']],
  ['table_pings', ['x', 'y']],
]);

export function normalizeNumericOutput(table, row) {
  if (!row) return row;
  const fields = NUMERIC_OUTPUT_FIELDS.get(table);
  if (!fields) return row;

  const normalized = { ...row };
  for (const field of fields) {
    if (normalized[field] === null || normalized[field] === undefined) continue;
    const value = Number(normalized[field]);
    if (Number.isFinite(value)) normalized[field] = value;
  }
  return normalized;
}

function outwardAliases(table, row) {
  if (!row) return row;
  let aliased = row;
  if (table === 'monsters') aliased = { ...row, effectsSummary: row.effects_summary };
  if (table === 'users') aliased = { ...row, last_login: row.last_login_at };
  return normalizeNumericOutput(table, aliased);
}

function encodeValue(value, column) {
  if (value === undefined) return null;
  if (column.data_type === 'json' || column.data_type === 'jsonb') return JSON.stringify(value);
  return value;
}

async function preparePayload(table, input, client = pool) {
  const columns = await columnsFor(table, client);
  const payload = aliasesFor(table, input || {});
  const prepared = {};
  for (const [key, value] of Object.entries(payload)) {
    const column = columns.get(key);
    if (!column || key === 'id' && (value === undefined || value === null || value === '')) continue;
    prepared[key] = encodeValue(value, column);
  }
  return prepared;
}

function arrayValue(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function contextBase(row) {
  const partyAccessRows = arrayValue(row.party_access);
  return {
    ownedPartyIds: new Set(partyAccessRows.filter((party) => party.owned).map((party) => party.party_id)),
    partyIds: new Set(partyAccessRows.map((party) => party.party_id)),
    partyRoles: new Map(partyAccessRows.map((party) => [party.party_id, party.role])),
    characterIds: new Set(arrayValue(row.character_ids)),
    mapParty: new Map(arrayValue(row.maps).map((map) => [map.id, map.party_id])),
    encounterParty: new Map(arrayValue(row.encounters).map((encounter) => [encounter.id, encounter.party_id])),
    sessionParty: new Map(arrayValue(row.sessions).map((session) => [session.id, session.party_id])),
  };
}

export function materializeAccessContext(user, row) {
  return {
    user,
    admin: user.role === 'admin',
    ...contextBase(row),
  };
}

async function loadAccessContext(userId, client) {
  accessContextMetrics.loads += 1;
  const { rows } = await client.query(
    `WITH party_access AS MATERIALIZED (
       SELECT p.id AS party_id, 'owner'::text AS role, true AS owned
       FROM parties p
       WHERE p.created_by = $1
       UNION ALL
       SELECT cm.party_id, cm.role, false AS owned
       FROM campaign_memberships cm
       JOIN parties p ON p.id = cm.party_id
       WHERE cm.user_id = $1 AND p.created_by <> $1
     )
     SELECT
       COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'party_id', party_id,
           'role', role,
           'owned', owned
         ) ORDER BY party_id)
         FROM party_access
       ), '[]'::jsonb) AS party_access,
       COALESCE((
         SELECT array_agg(c.id ORDER BY c.id) FROM characters c WHERE c.user_id = $1
       ), '{}'::uuid[]) AS character_ids,
       COALESCE((
         SELECT jsonb_agg(jsonb_build_object('id', m.id, 'party_id', m.party_id) ORDER BY m.id)
         FROM party_maps m JOIN party_access pa ON pa.party_id = m.party_id
       ), '[]'::jsonb) AS maps,
       COALESCE((
         SELECT jsonb_agg(jsonb_build_object('id', e.id, 'party_id', e.party_id) ORDER BY e.id)
         FROM encounters e JOIN party_access pa ON pa.party_id = e.party_id
       ), '[]'::jsonb) AS encounters,
       COALESCE((
         SELECT jsonb_agg(jsonb_build_object('id', s.id, 'party_id', s.party_id) ORDER BY s.id)
         FROM party_display_sessions s JOIN party_access pa ON pa.party_id = s.party_id
       ), '[]'::jsonb) AS sessions`,
    [userId],
  );
  return contextBase(rows[0] || {});
}

async function accessContext(user, client = pool) {
  if (client !== pool || AUTH_CONTEXT_CACHE_MS === 0) {
    return { user, admin: user.role === 'admin', ...await loadAccessContext(user.id, client) };
  }

  const now = Date.now();
  const cached = accessContextCache.get(user.id);
  if (cached?.value && cached.expiresAt > now) {
    accessContextMetrics.hits += 1;
    return { user, admin: user.role === 'admin', ...cached.value };
  }
  if (cached?.promise) {
    accessContextMetrics.hits += 1;
    accessContextMetrics.coalesced += 1;
    return { user, admin: user.role === 'admin', ...await cached.promise };
  }

  accessContextMetrics.misses += 1;
  const generation = accessContextGeneration;
  const promise = loadAccessContext(user.id, pool);
  accessContextCache.set(user.id, { promise, expiresAt: 0 });
  try {
    const value = await promise;
    if (generation === accessContextGeneration && accessContextCache.get(user.id)?.promise === promise) {
      accessContextCache.set(user.id, { value, expiresAt: Date.now() + AUTH_CONTEXT_CACHE_MS });
    }
    return { user, admin: user.role === 'admin', ...value };
  } catch (error) {
    if (accessContextCache.get(user.id)?.promise === promise) accessContextCache.delete(user.id);
    throw error;
  }
}

export function invalidateAccessContextCache(userIds = null) {
  accessContextMetrics.invalidations += 1;
  accessContextGeneration += 1;
  if (!userIds) {
    accessContextCache.clear();
    return;
  }
  for (const userId of userIds) accessContextCache.delete(userId);
}

/**
 * Whether a change to this table can alter someone's access. `affectsAccess` is false only when the change is
 * known to be an update that touched none of the ownership or membership columns, such as hit points lost in
 * a fight; anything unknown counts as a change that matters.
 */
export function changeInvalidatesAccessContext(table, affectsAccess = true) {
  return ACCESS_CONTEXT_TABLES.has(table) && affectsAccess !== false;
}

/** The row as it was before an update: the row after it, with the changed columns put back. */
export function restoreChangeEvent(event) {
  if (event?.event_type !== 'UPDATE' || !event.new_record || !event.old_record) return event;
  return { ...event, old_record: { ...event.new_record, ...event.old_record } };
}

export function authorizationCacheSnapshot() {
  const now = Date.now();
  let activeEntries = 0;
  let pendingEntries = 0;
  for (const entry of accessContextCache.values()) {
    if (entry.promise) pendingEntries += 1;
    if (entry.value && entry.expiresAt > now) activeEntries += 1;
  }
  return {
    ttlMs: AUTH_CONTEXT_CACHE_MS,
    entries: accessContextCache.size,
    activeEntries,
    pendingEntries,
    ...accessContextMetrics,
  };
}

function partyAccess(ctx, partyId) {
  return Boolean(partyId && ctx.partyIds.has(partyId));
}

function partyRole(ctx, partyId) {
  if (ctx.ownedPartyIds.has(partyId)) return 'owner';
  return ctx.partyRoles.get(partyId) || null;
}

function partyGmAccess(ctx, partyId) {
  return ctx.admin || isCampaignGmRole(partyRole(ctx, partyId));
}

function partyWriteAccess(ctx, partyId) {
  return ctx.admin || canCampaignRoleWrite(partyRole(ctx, partyId));
}

export function canRead(table, row, ctx) {
  if (ctx.admin) return true;
  if (CAMPAIGN_OWNABLE_REFERENCE.has(table)) return !row.party_id || partyAccess(ctx, row.party_id);
  if (REFERENCE_TABLES.has(table) || table === 'users') return true;
  if (table === 'campaign_events') {
    return partyAccess(ctx, row.campaign_id)
      && (
        partyGmAccess(ctx, row.campaign_id)
        || ['public', 'players'].includes(row.visibility)
        || (row.visibility === 'assigned' && row.payload?.assignedUserId === ctx.user.id)
      );
  }
  if (table === 'characters') return row.user_id === ctx.user.id || partyAccess(ctx, row.party_id);
  if (table === 'parties') return partyAccess(ctx, row.id);
  if (table === 'party_members') {
    return row.user_id === ctx.user.id || ctx.characterIds.has(row.character_id) || partyAccess(ctx, row.party_id);
  }
  if (table === 'campaign_memberships' || table === 'party_table_state' || table === 'table_pings') return partyAccess(ctx, row.party_id);
  if (table === 'table_items') return partyAccess(ctx, row.party_id) && (row.visible === true || partyGmAccess(ctx, row.party_id));
  if (PARTY_SCOPED.has(table)) return partyAccess(ctx, row.party_id);
  if (table === 'notes') return row.user_id === ctx.user.id || partyAccess(ctx, row.party_id);
  if (table === 'compendium') return row.is_public || row.created_by === ctx.user.id || partyAccess(ctx, row.party_id);
  if (table === 'compendium_templates') return row.is_public || row.created_by === ctx.user.id;
  if (table === 'encounter_combatants') return partyAccess(ctx, ctx.encounterParty.get(row.encounter_id));
  if (table === 'party_map_pins' || table === 'party_map_drawings') return partyAccess(ctx, ctx.mapParty.get(row.map_id));
  if (table === 'party_display_sessions') return partyAccess(ctx, row.party_id);
  if (table === 'party_display_slots') return partyAccess(ctx, ctx.sessionParty.get(row.session_id));
  if (table === 'push_subscriptions' || table === 'user_notification_settings') return row.user_id === ctx.user.id;
  return false;
}

export function canWrite(table, row, ctx, inserting = false) {
  if (ctx.admin) return true;
  // GMs may manage their own campaign's entries, never the shared lists.
  if (CAMPAIGN_OWNABLE_REFERENCE.has(table)) return Boolean(row.party_id) && partyGmAccess(ctx, row.party_id);
  if (REFERENCE_TABLES.has(table) || table === 'users') return table === 'users' && row.id === ctx.user.id;
  if (table === 'characters') {
    if (inserting) return row.user_id === ctx.user.id;
    const canEditOwnCharacter = row.user_id === ctx.user.id
      && (!row.party_id || partyWriteAccess(ctx, row.party_id));
    return canEditOwnCharacter || partyGmAccess(ctx, row.party_id);
  }
  if (table === 'parties') return row.created_by === ctx.user.id;
  if (table === 'campaign_memberships') return ctx.admin || partyRole(ctx, row.party_id) === 'owner';
  // Players move their own token through the move_table_item function, which checks ownership and locks.
  if (table === 'table_items' || table === 'party_table_state') return partyGmAccess(ctx, row.party_id);
  // A map's grid and scale decide how every token is drawn, so only a GM may change or remove a map.
  if (table === 'party_maps') return partyGmAccess(ctx, row.party_id);
  // Pings are made through the ping_table function, which limits how often one person can send them.
  if (table === 'table_pings') return false;
  if (table === 'party_members') {
    if (!partyWriteAccess(ctx, row.party_id)) return false;
    if (inserting) return partyGmAccess(ctx, row.party_id) || ctx.characterIds.has(row.character_id);
    return partyGmAccess(ctx, row.party_id) || ctx.characterIds.has(row.character_id)
      || row.user_id === ctx.user.id;
  }
  if (table === 'messages') {
    return partyWriteAccess(ctx, row.party_id)
      && (row.user_id === ctx.user.id || partyGmAccess(ctx, row.party_id));
  }
  if (PARTY_SCOPED.has(table)) return partyWriteAccess(ctx, row.party_id);
  if (table === 'notes') return canWriteNote(row, ctx);
  if (table === 'compendium') {
    return row.created_by === ctx.user.id && (!row.party_id || partyWriteAccess(ctx, row.party_id));
  }
  if (table === 'compendium_templates') return row.created_by === ctx.user.id;
  if (table === 'encounter_combatants') {
    const partyId = ctx.encounterParty.get(row.encounter_id);
    if (partyGmAccess(ctx, partyId)) return true;
    // Players change only their own characters in a fight; the GM adds, removes and runs everyone else.
    return !inserting && partyWriteAccess(ctx, partyId) && Boolean(row.character_id) && ctx.characterIds.has(row.character_id);
  }
  if (table === 'party_map_pins' || table === 'party_map_drawings') return partyWriteAccess(ctx, ctx.mapParty.get(row.map_id));
  if (table === 'party_display_sessions') return partyGmAccess(ctx, row.party_id);
  if (table === 'party_display_slots') return partyGmAccess(ctx, ctx.sessionParty.get(row.session_id));
  if (table === 'push_subscriptions' || table === 'user_notification_settings') return row.user_id === ctx.user.id;
  return false;
}

export function canWriteNote(row, ctx) {
  return canEditNote(row, { userId: ctx.user.id, campaignRole: partyRole(ctx, row.party_id), isAdmin: ctx.admin });
}

export function validateNoteUpdate(row, prepared, ctx) {
  if (prepared.user_id !== undefined && prepared.user_id !== row.user_id) {
    throw new HttpError(403, 'The original journal author cannot be changed');
  }
  const next = { ...row, ...prepared, user_id: row.user_id };
  if (!canWriteNote(row, ctx) || !canWriteNote(next, ctx)) throw new HttpError(403, 'Permission denied for this journal entry or destination party');
  if (next.party_id && next.character_id) throw new HttpError(400, 'Link a journal entry to either a character or a party, not both');
  if (next.character_id && next.character_id !== row.character_id && !ctx.admin && !ctx.characterIds.has(next.character_id)) {
    throw new HttpError(403, 'Cannot link this journal entry to another user\'s character');
  }
}

function getValues(value, path) {
  if (path.length === 0) return Array.isArray(value) ? value.flatMap((entry) => getValues(entry, [])) : [value];
  if (Array.isArray(value)) return value.flatMap((entry) => getValues(entry, path));
  if (value === null || value === undefined) return [undefined];
  return getValues(value[path[0]], path.slice(1));
}

function parseList(value) {
  if (Array.isArray(value)) return value.map(String);
  return String(value || '').replace(/^\(/, '').replace(/\)$/, '').split(',').map((entry) => entry.trim());
}

function compareOrderValues(left, right) {
  if (left instanceof Date && right instanceof Date) {
    return left.getTime() - right.getTime();
  }
  if (typeof left === 'number' && typeof right === 'number') {
    return left - right;
  }
  if (typeof left === 'boolean' && typeof right === 'boolean') {
    return Number(left) - Number(right);
  }
  return String(left).localeCompare(String(right), undefined, { numeric: true });
}

export function applyOrders(rows, orders = []) {
  if (!orders.length) return rows;
  return [...rows].sort((left, right) => {
    for (const order of orders) {
      const a = getValues(left, order.column.split('.'))[0];
      const b = getValues(right, order.column.split('.'))[0];
      if (a === b) continue;
      if (a === null || a === undefined) return order.nullsLast === false ? -1 : 1;
      if (b === null || b === undefined) return order.nullsLast === false ? 1 : -1;
      const compared = compareOrderValues(a, b);
      if (compared === 0) continue;
      return order.ascending === false ? -compared : compared;
    }
    return 0;
  });
}

function sqlIdentifier(value) {
  if (!/^[a-z_][a-z0-9_]*$/i.test(String(value))) {
    throw new HttpError(400, `Invalid query column: ${value}`);
  }
  return `"${value}"`;
}

function canonicalQueryColumn(table, column) {
  const parts = String(column || '').split('.');
  if (table === 'users' && parts[0] === 'last_login') parts[0] = 'last_login_at';
  if (table === 'monsters' && parts[0] === 'effectsSummary') parts[0] = 'effects_summary';
  return parts;
}

function queryColumnExpression(table, column, columns) {
  const parts = canonicalQueryColumn(table, column);
  const root = parts[0];
  const metadata = columns.get(root);
  if (!metadata) throw new HttpError(400, `Unknown column for ${table}: ${root}`);
  const rootExpression = `t.${sqlIdentifier(root)}`;
  if (parts.length === 1) return { expression: rootExpression, metadata, jsonPath: false };
  if (metadata.data_type !== 'json' && metadata.data_type !== 'jsonb') {
    throw new HttpError(400, `Nested filtering is only supported for JSON columns: ${column}`);
  }
  const path = parts.slice(1);
  path.forEach(sqlIdentifier);
  return {
    expression: `${rootExpression} #>> '{${path.join(',')}}'`,
    metadata: { data_type: 'text', udt_name: 'text' },
    jsonPath: true,
  };
}

function createSqlState() {
  return {
    values: [],
    bind(value, cast = '') {
      this.values.push(value);
      return `$${this.values.length}${cast ? `::${cast}` : ''}`;
    },
  };
}

function uuidArrayPredicate(expression, values, state) {
  return `${expression} = ANY(${state.bind([...values], 'uuid[]')})`;
}

function authorizationSql(table, ctx, state) {
  if (ctx.admin) return 'TRUE';
  const partyIds = [...ctx.partyIds];
  if (CAMPAIGN_OWNABLE_REFERENCE.has(table)) return `(t."party_id" IS NULL OR ${uuidArrayPredicate('t."party_id"', partyIds, state)})`;
  if (REFERENCE_TABLES.has(table) || table === 'users') return 'TRUE';

  if (table === 'campaign_events') {
    const gmPartyIds = partyIds.filter((partyId) => partyGmAccess(ctx, partyId));
    const campaignAccess = uuidArrayPredicate('t."campaign_id"', partyIds, state);
    const gmAccess = uuidArrayPredicate('t."campaign_id"', gmPartyIds, state);
    const assignedUser = state.bind(ctx.user.id, 'uuid');
    return `(${campaignAccess} AND (${gmAccess} OR t."visibility" IN ('public', 'players') OR (t."visibility" = 'assigned' AND t."payload"->>'assignedUserId' = ${assignedUser}::text)))`;
  }
  if (table === 'characters') {
    return `(t."user_id" = ${state.bind(ctx.user.id, 'uuid')} OR ${uuidArrayPredicate('t."party_id"', partyIds, state)})`;
  }
  if (table === 'parties') return uuidArrayPredicate('t."id"', partyIds, state);
  if (table === 'party_members') {
    return `(t."user_id" = ${state.bind(ctx.user.id, 'uuid')} OR ${uuidArrayPredicate('t."character_id"', ctx.characterIds, state)} OR ${uuidArrayPredicate('t."party_id"', partyIds, state)})`;
  }
  if (table === 'table_items') {
    // Players are only ever sent revealed items; a GM sees everything in their campaigns.
    const gmPartyIds = partyIds.filter((partyId) => partyGmAccess(ctx, partyId));
    return `(${uuidArrayPredicate('t."party_id"', partyIds, state)} AND (${uuidArrayPredicate('t."party_id"', gmPartyIds, state)} OR t."visible" = true))`;
  }
  if (table === 'campaign_memberships' || PARTY_SCOPED.has(table) || table === 'party_display_sessions' || table === 'party_table_state' || table === 'table_pings') {
    return uuidArrayPredicate('t."party_id"', partyIds, state);
  }
  if (table === 'notes') {
    return `(t."user_id" = ${state.bind(ctx.user.id, 'uuid')} OR ${uuidArrayPredicate('t."party_id"', partyIds, state)})`;
  }
  if (table === 'compendium') {
    return `(t."is_public" = true OR t."created_by" = ${state.bind(ctx.user.id, 'uuid')} OR ${uuidArrayPredicate('t."party_id"', partyIds, state)})`;
  }
  if (table === 'compendium_templates') {
    return `(t."is_public" = true OR t."created_by" = ${state.bind(ctx.user.id, 'uuid')})`;
  }
  if (table === 'encounter_combatants') {
    return uuidArrayPredicate('t."encounter_id"', ctx.encounterParty.keys(), state);
  }
  if (table === 'party_map_pins' || table === 'party_map_drawings') {
    return uuidArrayPredicate('t."map_id"', ctx.mapParty.keys(), state);
  }
  if (table === 'party_display_slots') {
    return uuidArrayPredicate('t."session_id"', ctx.sessionParty.keys(), state);
  }
  if (table === 'push_subscriptions' || table === 'user_notification_settings') {
    return `t."user_id" = ${state.bind(ctx.user.id, 'uuid')}`;
  }
  return 'FALSE';
}

function inPredicate(expression, metadata, values, state) {
  const list = parseList(values);
  if (metadata.udt_name === 'uuid') return `${expression} = ANY(${state.bind(list, 'uuid[]')})`;
  if (metadata.udt_name === 'int2') return `${expression} = ANY(${state.bind(list, 'smallint[]')})`;
  if (metadata.udt_name === 'int4') return `${expression} = ANY(${state.bind(list, 'integer[]')})`;
  if (metadata.udt_name === 'int8') return `${expression} = ANY(${state.bind(list, 'bigint[]')})`;
  if (metadata.udt_name === 'bool') return `${expression} = ANY(${state.bind(list, 'boolean[]')})`;
  return `${expression}::text = ANY(${state.bind(list, 'text[]')})`;
}

function scalarFilterSql(table, column, operator, value, columns, state) {
  const { expression, metadata } = queryColumnExpression(table, column, columns);
  if (operator === 'eq') {
    return value === null ? `${expression} IS NULL` : `${expression} = ${state.bind(value)}`;
  }
  if (operator === 'gt') return `${expression} > ${state.bind(value)}`;
  if (operator === 'lt') return `${expression} < ${state.bind(value)}`;
  if (operator === 'is') {
    if (value === null || value === 'null') return `${expression} IS NULL`;
    return `${expression} IS NOT DISTINCT FROM ${state.bind(value)}`;
  }
  if (operator === 'in') return inPredicate(expression, metadata, value, state);
  if (operator === 'ilike') return `${expression}::text ILIKE ${state.bind(String(value ?? ''))}`;
  throw new HttpError(400, `Unsupported query operator: ${operator}`);
}

function filterSql(table, filter, columns, state) {
  if (filter.operator === 'match') {
    const entries = Object.entries(filter.value || {});
    if (entries.length === 0) return 'TRUE';
    return entries
      .map(([column, value]) => `(${scalarFilterSql(table, column, 'eq', value, columns, state)})`)
      .join(' AND ');
  }
  if (filter.operator === 'or') {
    const clauses = String(filter.value || '').split(',').filter(Boolean);
    if (clauses.length === 0) return 'FALSE';
    return clauses.map((clause) => {
      const [column, operator, ...rest] = clause.split('.');
      let value = rest.join('.');
      if (operator === 'is' && value === 'null') value = null;
      return `(${scalarFilterSql(table, column, operator, value, columns, state)})`;
    }).join(' OR ');
  }
  if (filter.operator === 'not') {
    const inner = scalarFilterSql(table, filter.column, filter.notOperator, filter.value, columns, state);
    return `NOT COALESCE((${inner}), false)`;
  }
  return scalarFilterSql(table, filter.column, filter.operator, filter.value, columns, state);
}

export function buildAuthorizedSelectQuery(table, ctx, columns, options = {}) {
  const { filters = [], orders = [], limit } = options;
  const state = createSqlState();
  const predicates = [`(${authorizationSql(table, ctx, state)})`];
  for (const filter of filters) predicates.push(`(${filterSql(table, filter, columns, state)})`);

  let text = `SELECT t.* FROM ${sqlIdentifier(table)} AS t WHERE ${predicates.join(' AND ')}`;
  if (orders.length) {
    const orderSql = orders.map((order) => {
      const { expression } = queryColumnExpression(table, order.column, columns);
      const direction = order.ascending === false ? 'DESC' : 'ASC';
      const nulls = order.nullsLast === false ? 'NULLS FIRST' : 'NULLS LAST';
      return `${expression} ${direction} ${nulls}`;
    });
    text += ` ORDER BY ${orderSql.join(', ')}`;
  }
  if (Number.isFinite(limit)) {
    text += ` LIMIT ${state.bind(Math.max(0, Math.trunc(limit)), 'integer')}`;
  }
  return { text, values: state.values };
}

function uniqueRowValues(rows, column) {
  return [...new Set(rows.map((row) => row[column]).filter(Boolean))];
}

async function enrichRows(table, rows, client = pool, ctx = null) {
  if (rows.length === 0) return rows;
  if (table === 'characters') {
    const characterIds = uniqueRowValues(rows, 'id');
    const schoolIds = uniqueRowValues(rows, 'magic_school');
    const [schools, members] = await Promise.all([
      schoolIds.length
        ? client.query('SELECT * FROM magic_schools WHERE id = ANY($1::uuid[])', [schoolIds])
        : { rows: [] },
      client.query(
        'SELECT party_id, character_id FROM party_members WHERE character_id = ANY($1::uuid[])',
        [characterIds],
      ),
    ]);
    const schoolMap = new Map(schools.rows.map((row) => [row.id, row]));
    return rows.map((row) => ({
      ...row,
      magic_school: schoolMap.get(row.magic_school) || null,
      party_members: members.rows.filter((member) => member.character_id === row.id).map(({ party_id }) => ({ party_id })),
    }));
  }
  if (table === 'parties') {
    const partyIds = uniqueRowValues(rows, 'id');
    const [memberResult, membershipResult] = await Promise.all([
      client.query(
      `SELECT pm.*, row_to_json(c) AS characters
       FROM party_members pm JOIN characters c ON c.id = pm.character_id
       WHERE pm.party_id = ANY($1::uuid[])`,
      [partyIds],
      ),
      client.query(
        `SELECT cm.*, jsonb_build_object(
           'id', u.id,
           'username', u.username,
           'first_name', u.first_name,
           'last_name', u.last_name,
           'avatar_url', u.avatar_url
         ) AS users
         FROM campaign_memberships cm
         JOIN users u ON u.id = cm.user_id
         WHERE cm.party_id = ANY($1::uuid[])`,
        [partyIds],
      ),
    ]);
    return rows.map((row) => ({
      ...row,
      campaign_role: ctx?.admin && !ctx.partyRoles.has(row.id) ? 'gm' : partyRole(ctx, row.id),
      members: memberResult.rows.filter((member) => member.party_id === row.id),
      campaign_memberships: membershipResult.rows.filter((member) => member.party_id === row.id),
    }));
  }
  if (table === 'party_members') {
    const [parties, characters] = await Promise.all([
      client.query('SELECT * FROM parties WHERE id = ANY($1::uuid[])', [uniqueRowValues(rows, 'party_id')]),
      client.query('SELECT * FROM characters WHERE id = ANY($1::uuid[])', [uniqueRowValues(rows, 'character_id')]),
    ]);
    const partyMap = new Map(parties.rows.map((row) => [row.id, row]));
    const characterMap = new Map(characters.rows.map((row) => [row.id, row]));
    return rows.map((row) => ({
      ...row,
      parties: partyMap.get(row.party_id) || null,
      characters: characterMap.get(row.character_id) || null,
      character: characterMap.get(row.character_id) || null,
    }));
  }
  if (table === 'campaign_memberships') {
    const users = await client.query(
      `SELECT id, username, first_name, last_name, avatar_url
       FROM users WHERE id = ANY($1::uuid[])`,
      [uniqueRowValues(rows, 'user_id')],
    );
    const userMap = new Map(users.rows.map((row) => [row.id, row]));
    return rows.map((row) => ({ ...row, users: userMap.get(row.user_id) || null }));
  }
  if (table === 'notes') {
    const [characters, parties] = await Promise.all([
      client.query('SELECT id, name FROM characters WHERE id = ANY($1::uuid[])', [uniqueRowValues(rows, 'character_id')]),
      client.query('SELECT id, name FROM parties WHERE id = ANY($1::uuid[])', [uniqueRowValues(rows, 'party_id')]),
    ]);
    const characterMap = new Map(characters.rows.map((row) => [row.id, row]));
    const partyMap = new Map(parties.rows.map((row) => [row.id, row]));
    return rows.map((row) => ({ ...row, character: characterMap.get(row.character_id) || null, party: partyMap.get(row.party_id) || null }));
  }
  if (table === 'game_spells') {
    const { rows: schools } = await client.query(
      'SELECT * FROM magic_schools WHERE id = ANY($1::uuid[])',
      [uniqueRowValues(rows, 'school_id')],
    );
    const map = new Map(schools.map((row) => [row.id, row]));
    return rows.map((row) => ({ ...row, magic_schools: map.get(row.school_id) || null }));
  }
  if (table === 'encounter_combatants') {
    const { rows: characters } = await client.query(
      `SELECT id, user_id, current_hp, max_hp, current_wp, max_wp, heroic_ability,
              attributes, conditions, is_rallied, death_rolls_passed, death_rolls_failed,
              jsonb_build_object('equipped', equipment->'equipped') AS equipment,
              skill_levels, marked_skills
       FROM characters WHERE id = ANY($1::uuid[])`,
      [uniqueRowValues(rows, 'character_id')],
    );
    const map = new Map(characters.map((row) => [row.id, row]));
    return rows.map((row) => ({ ...row, character: map.get(row.character_id) || null }));
  }
  return rows;
}

async function authorizedRows(table, ctx, client = pool, options = {}) {
  if (table === 'users') assertUserQueryAllowed(options, ctx);
  const columns = await columnsFor(table, client);
  const query = buildAuthorizedSelectQuery(table, ctx, columns, options);
  const { rows } = await client.query(query.text, query.values);
  const visible = rows.map((row) => {
    const aliased = outwardAliases(table, row);
    return table === 'users' ? projectUserRow(aliased, ctx) : aliased;
  });
  return options.enrich === false ? visible : enrichRows(table, visible, client, ctx);
}

function applyOwnership(table, payload, user) {
  const row = { ...payload };
  if (table === 'characters') row.user_id = user.id;
  if (table === 'parties') row.created_by = user.id;
  if (table === 'campaign_memberships') row.invited_by = user.id;
  if (table === 'notes' || table === 'messages' || table === 'story_ideas') row.user_id = user.id;
  if (table === 'party_tasks') row.created_by_user_id = user.id;
  if (table === 'compendium' || table === 'compendium_templates' || table === 'monsters') row.created_by = user.id;
  if (table === 'party_map_pins' || table === 'party_map_drawings' || table === 'table_items') row.created_by = user.id;
  if (table === 'push_subscriptions' || table === 'user_notification_settings') row.user_id = user.id;
  return row;
}

const ENCOUNTER_VITAL_FIELDS = ['current_hp', 'max_hp', 'current_wp', 'max_wp'];

async function synchronizeActiveEncounterVitals(table, rows, prepared, client) {
  const fields = ENCOUNTER_VITAL_FIELDS.filter((field) =>
    Object.prototype.hasOwnProperty.call(prepared, field));
  if (fields.length === 0) return;

  const assignments = fields
    .map((field, index) => `"${field}" = $${index + 1}`)
    .join(', ');

  if (table === 'encounter_combatants') {
    for (const row of rows) {
      if (!row.character_id) continue;
      await client.query(
        `UPDATE characters SET ${assignments} WHERE id = $${fields.length + 1}`,
        [...fields.map((field) => row[field]), row.character_id],
      );
    }
    return;
  }

  if (table === 'characters') {
    for (const row of rows) {
      await client.query(
        `UPDATE encounter_combatants AS combatant
         SET ${assignments}
         FROM encounters AS encounter
         WHERE combatant.encounter_id = encounter.id
           AND encounter.status = 'active'
           AND combatant.character_id = $${fields.length + 1}`,
        [...fields.map((field) => row[field]), row.id],
      );
    }
  }
}

// Vital changes touch both `characters` and `encounter_combatants`. Locking them in one fixed
// order (characters, then combatants, each by id) stops concurrent HP/WP edits from deadlocking.
async function lockVitalRows(table, ids, prepared, client) {
  if (!ENCOUNTER_VITAL_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(prepared, field))) return;
  if (table === 'encounter_combatants') {
    await client.query(
      `SELECT id FROM characters
       WHERE id IN (SELECT character_id FROM encounter_combatants WHERE id = ANY($1::uuid[]))
       ORDER BY id FOR UPDATE`,
      [ids],
    );
    await client.query('SELECT id FROM encounter_combatants WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids]);
  } else if (table === 'characters') {
    await client.query('SELECT id FROM characters WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids]);
    await client.query(
      `SELECT combatant.id FROM encounter_combatants AS combatant
       JOIN encounters AS encounter ON encounter.id = combatant.encounter_id
       WHERE encounter.status = 'active' AND combatant.character_id = ANY($1::uuid[])
       ORDER BY combatant.id FOR UPDATE OF combatant`,
      [ids],
    );
  }
}

/** What a player may change on their own character in a fight: turn, initiative, HP, WP and statuses. */
export const PLAYER_COMBATANT_FIELDS = new Set([
  'current_hp', 'current_wp', 'initiative_roll', 'initiative_slots', 'completed_initiative_slots', 'has_acted', 'status_effects',
]);

/** Throws unless every combatant may be changed (or removed) this way by this person. */
export function assertCombatantChange(rows, ctx, action, fields = []) {
  const runsAll = rows.every((row) => partyGmAccess(ctx, ctx.encounterParty.get(row.encounter_id)));
  if (runsAll) return;
  if (action === 'delete') throw new HttpError(403, 'Only the GM can remove someone from a fight');
  const other = fields.find((field) => !PLAYER_COMBATANT_FIELDS.has(field));
  if (other) throw new HttpError(403, `Only the GM can change ${other} in a fight`);
}

export const MAX_MESSAGE_CHARS = 4000;

/** A chat message must say something and stay within what every member's browser is sent. */
/** Item names never carry a count: "Bandages (10)" is saved as "Bandages" with 10 units to a purchase. */
export function normalizeItemListing(prepared) {
  if (typeof prepared.name !== 'string') return prepared;
  const bundle = itemBundle(prepared.name);
  return bundle.size > 1 ? { ...prepared, name: bundle.name, quantity: bundle.size } : prepared;
}

export function assertMessageContent(prepared) {
  if (!('content' in prepared)) return;
  const content = String(prepared.content ?? '');
  if (!content.trim()) throw new HttpError(400, 'A message cannot be empty', 'EMPTY_MESSAGE');
  if (content.length > MAX_MESSAGE_CHARS) throw new HttpError(400, `Keep a message under ${MAX_MESSAGE_CHARS} characters`, 'MESSAGE_TOO_LONG');
}

async function insertOne(table, input, ctx, client, onConflict) {
  // Journal updates must authorize the existing entry and preserve its author.
  if (table === 'notes' && onConflict) throw new HttpError(400, 'Use an explicit journal update instead of upsert');
  let owned = applyOwnership(table, input, ctx.user);
  // Pokes and shares are checked and given their text by the server; plain text may not carry the old tags.
  if (table === 'messages') owned = { ...owned, ...await prepareChatMessage(client, owned) };
  let prepared = await preparePayload(table, owned, client);
  if (table === 'game_items') prepared = normalizeItemListing(prepared);
  if (!canWrite(table, { ...owned, ...prepared }, ctx, true)) throw new HttpError(403, 'Permission denied');
  if (table === 'parties') await assertCanCreateCampaign(client, ctx.user);
  if (table === 'notes') validateNoteUpdate({ ...owned, character_id: null }, prepared, ctx);
  if (table === 'messages') assertMessageContent({ content: '', ...prepared });
  const keys = Object.keys(prepared);
  if (keys.length === 0) throw new HttpError(400, 'No valid fields were supplied');
  const identifiers = keys.map((key) => `"${key}"`).join(', ');
  const placeholders = keys.map((_, index) => `$${index + 1}`).join(', ');
  let conflict = '';
  if (onConflict) {
    const allowed = onConflict.split(',').map((key) => key.trim());
    const columns = await columnsFor(table, client);
    if (!allowed.every((key) => columns.has(key))) throw new HttpError(400, 'Invalid upsert conflict target');
    const updates = keys.filter((key) => !allowed.includes(key)).map((key) => `"${key}" = EXCLUDED."${key}"`);
    conflict = ` ON CONFLICT (${allowed.map((key) => `"${key}"`).join(', ')}) DO ${updates.length ? `UPDATE SET ${updates.join(', ')}` : 'NOTHING'}`;
  }
  const { rows } = await client.query(
    `INSERT INTO "${table}" (${identifiers}) VALUES (${placeholders})${conflict} RETURNING *`,
    keys.map((key) => prepared[key]),
  );
  return outwardAliases(table, rows[0] || null);
}

/** Whether a row was last changed at the moment the client says it last saw it, to the millisecond a browser keeps. */
export function unchangedSince(updatedAt, expected) {
  const seen = expected instanceof Date ? expected.getTime() : Date.parse(String(expected));
  const actual = updatedAt instanceof Date ? updatedAt.getTime() : Date.parse(String(updatedAt));
  return Number.isFinite(seen) && Number.isFinite(actual) && Math.trunc(seen) === Math.trunc(actual);
}

/**
 * Lets a client say "save this only if nobody changed the row since I loaded it". The rows are locked first, so two
 * people saving at once cannot both pass: the second waits, then sees the first one's change and is refused.
 */
async function assertUnchangedSince(table, ids, expected, client) {
  const columns = await columnsFor(table, client);
  if (!columns.has('updated_at')) throw new HttpError(400, `${table} does not record when a row was changed`);
  if (!Number.isFinite(Date.parse(String(expected)))) throw new HttpError(400, 'ifUnchangedSince must be a date and time');
  const { rows } = await client.query(
    `SELECT id, updated_at FROM "${table}" WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
    [ids],
  );
  if (rows.length !== ids.length || rows.some((row) => !unchangedSince(row.updated_at, expected))) {
    throw new HttpError(409, 'This was changed somewhere else since you loaded it.', 'STALE_WRITE');
  }
}

/**
 * A change or removal must say which rows it means. Without a filter it would reach every row the person may
 * touch, so one forgotten `.eq()` in a client could wipe all of someone's notes or characters.
 */
export function assertNarrowedChange(filters) {
  const narrows = (filter) => {
    if (!filter || typeof filter !== 'object') return false;
    if (filter.operator === 'match') return Object.keys(filter.value || {}).length > 0;
    if (filter.operator === 'or') return String(filter.value || '').split(',').some(Boolean);
    return Boolean(filter.column);
  };
  if (!Array.isArray(filters) || !filters.some(narrows)) {
    throw new HttpError(400, 'An update or delete needs at least one filter', 'FILTER_REQUIRED');
  }
}

export async function executeDataQuery(user, request) {
  const { table, action = 'select', filters = [], orders = [], limit, payload, onConflict, ifUnchangedSince } = request;
  assertTable(table);
  if (table === 'notes' && action === 'upsert') throw new HttpError(400, 'Use an explicit journal update instead of upsert');
  if (table === 'users') assertUserActionAllowed(action);
  if (action === 'update' || action === 'delete') assertNarrowedChange(filters);

  if (action === 'select') {
    const ctx = await accessContext(user);
    const bounded = boundedQueryLimit(limit);
    // One row more than the ceiling is asked for, only to tell "exactly the ceiling" from "there was more".
    const capped = bounded === MAX_QUERY_ROWS;
    const rows = await authorizedRows(table, ctx, pool, { filters, orders, limit: capped ? bounded + 1 : bounded });
    if (!capped || rows.length <= bounded) return rows;
    console.warn(JSON.stringify({ level: 'warn', event: 'data_query_truncated', table, maximum: bounded, userId: user.id }));
    return rows.slice(0, bounded);
  }

  // Inserts and deletes always count; an update only when it writes an ownership or membership column.
  let affectsAccess = action !== 'update';

  const result = await withTransaction(async (client) => {
    await client.query(
      `SELECT set_config('draconi.source_user_id', $1, true),
         set_config('draconi.source_client', 'dragonbane-web', true)`,
      [user.id],
    );
    const transactionCtx = await accessContext(user, client);
    if (action === 'insert' || action === 'upsert') {
      const values = Array.isArray(payload) ? payload : [payload];
      await lockCampaignsTouchedBy(client, table, values);
      const inserted = [];
      for (const value of values) inserted.push(await insertOne(table, value, transactionCtx, client, action === 'upsert' ? onConflict : null));
      return inserted.filter(Boolean);
    }

    const candidates = await authorizedRows(table, transactionCtx, client, { filters, enrich: false });
    if (!candidates.every((row) => canWrite(table, row, transactionCtx))) throw new HttpError(403, 'Permission denied');
    const ids = candidates.map((row) => row.id);
    if (ids.length === 0) return [];

    if (table === 'encounter_combatants' && action === 'delete') assertCombatantChange(candidates, transactionCtx, 'delete');
    if (action === 'delete') {
      await lockCampaignsTouchedBy(client, table, candidates);
      const { rows } = await client.query(`DELETE FROM "${table}" WHERE id = ANY($1::uuid[]) RETURNING *`, [ids]);
      return rows.map((row) => outwardAliases(table, row));
    }
    if (action === 'update') {
      let prepared = await preparePayload(table, payload, client);
      if (table === 'game_items') prepared = normalizeItemListing(prepared);
      delete prepared.id;
      if (table === 'users') assertUserUpdateAllowed(Object.keys(prepared));
      if (table === 'encounter_combatants') assertCombatantChange(candidates, transactionCtx, 'update', Object.keys(prepared));
      if (table === 'messages') {
        // Only the words of a plain message can be edited; a poke or share stays what the server made it.
        delete prepared.kind;
        delete prepared.payload;
        if ('content' in prepared && candidates.some((row) => row.kind && row.kind !== 'text')) {
          throw new HttpError(400, 'Only plain messages can be edited', 'INVALID_MESSAGE');
        }
        if ('content' in prepared) await prepareChatMessage(client, { party_id: candidates[0]?.party_id, content: prepared.content });
        assertMessageContent(prepared);
      }
      // A campaign's entry stays in that campaign: a GM cannot move it to another campaign or into the shared list.
      if (CAMPAIGN_OWNABLE_REFERENCE.has(table) && !transactionCtx.admin) delete prepared.party_id;
      if (table === 'notes') {
        for (const row of candidates) validateNoteUpdate(row, prepared, transactionCtx);
        delete prepared.user_id;
      }
      const keys = Object.keys(prepared);
      if (keys.length === 0) return candidates;
      affectsAccess = keys.some((key) => ACCESS_COLUMNS.has(key));
      const assignments = keys.map((key, index) => `"${key}" = $${index + 1}`).join(', ');
      // The campaign first, then the rows: see campaignLock.js. A moved row reaches its new campaign too.
      await lockCampaignsTouchedBy(client, table, [...candidates, prepared]);
      await lockVitalRows(table, ids, prepared, client);
      if (ifUnchangedSince !== undefined && ifUnchangedSince !== null) {
        await assertUnchangedSince(table, ids, ifUnchangedSince, client);
      }
      const { rows } = await client.query(
        `UPDATE "${table}" SET ${assignments} WHERE id = ANY($${keys.length + 1}::uuid[]) RETURNING *`,
        [...keys.map((key) => prepared[key]), ids],
      );
      await synchronizeActiveEncounterVitals(table, rows, prepared, client);
      return rows.map((row) => outwardAliases(table, row));
    }
    throw new HttpError(400, `Unsupported action: ${action}`);
  }, { retryDeadlocks: 2, label: `data:${table}:${action}` });
  if (changeInvalidatesAccessContext(table, affectsAccess)) invalidateAccessContextCache();
  return result;
}

function realtimeTables(bindings) {
  return [...new Set((bindings || []).map((binding) => binding.table).filter((table) => TABLES.has(table)))];
}

export function bindingMatchesChange(binding, event, row) {
  if (binding.table !== event.table_name) return false;
  if (binding.event && binding.event !== '*' && binding.event !== event.event_type) return false;
  if (!binding.filter) return true;
  const separator = '=eq.';
  const separatorIndex = String(binding.filter).indexOf(separator);
  if (separatorIndex === -1) return true;
  const column = String(binding.filter).slice(0, separatorIndex);
  const expected = String(binding.filter).slice(separatorIndex + separator.length);
  return expected === undefined || String(row[column]) === expected;
}

const HORIZON_START_ATTEMPTS = 200;
const HORIZON_START_DELAY_MS = 25;

const advanceChangeEventHorizon = createChangeEventHorizon({
  readLastAllocatedId: async () => {
    const { rows } = await pool.query('SELECT last_value, is_called FROM app_change_events_id_seq');
    return rows[0].is_called ? Number(rows[0].last_value) : 0;
  },
  // Takes a transaction id of its own, newer than every id handed out so far. It is used only when
  // new change events appeared since the last call, so it never uses more ids than the writes do.
  assignTransactionId: async () => {
    const { rows } = await pool.query('SELECT pg_current_xact_id()::text AS xid');
    return BigInt(rows[0].xid);
  },
  // Run after the transaction above has finished, so its own id does not hold the horizon back.
  readOldestRunning: async () => {
    const { rows } = await pool.query('SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS xmin');
    return BigInt(rows[0].xmin);
  },
});

/**
 * The highest change-event id that is safe to read up to: no event at or below it can still be
 * committed. Readers must not move a cursor past it, or a slower transaction's event is skipped.
 */
export async function changeEventHorizon() {
  for (let attempt = 0; attempt < HORIZON_START_ATTEMPTS; attempt += 1) {
    const horizon = await advanceChangeEventHorizon();
    if (horizon.safeId !== null) return horizon;
    await new Promise((resolve) => setTimeout(resolve, HORIZON_START_DELAY_MS));
  }
  throw new HttpError(503, 'Realtime events are not ready yet', 'REALTIME_UNAVAILABLE');
}

export async function readChangeEventBatch(afterId, tables, throughId = null, limit = 250, client = pool) {
  const cursor = Number(afterId);
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new HttpError(400, 'Invalid realtime event cursor');
  const allowedTables = [...new Set((tables || []).filter((table) => TABLES.has(table)))];
  if (allowedTables.length === 0) return { events: [], lastId: cursor, hasMore: false };
  const boundedLimit = Math.min(1_000, Math.max(1, Math.trunc(Number(limit) || 250)));
  const values = [cursor, allowedTables];
  let throughPredicate = '';
  if (throughId !== null && throughId !== undefined) {
    const maximum = Number(throughId);
    if (!Number.isSafeInteger(maximum) || maximum < cursor) {
      throw new HttpError(400, 'Invalid realtime event upper cursor');
    }
    values.push(maximum);
    throughPredicate = ` AND id <= $${values.length}`;
  }
  values.push(boundedLimit);
  const { rows } = await client.query(
    `SELECT * FROM app_change_events
     WHERE id > $1 AND table_name = ANY($2::text[])${throughPredicate}
     ORDER BY id ASC LIMIT $${values.length}`,
    values,
  );
  return {
    events: rows.map(restoreChangeEvent),
    lastId: Number(rows.at(-1)?.id ?? cursor),
    hasMore: rows.length === boundedLimit,
  };
}

export async function authorizeChangeEventBatch(user, events, bindings) {
  const ctx = await accessContext(user);
  const authorized = [];
  let rejectedByAuthorization = 0;
  let rejectedByBinding = 0;
  for (const event of events || []) {
    const row = event.new_record || event.old_record;
    if (!row || !canRead(event.table_name, row, ctx)) {
      rejectedByAuthorization += 1;
      continue;
    }
    if (!(bindings || []).some((binding) => bindingMatchesChange(binding, event, row))) {
      rejectedByBinding += 1;
      continue;
    }
    authorized.push(event);
  }
  return { events: authorized, rejectedByAuthorization, rejectedByBinding };
}

export async function authorizedChangeEvents(user, afterId, bindings) {
  const tables = realtimeTables(bindings);
  const { safeId } = await changeEventHorizon();
  if (afterId === null || afterId === undefined) {
    return { events: [], lastId: safeId };
  }

  const cursor = Number(afterId);
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new HttpError(400, 'Invalid realtime event cursor');
  if (tables.length === 0 || safeId <= cursor) return { events: [], lastId: cursor };

  const batch = await readChangeEventBatch(cursor, tables, safeId);
  const filtered = await authorizeChangeEventBatch(user, batch.events, bindings);
  return { events: filtered.events, lastId: batch.hasMore ? batch.lastId : safeId };
}
