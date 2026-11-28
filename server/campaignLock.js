// Why writes lock their campaign first
//
// A write to a campaign's characters, fights, notes or lists bumps the campaign's revision in a
// trigger (`touch_helper_campaign_revision` updates the `parties` row), and a change to a fighter
// also bumps its fight (`touch_combat_revision_from_participant` updates the `encounters` row).
// Those trigger locks came last, after the row being changed, while other requests reached the
// same rows in another order: a player marking their turn held the fighter and waited for the
// campaign, while the GM advancing the round held the fight and the campaign and waited for that
// fighter. PostgreSQL then cancels one of them as a deadlock.
//
// Taking the campaign row before anything else gives every write in a campaign one order. It
// costs no concurrency: the trigger already makes all of them wait for that row in turn. The MCP
// helper has always worked this way (`SELECT ... FROM parties ... FOR UPDATE` first).

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Tables whose writes lock the campaign row in a trigger. Keep this in step with the tables that
 * run `touch_helper_campaign_revision`, and with the tables whose triggers write those tables.
 */
export const CAMPAIGN_REVISION_TABLES = new Set([
  'parties', 'characters', 'encounters', 'encounter_combatants', 'party_members', 'campaign_memberships',
  'notes', 'compendium', 'party_inventory', 'party_tasks', 'random_tables', 'story_ideas', 'time_trackers',
]);

const ids = (values) => [...new Set(values.filter((value) => typeof value === 'string' && UUID_PATTERN.test(value)))];

/** Locks the given campaigns' rows, in id order so that two requests never take them crosswise. */
export async function lockCampaigns(client, campaignIds) {
  const campaigns = ids(campaignIds);
  if (campaigns.length === 0) return;
  // NO KEY UPDATE is what the trigger's own UPDATE takes; it does not hold up rows that only
  // reference the campaign, such as a new chat message.
  await client.query(
    'SELECT id FROM parties WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE',
    [campaigns],
  );
}

/**
 * Every campaign whose revision a write to these rows can bump: the rows' own campaign, the
 * campaign of a fighter's fight, a character's campaign, and the campaigns of the active fights
 * a character is in (their vitals are copied onto the fighter there).
 */
export async function campaignsTouchedBy(client, table, rows) {
  const campaignIds = [];
  const encounterIds = [];
  const characterIds = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (table === 'parties') {
      campaignIds.push(row.id);
      continue;
    }
    campaignIds.push(row.party_id);
    if (table === 'encounters') encounterIds.push(row.id);
    if (table === 'encounter_combatants') encounterIds.push(row.encounter_id);
    if (table === 'characters') characterIds.push(row.id);
    characterIds.push(row.character_id);
  }

  const encounters = ids(encounterIds);
  const characters = ids(characterIds);
  if (encounters.length > 0 || characters.length > 0) {
    const { rows: found } = await client.query(
      `SELECT party_id FROM encounters WHERE id = ANY($1::uuid[])
       UNION
       SELECT combatant_character.party_id
       FROM encounter_combatants AS fighter
       JOIN characters AS combatant_character ON combatant_character.id = fighter.character_id
       WHERE fighter.encounter_id = ANY($1::uuid[]) AND combatant_character.party_id IS NOT NULL
       UNION
       SELECT party_id FROM characters WHERE id = ANY($2::uuid[]) AND party_id IS NOT NULL
       UNION
       SELECT encounter.party_id
       FROM encounter_combatants AS fighter
       JOIN encounters AS encounter ON encounter.id = fighter.encounter_id
       WHERE fighter.character_id = ANY($2::uuid[]) AND encounter.status = 'active'`,
      [encounters, characters],
    );
    for (const row of found) campaignIds.push(row.party_id);
  }
  return ids(campaignIds);
}

/** Locks every campaign a write to `rows` of `table` can reach, before any of those rows. */
export async function lockCampaignsTouchedBy(client, table, rows) {
  if (!CAMPAIGN_REVISION_TABLES.has(table)) return;
  await lockCampaigns(client, await campaignsTouchedBy(client, table, rows));
}
