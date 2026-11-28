const mocks = vi.hoisted(() => ({ rpc: vi.fn(), insert: vi.fn() }));

vi.mock('../supabase', () => ({
  supabase: {
    rpc: mocks.rpc,
    from: () => ({ insert: mocks.insert }),
  },
}));

import { addItemsToPartyStash, changePartyStash, StashChangedError } from './partyStash';

describe('party stash changes', () => {
  beforeEach(() => {
    mocks.rpc.mockReset().mockResolvedValue({ data: { changes: [] }, error: null });
    mocks.insert.mockReset().mockResolvedValue({ error: null });
  });

  it('sends all the changes to the server in one request', async () => {
    await changePartyStash('party-1', [
      { take: { id: 'torch', quantity: 2 } },
      { add: { name: 'Gold', quantity: 5, stackByName: true } },
    ]);
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(mocks.rpc).toHaveBeenCalledWith('change_party_stash', {
      p_party_id: 'party-1',
      p_changes: [{ take: { id: 'torch', quantity: 2 } }, { add: { name: 'Gold', quantity: 5, stackByName: true } }],
    });
  });

  it('tells a changed stash apart from other failures', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: null, error: { code: 'STASH_CHANGED', message: 'Only 1 Torch is left in the stash' } });
    await expect(changePartyStash('party-1', [{ take: { id: 'torch', quantity: 2 } }])).rejects.toBeInstanceOf(StashChangedError);
    mocks.rpc.mockResolvedValueOnce({ data: null, error: { code: 'NETWORK_ERROR', message: 'offline' } });
    await expect(changePartyStash('party-1', [{ take: { id: 'torch', quantity: 2 } }])).rejects.not.toBeInstanceOf(StashChangedError);
  });

  it('adds loot as additions the server stacks, and records them', async () => {
    await addItemsToPartyStash('party-1', [
      { name: ' Rope ', quantity: 2, category: 'GEAR', description: '10 m' },
      { name: '', quantity: 1 },
      { name: 'Torch', quantity: 0 },
    ]);
    expect(mocks.rpc).toHaveBeenCalledWith('change_party_stash', {
      p_party_id: 'party-1',
      p_changes: [{ add: { name: 'Rope', quantity: 2, category: 'GEAR', description: '10 m' } }],
    });
    expect(mocks.insert).toHaveBeenCalledWith([expect.objectContaining({ item_name: 'Rope', quantity: 2, to_type: 'party' })]);
  });

  it('changes nothing when there is nothing to add', async () => {
    await addItemsToPartyStash('party-1', [{ name: ' ', quantity: 3 }]);
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });
});
