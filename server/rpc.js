import { withTransaction } from './db.js';
import { campaignsTouchedBy, lockCampaigns, lockCampaignsTouchedBy } from './campaignLock.js';
import { assertCanCreateCampaign, loadCampaignAccess } from './campaignRoles.js';
import { invalidateAccessContextCache } from './data.js';
import { HttpError } from './http.js';
import { changePartyStash } from './partyStash.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireUuid(value, label) {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw new HttpError(400, `${label} must be an id`);
  return value;
}

async function requirePartyAccess(client, user, partyId, gmOnly = false) {
  const access = await loadCampaignAccess(client, user, partyId);
  const allowed = access?.canRead && (!gmOnly || access.isGm);
  if (!allowed) throw new HttpError(403, 'Permission denied');
  return access.campaign;
}

// A fight's writes reach its campaign and, for player characters, their campaigns: lock those
// rows before the fight or any fighter, the order every other campaign write uses (campaignLock.js).
async function lockEncounterCampaigns(client, encounterId) {
  await lockCampaigns(client, await campaignsTouchedBy(client, 'encounters', [{ id: encounterId }]));
}

async function lockCharacterCampaigns(client, characterId) {
  await lockCampaignsTouchedBy(client, 'characters', [{ id: characterId }]);
}

async function requireEncounterAccess(client, user, encounterId, ownerOnly = false) {
  const { rows } = await client.query('SELECT party_id FROM encounters WHERE id = $1', [encounterId]);
  if (!rows[0]) throw new HttpError(404, 'Encounter not found');
  await requirePartyAccess(client, user, rows[0].party_id, ownerOnly);
  return rows[0];
}

