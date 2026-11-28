// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { campaignsTouchedBy, lockCampaigns, lockCampaignsTouchedBy } from './campaignLock.js';

const CAMPAIGN_A = '00000000-0000-4000-8000-00000000000a';
const CAMPAIGN_B = '00000000-0000-4000-8000-00000000000b';
const ENCOUNTER = '00000000-0000-4000-8000-0000000000e1';
const CHARACTER = '00000000-0000-4000-8000-0000000000c1';

function fakeClient(found = []) {
  const calls = [];
  return {
    calls,
    async query(text, values) {
      calls.push({ text, values });
      return { rows: text.startsWith('SELECT party_id FROM encounters') ? found : [] };
    },
  };
}

describe('campaign locks', () => {
  it('locks each campaign once, in id order, with the lock the revision trigger takes', async () => {
    const client = fakeClient();
    await lockCampaigns(client, [CAMPAIGN_B, CAMPAIGN_A, CAMPAIGN_B, null, 'not-an-id']);
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0].text).toMatch(/ORDER BY id FOR NO KEY UPDATE$/);
    expect(client.calls[0].values).toEqual([[CAMPAIGN_B, CAMPAIGN_A]]);
  });

  it('does nothing without a campaign', async () => {
    const client = fakeClient();
    await lockCampaigns(client, []);
    await lockCampaignsTouchedBy(client, 'messages', [{ party_id: CAMPAIGN_A }]);
    expect(client.calls).toEqual([]);
  });

  it('finds the fight and character campaigns a fighter change reaches', async () => {
    const client = fakeClient([{ party_id: CAMPAIGN_B }]);
    const campaigns = await campaignsTouchedBy(client, 'encounter_combatants', [{ encounter_id: ENCOUNTER, character_id: CHARACTER }]);
    expect(client.calls[0].values).toEqual([[ENCOUNTER], [CHARACTER]]);
    expect(campaigns).toEqual([CAMPAIGN_B]);
  });

  it('includes a row\'s own campaign and the campaign it is moved to', async () => {
    const client = fakeClient([{ party_id: CAMPAIGN_A }]);
    const campaigns = await campaignsTouchedBy(client, 'characters', [{ id: CHARACTER, party_id: CAMPAIGN_A }, { party_id: CAMPAIGN_B }]);
    expect(campaigns.sort()).toEqual([CAMPAIGN_A, CAMPAIGN_B]);
  });

  it('treats a campaign row as its own campaign without a lookup', async () => {
    const client = fakeClient();
    await expect(campaignsTouchedBy(client, 'parties', [{ id: CAMPAIGN_A }])).resolves.toEqual([CAMPAIGN_A]);
    expect(client.calls).toEqual([]);
  });

  it('locks before anything else when a revision table is written', async () => {
    const client = fakeClient([{ party_id: CAMPAIGN_A }]);
    await lockCampaignsTouchedBy(client, 'encounters', [{ id: ENCOUNTER, party_id: CAMPAIGN_A }]);
    expect(client.calls.map((call) => call.text.split(/\s+/).slice(0, 3).join(' '))).toEqual([
      'SELECT party_id FROM',
      'SELECT id FROM',
    ]);
    expect(client.calls[1].values).toEqual([[CAMPAIGN_A]]);
  });
});