export async function executeRpc(user, name, args = {}) {
  const result = await withTransaction(async (client) => {
    if (name === 'test_connection') return { connected: true, database: 'postgresql' };

    if (name === 'join_party_with_character' || name === 'join_party_secure') {
      const inviteCode = args.invite_code_input || args.p_invite_code || args.invite_code;
      const characterId = args.character_id_input || args.p_character_id || args.character_id;
      const { rows: parties } = await client.query('SELECT id FROM parties WHERE upper(invite_code) = upper($1)', [inviteCode]);
      if (!parties[0]) throw new HttpError(404, 'Invalid invite code');
      const { rows: characters } = await client.query('SELECT user_id FROM characters WHERE id = $1', [characterId]);
      if (characters[0]?.user_id !== user.id && user.role !== 'admin') throw new HttpError(403, 'You do not own this character');
      await lockCampaignsTouchedBy(client, 'party_members', [{ party_id: parties[0].id, character_id: characterId }]);
      await client.query(
        `INSERT INTO party_members (party_id, character_id, user_id)
         VALUES ($1, $2, $3) ON CONFLICT (party_id, character_id) DO NOTHING`,
        [parties[0].id, characterId, user.id],
      );
      await client.query('UPDATE characters SET party_id = $1 WHERE id = $2', [parties[0].id, characterId]);
      return parties[0].id;
    }

    if (name === 'preview_party_invite') {
      // Lets the invite page say which campaign the link belongs to before the person commits to anything.
      const inviteCode = String(args.p_invite_code ?? '').trim();
      if (!inviteCode) throw new HttpError(404, 'Invalid invite code');
      const { rows } = await client.query(
        `SELECT p.id, p.name, p.allow_observers, u.username AS gm_name,
                (SELECT role FROM campaign_memberships cm WHERE cm.party_id = p.id AND cm.user_id = $2) AS my_role
           FROM parties p LEFT JOIN users u ON u.id = p.created_by
          WHERE upper(p.invite_code) = upper($1)`,
        [inviteCode, user.id],
      );
      if (!rows[0]) throw new HttpError(404, 'Invalid invite code');
      return { party_id: rows[0].id, name: rows[0].name, gm_name: rows[0].gm_name, my_role: rows[0].my_role, allow_observers: rows[0].allow_observers };
    }

    if (name === 'join_party_as_observer') {
      const inviteCode = String(args.p_invite_code ?? '').trim();
      const { rows: parties } = inviteCode
        ? await client.query('SELECT id, allow_observers FROM parties WHERE upper(invite_code) = upper($1)', [inviteCode])
        : { rows: [] };
      if (!parties[0]) throw new HttpError(404, 'Invalid invite code');
      // Someone who already has a seat keeps it; watching never replaces a stronger role.
      // (Checked first because the owner-protection trigger fires before ON CONFLICT is considered.)
      const { rows: existing } = await client.query(
        'SELECT 1 FROM campaign_memberships WHERE party_id = $1 AND user_id = $2',
        [parties[0].id, user.id],
      );
      if (!existing[0]) {
        if (!parties[0].allow_observers) throw new HttpError(403, 'This campaign does not accept observers.');
        await client.query(
          `INSERT INTO campaign_memberships (party_id, user_id, role)
           VALUES ($1, $2, 'observer') ON CONFLICT (party_id, user_id) DO NOTHING`,
          [parties[0].id, user.id],
        );
      }
      return parties[0].id;
    }

    if (name === 'create_campaign') {
      const campaignName = String(args.p_name ?? '').trim();
      if (!campaignName) throw new HttpError(400, 'The campaign needs a name');
      if (campaignName.length > 120) throw new HttpError(400, 'The campaign name is too long');
      const description = String(args.p_description ?? '').trim();
      const characterIds = [...new Set(Array.isArray(args.p_character_ids) ? args.p_character_ids : [])].map((id) => requireUuid(id, 'p_character_ids'));
      // Anyone can run a campaign; creating one makes you its owner, which is the GM role there.
      await assertCanCreateCampaign(client, user);

      const { rows: characters } = characterIds.length
        ? await client.query('SELECT c.id, c.user_id, c.party_id FROM characters c WHERE c.id = ANY($1::uuid[]) FOR UPDATE', [characterIds])
        : { rows: [] };
      if (characters.length !== characterIds.length) throw new HttpError(404, 'A selected character was not found');
      for (const character of characters) {
        if (character.user_id !== user.id && user.role !== 'admin') throw new HttpError(403, 'You do not own one of the selected characters');
        if (character.party_id) throw new HttpError(409, 'A selected character is already in a party');
      }

      // One transaction: either the campaign and all of its members exist, or nothing does.
      const { rows } = await client.query(
        'INSERT INTO parties (name, description, created_by) VALUES ($1, $2, $3) RETURNING *',
        [campaignName, description, user.id],
      );
      for (const character of characters) {
        await client.query(
          'INSERT INTO party_members (party_id, character_id, user_id) VALUES ($1, $2, $3)',
          [rows[0].id, character.id, character.user_id],
        );
      }
      return rows[0];
    }

    if (name === 'remove_party_member') {
      const partyId = requireUuid(args.p_party_id, 'p_party_id');
      const characterId = requireUuid(args.p_character_id, 'p_character_id');
      const access = await loadCampaignAccess(client, user, partyId);
      if (!access?.canWrite) throw new HttpError(403, 'Permission denied');
      await lockCampaignsTouchedBy(client, 'party_members', [{ party_id: partyId, character_id: characterId }]);
      const { rows: members } = await client.query(
        `SELECT pm.character_id, c.user_id AS owner_id
         FROM party_members pm JOIN characters c ON c.id = pm.character_id
         WHERE pm.party_id = $1 AND pm.character_id = $2 FOR UPDATE OF pm`,
        [partyId, characterId],
      );
      if (!members[0]) throw new HttpError(404, 'That character is not in this party');
      if (!access.isGm && members[0].owner_id !== user.id) throw new HttpError(403, 'Permission denied');
      // Triggers point the character at its next party (or none) and drop a player with no characters left.
      await client.query('DELETE FROM party_members WHERE party_id = $1 AND character_id = $2', [partyId, characterId]);
      return { removed: true };
    }

    if (name === 'transfer_campaign_ownership') {
      const partyId = requireUuid(args.p_party_id, 'p_party_id');
      const newOwnerId = requireUuid(args.p_user_id, 'p_user_id');
      const { rows: parties } = await client.query('SELECT created_by FROM parties WHERE id = $1 FOR UPDATE', [partyId]);
      if (!parties[0]) throw new HttpError(404, 'Campaign not found');
      const previousOwnerId = parties[0].created_by;
      if (previousOwnerId !== user.id && user.role !== 'admin') throw new HttpError(403, 'Only the campaign owner can hand it over');
      if (newOwnerId === previousOwnerId) throw new HttpError(409, 'That person already owns the campaign');
      const { rows: members } = await client.query(
        'SELECT 1 FROM campaign_memberships WHERE party_id = $1 AND user_id = $2 AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = $2 AND NOT u.is_active)',
        [partyId, newOwnerId],
      );
      if (!members[0]) throw new HttpError(409, 'The new owner must be an active member of the campaign');
      // The trigger on parties.created_by gives the new creator the owner role; the previous owner stays on as GM.
      await client.query('UPDATE parties SET created_by = $1 WHERE id = $2', [newOwnerId, partyId]);
      await client.query("UPDATE campaign_memberships SET role = 'gm' WHERE party_id = $1 AND user_id = $2", [partyId, previousOwnerId]);
      return { transferred: true, previousOwnerId, newOwnerId };
    }

    if (name === 'set_table_scene') {
      const partyId = requireUuid(args.p_party_id, 'p_party_id');
      const access = await loadCampaignAccess(client, user, partyId);
      if (!access?.isGm) throw new HttpError(403, 'Only a GM can change the scene');
      const mapId = args.p_map_id === null || args.p_map_id === undefined ? null : requireUuid(args.p_map_id, 'p_map_id');
      if (mapId) {
        const { rows } = await client.query('SELECT 1 FROM party_maps WHERE id = $1 AND party_id = $2', [mapId, partyId]);
        if (!rows[0]) throw new HttpError(404, 'That map does not belong to this campaign');
      }
      const { rows } = await client.query(
        `INSERT INTO party_table_state (party_id, map_id, revision) VALUES ($1, $2, 1)
         ON CONFLICT (party_id) DO UPDATE SET map_id = $2, revision = party_table_state.revision + 1, updated_at = now()
         RETURNING *`,
        [partyId, mapId],
      );
      return rows[0];
    }

    if (name === 'add_table_items') {
      const mapId = requireUuid(args.p_map_id, 'p_map_id');
      const { rows: maps } = await client.query('SELECT party_id FROM party_maps WHERE id = $1', [mapId]);
      if (!maps[0]) throw new HttpError(404, 'Map not found');
      const partyId = maps[0].party_id;
      const access = await loadCampaignAccess(client, user, partyId);
      if (!access?.isGm) throw new HttpError(403, 'Only a GM can add tokens');
      const wanted = Array.isArray(args.p_items) ? args.p_items : [];
      if (wanted.length === 0 || wanted.length > 50) throw new HttpError(400, 'p_items must hold between 1 and 50 tokens');
      const visible = args.p_visible === true;
      const kinds = new Set(['character', 'monster', 'npc', 'prop']);
      const defaultColors = { character: '#4f46e5', monster: '#dc2626', npc: '#059669', prop: '#78716c' };

      const { rows: counts } = await client.query('SELECT count(*)::int AS n FROM table_items WHERE map_id = $1', [mapId]);
      let placed = counts[0].n;
      const created = [];
      for (const entry of wanted) {
        const kind = String(entry?.kind ?? 'prop');
        if (!kinds.has(kind)) throw new HttpError(400, 'Unknown token kind');
        let label = String(entry.label ?? '').trim().slice(0, 80);
        let characterId = null;
        let monsterId = null;
        let imageUrl = entry.image_url ? String(entry.image_url).slice(0, 2000) : null;
        if (kind === 'character') {
          characterId = requireUuid(entry.character_id, 'character_id');
          const { rows: characters } = await client.query(
            `SELECT c.name, c.portrait_url FROM characters c
             WHERE c.id = $1 AND (c.party_id = $2 OR EXISTS (SELECT 1 FROM party_members pm WHERE pm.party_id = $2 AND pm.character_id = c.id))`,
            [characterId, partyId],
          );
          if (!characters[0]) throw new HttpError(404, 'That character is not in this campaign');
          label = label || characters[0].name;
          imageUrl = imageUrl || characters[0].portrait_url || null;
        } else if (kind === 'monster' && entry.monster_id) {
          monsterId = requireUuid(entry.monster_id, 'monster_id');
          const { rows: monsters } = await client.query('SELECT name FROM monsters WHERE id = $1 AND (party_id IS NULL OR party_id = $2)', [monsterId, partyId]);
          if (!monsters[0]) throw new HttpError(404, 'Monster not found');
          label = label || monsters[0].name;
        }
        if (!label) label = kind === 'prop' ? 'Marker' : 'Token';
        // New tokens wait in a tidy row along the top edge until the GM drags them where they belong.
        const column = placed % 10;
        const row = Math.floor(placed / 10);
        placed += 1;
        const size = entry.size === undefined ? 1 : Number(entry.size);
        if (!Number.isFinite(size) || size < 0.25 || size > 12) throw new HttpError(400, 'size must be between 0.25 and 12');
        const color = /^#[0-9a-f]{6}$/i.test(String(entry.color ?? '')) ? entry.color : defaultColors[kind];
        const inserted = await client.query(
          `INSERT INTO table_items (party_id, map_id, kind, label, image_url, character_id, monster_id, x, y, size, color, visible, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           ON CONFLICT (map_id, character_id) WHERE character_id IS NOT NULL DO NOTHING
           RETURNING *`,
          [partyId, mapId, kind, label, imageUrl, characterId, monsterId, Math.min(0.95, 0.05 + column * 0.08), Math.min(0.95, 0.05 + row * 0.08), size, color, visible, user.id],
        );
        if (inserted.rows[0]) created.push(inserted.rows[0]);
      }
      return { items: created };
    }

    if (name === 'set_table_items_visibility') {
      const mapId = requireUuid(args.p_map_id, 'p_map_id');
      const { rows: maps } = await client.query('SELECT party_id FROM party_maps WHERE id = $1', [mapId]);
      if (!maps[0]) throw new HttpError(404, 'Map not found');
      const access = await loadCampaignAccess(client, user, maps[0].party_id);
      if (!access?.isGm) throw new HttpError(403, 'Only a GM can reveal or hide tokens');
      const ids = Array.isArray(args.p_item_ids) ? args.p_item_ids.map((id) => requireUuid(id, 'p_item_ids')) : null;
      const result = await client.query(
        `UPDATE table_items SET visible = $2
         WHERE map_id = $1 AND visible <> $2 AND ($3::uuid[] IS NULL OR id = ANY($3::uuid[]))`,
        [mapId, args.p_visible === true, ids],
      );
      return { changed: result.rowCount };
    }

    if (name === 'ping_table') {
      const mapId = requireUuid(args.p_map_id, 'p_map_id');
      const x = Number(args.p_x);
      const y = Number(args.p_y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new HttpError(400, 'p_x and p_y must be numbers');
      const { rows: maps } = await client.query('SELECT party_id FROM party_maps WHERE id = $1', [mapId]);
      if (!maps[0]) throw new HttpError(404, 'Map not found');
      const partyId = maps[0].party_id;
      const access = await loadCampaignAccess(client, user, partyId);
      if (!access?.canWrite) throw new HttpError(403, 'Permission denied');
      const { rows: recent } = await client.query(
        "SELECT 1 FROM table_pings WHERE user_id = $1 AND created_at > now() - interval '600 milliseconds'",
        [user.id],
      );
      if (recent[0]) throw new HttpError(429, 'Slow down: one ping at a time', 'PING_RATE_LIMITED');
      // Tidy up: this person's earlier pings, and anything nobody could still be looking at.
      await client.query(
        "DELETE FROM table_pings WHERE party_id = $1 AND (user_id = $2 OR created_at < now() - interval '5 minutes')",
        [partyId, user.id],
      );
      const { rows: names } = await client.query('SELECT username FROM users WHERE id = $1', [user.id]);
      // A stable colour per person, so players can tell whose ping it is.
      const hue = parseInt(user.id.replace(/-/g, '').slice(0, 6), 16) % 360;
      const palette = ['#f97316', '#22c55e', '#06b6d4', '#a855f7', '#ec4899', '#eab308', '#3b82f6', '#ef4444'];
      const color = palette[hue % palette.length];
      const { rows } = await client.query(
        `INSERT INTO table_pings (party_id, map_id, user_id, x, y, color, label, focus)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [partyId, mapId, user.id, Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y)), color, String(names[0]?.username ?? '').slice(0, 40), access.isGm && args.p_focus === true],
      );
      return rows[0];
    }

    if (name === 'move_table_item') {
      const itemId = requireUuid(args.p_item_id, 'p_item_id');
      const x = Number(args.p_x);
      const y = Number(args.p_y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new HttpError(400, 'p_x and p_y must be numbers');
      const { rows } = await client.query(
        `SELECT i.*, c.user_id AS character_owner
         FROM table_items i LEFT JOIN characters c ON c.id = i.character_id
         WHERE i.id = $1 FOR UPDATE OF i`,
        [itemId],
      );
      const item = rows[0];
      if (!item) throw new HttpError(404, 'Token not found');
      const access = await loadCampaignAccess(client, user, item.party_id);
      if (!access?.canWrite) throw new HttpError(403, 'Permission denied');
      if (!access.isGm) {
        // Players only ever see revealed tokens, and may only move their own unlocked one.
        if (!item.visible) throw new HttpError(404, 'Token not found');
        if (item.character_owner !== user.id) throw new HttpError(403, 'You can only move your own token');
        if (item.locked) throw new HttpError(403, 'The GM has locked this token');
      }
      const updated = await client.query(
        'UPDATE table_items SET x = $2, y = $3 WHERE id = $1 RETURNING *',
        [itemId, Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))],
      );
      return updated.rows[0];
    }

    if (name === 'leave_campaign') {
      const partyId = requireUuid(args.p_party_id, 'p_party_id');
      const { rows: parties } = await client.query('SELECT created_by FROM parties WHERE id = $1', [partyId]);
      if (!parties[0]) throw new HttpError(404, 'Campaign not found');
      if (parties[0].created_by === user.id) {
        throw new HttpError(409, 'The campaign owner cannot leave. Disband the campaign or hand it over first.', 'OWNER_CANNOT_LEAVE');
      }
      // Leaving moves this person's characters to their next campaign, so that one is locked too.
      const { rows: seats } = await client.query(
        'SELECT party_id, character_id FROM party_members WHERE party_id = $1 AND user_id = $2',
        [partyId, user.id],
      );
      await lockCampaignsTouchedBy(client, 'party_members', [{ party_id: partyId }, ...seats]);
      const { rows: memberships } = await client.query(
        'SELECT role FROM campaign_memberships WHERE party_id = $1 AND user_id = $2 FOR UPDATE',
        [partyId, user.id],
      );
      if (!memberships[0]) throw new HttpError(404, 'You are not a member of this campaign');
      // The player's characters go back to "no party"; the orphan trigger drops a pure player membership,
      // and a GM or observer membership is removed explicitly.
      const released = await client.query(
        `DELETE FROM party_members
         WHERE party_id = $1
           AND (user_id = $2 OR character_id IN (SELECT id FROM characters WHERE user_id = $2))
         RETURNING character_id`,
        [partyId, user.id],
      );
      await client.query('UPDATE characters SET party_id = NULL WHERE party_id = $1 AND user_id = $2', [partyId, user.id]);
      await client.query('DELETE FROM campaign_memberships WHERE party_id = $1 AND user_id = $2', [partyId, user.id]);
      return { left: true, characters: released.rowCount };
    }

    if (name === 'increase_character_max_stat') {
      await lockCharacterCampaigns(client, args.p_character_id);
      const characterId = args.character_id_input;
      const column = args.stat_name === 'hp' ? 'max_hp' : args.stat_name === 'wp' ? 'max_wp' : null;
      if (!column) throw new HttpError(400, 'stat_name must be hp or wp');
      const amount = Number(args.amount_increase || 0);
      const { rows } = await client.query('SELECT user_id FROM characters WHERE id = $1', [characterId]);
      if (rows[0]?.user_id !== user.id && user.role !== 'admin') throw new HttpError(403, 'Permission denied');
      const result = await client.query(`UPDATE characters SET "${column}" = "${column}" + $1 WHERE id = $2 RETURNING *`, [amount, characterId]);
      return result.rows[0] || null;
    }

    if (name === 'spend_solo_survivor_wp') {
      await lockCharacterCampaigns(client, args.p_character_id);
      const characterId = args.p_character_id;
      const { rows } = await client.query(
        `SELECT c.id, c.party_id, c.user_id, c.current_wp, c.heroic_ability,
                solo.enabled AS solo_enabled,
                solo.player_character_id AS solo_player_character_id
         FROM characters c
         LEFT JOIN solo_campaign_states solo ON solo.campaign_id = c.party_id
         WHERE c.id = $1
         FOR UPDATE OF c`,
        [characterId],
      );
      const character = rows[0];
      if (!character) throw new HttpError(404, 'Character not found');
      if (!character.party_id) throw new HttpError(409, 'Sole Survivor requires an active solo campaign');

      const access = await loadCampaignAccess(client, user, character.party_id);
      if (!access?.canWrite || (character.user_id !== user.id && !access.isGm)) {
        throw new HttpError(403, 'Permission denied');
      }
      const heroicAbilities = Array.isArray(character.heroic_ability)
        ? character.heroic_ability.map((ability) => String(ability).trim().toLowerCase())
        : [];
      if (
        !character.solo_enabled
        || character.solo_player_character_id !== character.id
        || !heroicAbilities.includes('sole survivor')
      ) {
        throw new HttpError(409, 'Sole Survivor is not available to this character');
      }

      const spent = await client.query(
        `UPDATE characters
         SET current_wp = current_wp - 3
         WHERE id = $1 AND current_wp >= 3
         RETURNING current_wp`,
        [character.id],
      );
      if (!spent.rows[0]) throw new HttpError(409, 'Sole Survivor requires 3 WP');

      await client.query(
        `UPDATE encounter_combatants AS combatant
         SET current_wp = $1
         FROM encounters AS encounter
         WHERE combatant.encounter_id = encounter.id
           AND encounter.status = 'active'
           AND combatant.character_id = $2`,
        [spent.rows[0].current_wp, character.id],
      );
      return { current_wp: Number(spent.rows[0].current_wp), spent_wp: 3 };
    }

    if (name === 'duplicate_encounter_with_combatants') {
      await lockEncounterCampaigns(client, args.p_encounter_id);
      await requireEncounterAccess(client, user, args.p_encounter_id, true);
      const { rows } = await client.query('SELECT * FROM encounters WHERE id = $1', [args.p_encounter_id]);
      const original = rows[0];
      const inserted = await client.query(
        `INSERT INTO encounters (party_id, name, description, status, current_round, log)
         VALUES ($1, $2, $3, 'planning', 0, '[]'::jsonb) RETURNING *`,
        [original.party_id, args.p_new_name, original.description],
      );
      await client.query(
        `INSERT INTO encounter_combatants (
           encounter_id, character_id, monster_id, is_player_character, display_name,
           current_hp, max_hp, current_wp, max_wp, status_effects, initiative_roll, has_acted
         )
         SELECT $1, character_id, monster_id, is_player_character, display_name,
           max_hp, max_hp, max_wp, max_wp, '[]'::jsonb, NULL, false
         FROM encounter_combatants WHERE encounter_id = $2`,
        [inserted.rows[0].id, original.id],
      );
      return inserted.rows[0];
    }

    if (name === 'add_character_to_encounter') {
      await lockEncounterCampaigns(client, args.p_encounter_id);
      await requireEncounterAccess(client, user, args.p_encounter_id, true);
      const { rows } = await client.query('SELECT * FROM characters WHERE id = $1', [args.p_character_id]);
      if (!rows[0]) throw new HttpError(404, 'Character not found');
      const character = rows[0];
      const result = await client.query(
        `INSERT INTO encounter_combatants (
           encounter_id, character_id, is_player_character, display_name,
           current_hp, max_hp, current_wp, max_wp, initiative_roll
         ) VALUES ($1, $2, true, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [args.p_encounter_id, character.id, character.name, character.current_hp, character.max_hp,
          character.current_wp, character.max_wp, args.p_initiative_roll ?? null],
      );
      return result.rows[0];
    }

    if (name === 'add_monster_to_encounter') {
      await lockEncounterCampaigns(client, args.p_encounter_id);
      const encounter = await requireEncounterAccess(client, user, args.p_encounter_id, true);
      // Shared monsters, or this campaign's own; another campaign's monsters stay out of sight.
      const { rows } = await client.query('SELECT * FROM monsters WHERE id = $1 AND (party_id IS NULL OR party_id = $2)', [args.p_monster_id, encounter.party_id]);
      if (!rows[0]) throw new HttpError(404, 'Monster not found');
      const stats = rows[0].stats || {};
      const maxHp = Number(stats.HP ?? stats.hp ?? 1);
      const maxWp = Number(stats.WP ?? stats.wp ?? 0);
      const result = await client.query(
        `INSERT INTO encounter_combatants (
           encounter_id, monster_id, is_player_character, display_name,
           current_hp, max_hp, current_wp, max_wp, initiative_roll
         ) VALUES ($1, $2, false, $3, $4, $4, $5, $5, $6) RETURNING *`,
        [args.p_encounter_id, rows[0].id, args.p_custom_name || rows[0].name, maxHp, maxWp, args.p_initiative_roll ?? null],
      );
      return result.rows[0];
    }

    if (name === 'append_to_log') {
      await lockEncounterCampaigns(client, args.p_encounter_id);
      await requireEncounterAccess(client, user, args.p_encounter_id);
      await client.query(
        `UPDATE encounters SET log = COALESCE(log, '[]'::jsonb) || jsonb_build_array($1::jsonb) WHERE id = $2`,
        [JSON.stringify(args.p_log_entry), args.p_encounter_id],
      );
      return null;
    }

    if (name === 'advance_encounter_round') {
      await lockEncounterCampaigns(client, args.p_encounter_id);
      await requireEncounterAccess(client, user, args.p_encounter_id, true);
      // One transaction: the next round starts, everybody is ready to act again, and the log gets its round marker.
      const { rows } = await client.query(
        `UPDATE encounters
         SET current_round = current_round + 1,
             log = COALESCE(log, '[]'::jsonb) || jsonb_build_array(
               jsonb_build_object('type', 'round_advanced', 'ts', $2::bigint, 'round', current_round + 1))
         WHERE id = $1 RETURNING current_round`,
        [args.p_encounter_id, Date.now()],
      );
      await client.query(
        `UPDATE encounter_combatants
         SET has_acted = false, completed_initiative_slots = '{}'::integer[]
         WHERE encounter_id = $1`,
        [args.p_encounter_id],
      );
      return { round: rows[0].current_round };
    }

    if (name === 'apply_encounter_damage') {
      await lockEncounterCampaigns(client, args.p_encounter_id);
      const encounterId = requireUuid(args.p_encounter_id, 'p_encounter_id');
      const { rows: encounters } = await client.query('SELECT party_id, current_round FROM encounters WHERE id = $1 FOR UPDATE', [encounterId]);
      if (!encounters[0]) throw new HttpError(404, 'Encounter not found');
      const access = await loadCampaignAccess(client, user, encounters[0].party_id);
      if (!access?.canWrite) throw new HttpError(403, 'Permission denied');

      const entries = Array.isArray(args.p_entries) ? args.p_entries : [];
      if (entries.length === 0 || entries.length > 50) throw new HttpError(400, 'p_entries must hold between 1 and 50 targets');
      const attackerName = String(args.p_attacker_name ?? '').slice(0, 120) || null;
      const attackName = String(args.p_attack_name ?? '').slice(0, 120) || null;
      const baseName = (displayName) => String(displayName).replace(/ \(Act \d+\)$/, '');
      const integer = (value, label, min, max) => {
        const number = Number(value ?? 0);
        if (!Number.isInteger(number) || number < min || number > max) throw new HttpError(400, `${label} must be a whole number between ${min} and ${max}`);
        return number;
      };

      const outcomes = [];
      const seen = new Set();
      for (const entry of entries) {
        const combatantId = requireUuid(entry?.combatant_id, 'combatant_id');
        const raw = integer(entry.damage, 'damage', -1000, 1000);
        const armor = integer(entry.armor, 'armor', 0, 100);
        const ignoreArmor = entry.ignore_armor === true;
        const parried = entry.parried === true;

        const { rows: targets } = await client.query(
          'SELECT * FROM encounter_combatants WHERE id = $1 AND encounter_id = $2 FOR UPDATE',
          [combatantId, encounterId],
        );
        const target = targets[0];
        if (!target) throw new HttpError(404, 'A target is not part of this encounter');
        if (seen.has(target.monster_id ? `${target.monster_id}:${baseName(target.display_name)}` : target.id)) continue;
        seen.add(target.monster_id ? `${target.monster_id}:${baseName(target.display_name)}` : target.id);

        // Damage after the parry and the armor; a negative number is healing and ignores both.
        const healing = raw < 0 ? -raw : 0;
        const absorbed = raw > 0 && !parried && !ignoreArmor ? Math.min(armor, raw) : 0;
        const dealt = raw > 0 && !parried ? raw - absorbed : 0;

        const hpBefore = target.current_hp;
        const hpAfter = Math.min(target.max_hp, Math.max(0, hpBefore - dealt + healing));

        const siblingIds = target.monster_id
          ? (await client.query(
            `SELECT id FROM encounter_combatants
             WHERE encounter_id = $1 AND monster_id = $2
               AND regexp_replace(display_name, ' \\(Act \\d+\\)$', '') = $3
             FOR UPDATE`,
            [encounterId, target.monster_id, baseName(target.display_name)],
          )).rows.map((row) => row.id)
          : [target.id];
        await client.query('UPDATE encounter_combatants SET current_hp = $1 WHERE id = ANY($2::uuid[])', [hpAfter, siblingIds]);

        let dying = false;
        let instantDeath = false;
        let deathFailures = null;
        if (target.character_id) {
          const { rows: characters } = await client.query(
            'SELECT death_rolls_passed, death_rolls_failed FROM characters WHERE id = $1 FOR UPDATE',
            [target.character_id],
          );
          let passed = characters[0]?.death_rolls_passed ?? 0;
          let failed = characters[0]?.death_rolls_failed ?? 0;
          let rallied = null;
          // Dragonbane: damage beyond your remaining HP plus your maximum HP kills outright.
          instantDeath = dealt > 0 && dealt - hpBefore > target.max_hp;
          if (hpAfter > 0 && hpBefore === 0) {
            passed = 0; failed = 0; rallied = false;
          } else if (hpBefore > 0 && hpAfter === 0) {
            dying = true; passed = 0; failed = instantDeath ? 3 : 0; rallied = false;
          } else if (hpBefore === 0 && dealt > 0) {
            dying = true; failed = instantDeath ? 3 : Math.min(3, failed + 1);
          }
          deathFailures = hpAfter === 0 ? failed : null;
          await client.query(
            `UPDATE characters
             SET current_hp = $2, death_rolls_passed = $3, death_rolls_failed = $4,
                 is_rallied = COALESCE($5::boolean, is_rallied)
             WHERE id = $1`,
            [target.character_id, hpAfter, passed, failed, rallied],
          );
        }

        const name = target.monster_id ? baseName(target.display_name) : target.display_name;
        outcomes.push({
          type: 'attack_resolve',
          ts: Date.now(),
          round: encounters[0].current_round,
          attacker: attackerName,
          attackName,
          target: name,
          targetIsPlayer: Boolean(target.character_id),
          damage: dealt - healing,
          raw,
          armor: raw > 0 && !parried && !ignoreArmor ? armor : 0,
          absorbed,
          parried,
          ignoredArmor: ignoreArmor,
          hpBefore,
          hpAfter,
          defeated: Boolean(target.monster_id) && hpAfter === 0 && hpBefore > 0,
          dying,
          instantDeath,
          deathFailures,
        });
      }

      await client.query(
        `UPDATE encounters SET log = COALESCE(log, '[]'::jsonb) || $2::jsonb WHERE id = $1`,
        [encounterId, JSON.stringify(outcomes)],
      );
      return { outcomes };
    }

    if (name === 'finish_encounter') {
      await lockEncounterCampaigns(client, args.p_encounter_id);
      const encounterId = requireUuid(args.p_encounter_id, 'p_encounter_id');
      await requireEncounterAccess(client, user, encounterId, true);
      const { rows } = await client.query(
        `UPDATE encounters
         SET status = 'completed',
             log = COALESCE(log, '[]'::jsonb) || jsonb_build_array(
               jsonb_build_object('type', 'encounter_ended', 'ts', $2::bigint, 'round', current_round))
         WHERE id = $1 RETURNING current_round`,
        [encounterId, Date.now()],
      );
      let cleared = 0;
      if (args.p_clear_conditions === true) {
        const result = await client.query(
          `UPDATE characters
           SET conditions = '{"exhausted":false,"sickly":false,"dazed":false,"angry":false,"scared":false,"disheartened":false}'::jsonb
           WHERE id IN (SELECT character_id FROM encounter_combatants WHERE encounter_id = $1 AND character_id IS NOT NULL)`,
          [encounterId],
        );
        cleared = result.rowCount;
      }
      return { rounds: rows[0].current_round, clearedConditions: cleared };
    }

    if (name === 'roll_initiative_for_combatants') {
      await lockEncounterCampaigns(client, args.p_encounter_id);
      await requireEncounterAccess(client, user, args.p_encounter_id, true);
      const ids = Array.isArray(args.p_combatant_ids) ? args.p_combatant_ids : [];
      const results = [];
      for (const id of ids) {
        const initiative = Math.floor(Math.random() * 10) + 1;
        const { rows } = await client.query(
          `UPDATE encounter_combatants
           SET initiative_roll = $1, initiative_slots = ARRAY[$1]::integer[],
             completed_initiative_slots = '{}'::integer[], has_acted = false
           WHERE id = $2 AND encounter_id = $3 RETURNING *`,
          [initiative, id, args.p_encounter_id],
        );
        if (rows[0]) results.push(rows[0]);
      }
      return results;
    }

    if (name === 'swap_initiative') {
      const { rows: fights } = await client.query('SELECT DISTINCT encounter_id FROM encounter_combatants WHERE id = ANY($1::uuid[])', [[args.id1, args.id2].filter((id) => UUID_PATTERN.test(String(id)))]);
      if (fights.length === 1) await lockEncounterCampaigns(client, fights[0].encounter_id);
      const { rows } = await client.query(
        'SELECT id, encounter_id, initiative_roll, initiative_slots FROM encounter_combatants WHERE id = ANY($1::uuid[])',
        [[args.id1, args.id2]],
      );
      if (rows.length !== 2 || rows[0].encounter_id !== rows[1].encounter_id) throw new HttpError(400, 'Combatants must share an encounter');
      await requireEncounterAccess(client, user, rows[0].encounter_id, true);
      const first = rows.find((row) => row.id === args.id1);
      const second = rows.find((row) => row.id === args.id2);
      await client.query(
        `UPDATE encounter_combatants SET
           initiative_roll = CASE id WHEN $1 THEN $3::integer WHEN $2 THEN $4::integer END,
           initiative_slots = CASE id WHEN $1 THEN $5::integer[] WHEN $2 THEN $6::integer[] END,
           completed_initiative_slots = '{}'::integer[], has_acted = false
         WHERE id = ANY($7::uuid[])`,
        [
          args.id1,
          args.id2,
          second.initiative_roll,
          first.initiative_roll,
          second.initiative_slots?.length ? second.initiative_slots : [second.initiative_roll],
          first.initiative_slots?.length ? first.initiative_slots : [first.initiative_roll],
          [args.id1, args.id2],
        ],
      );
      return null;
    }

    if (name === 'change_party_stash') {
      const partyId = requireUuid(args.p_party_id, 'p_party_id');
      return changePartyStash(client, await loadCampaignAccess(client, user, partyId), partyId, args.p_changes);
    }

    throw new HttpError(404, `Unknown RPC: ${name}`);
  });
  if (name === 'join_party_with_character' || name === 'join_party_secure' || name === 'join_party_as_observer' || name === 'leave_campaign' || name === 'create_campaign' || name === 'remove_party_member' || name === 'transfer_campaign_ownership' || name === 'duplicate_encounter_with_combatants') {
    invalidateAccessContextCache();
  }
  return result;
}
