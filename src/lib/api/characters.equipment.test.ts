import type { Equipment } from '../../types/character';

// A stand-in for the server's characters table: reads return the current row, a guarded write is refused
// with STALE_WRITE when the row changed since the version it names.
const server = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  writes: [] as Array<{ equipment: Equipment; ifUnchangedSince: string | null | undefined }>,
  beforeWrite: null as null | (() => void),
}));

vi.mock('../supabase', () => {
  const from = () => {
    const state: { updates?: Record<string, unknown>; since?: string | null } = {};
    const builder = {
      select: () => builder,
      eq: () => builder,
      update: (updates: Record<string, unknown>) => { state.updates = updates; return builder; },
      ifUnchangedSince: (since: string | null | undefined) => { state.since = since; return builder; },
      single: async () => ({ data: structuredClone(server.row), error: null }),
      maybeSingle: async () => {
        const hook = server.beforeWrite;
        server.beforeWrite = null;
        hook?.();
        server.writes.push({ equipment: state.updates!.equipment as Equipment, ifUnchangedSince: state.since });
        if (state.since && state.since !== server.row!.updated_at) {
          return { data: null, error: { code: 'STALE_WRITE', message: 'stale' } };
        }
        server.row = { ...server.row!, ...state.updates, updated_at: `v${server.writes.length + 1}` };
        return { data: structuredClone(server.row), error: null };
      },
    };
    return builder;
  };
  return { supabase: { from } };
});

import { changeCharacterEquipment } from './characters';

const rope = { id: 'rope', name: 'Rope', quantity: 1 };
const torch = { id: 'torch', name: 'Torch', quantity: 1 };

describe('changeCharacterEquipment', () => {
  beforeEach(() => {
    server.writes = [];
    server.beforeWrite = null;
    server.row = {
      id: 'character-1',
      user_id: 'user-1',
      name: 'Anemone',
      updated_at: 'v1',
      equipment: { inventory: [rope], equipped: { weapons: [] }, money: { gold: 2, silver: 0, copper: 0 } },
    };
  });

  it('changes the equipment the server has, naming the version it read', async () => {
    await changeCharacterEquipment('character-1', (equipment) => ({ ...equipment, inventory: [...equipment.inventory, torch] }));
    expect(server.writes).toHaveLength(1);
    expect(server.writes[0].ifUnchangedSince).toBe('v1');
    expect((server.row!.equipment as Equipment).inventory).toEqual([rope, torch]);
  });

  it('reads again and keeps the other change when someone saved in between', async () => {
    // The player spends a gold coin on the sheet just as the GM hands over a torch.
    server.beforeWrite = () => {
      server.row = {
        ...server.row!,
        updated_at: 'v-other',
        equipment: { ...(server.row!.equipment as Equipment), money: { gold: 1, silver: 0, copper: 0 } },
      };
    };
    await changeCharacterEquipment('character-1', (equipment) => ({ ...equipment, inventory: [...equipment.inventory, torch] }));

    expect(server.writes.map((write) => write.ifUnchangedSince)).toEqual(['v1', 'v-other']);
    const equipment = server.row!.equipment as Equipment;
    expect(equipment.inventory).toEqual([rope, torch]);
    expect(equipment.money.gold).toBe(1);
  });

  it('writes nothing when the change gives up on the current equipment', async () => {
    const result = await changeCharacterEquipment('character-1', (equipment) => (equipment.money.gold < 5 ? null : equipment));
    expect(result).toBeNull();
    expect(server.writes).toEqual([]);
  });

  it('starts missing parts of an older character empty', async () => {
    server.row = { ...server.row!, equipment: { inventory: [rope] } };
    let seen: Equipment | null = null;
    await changeCharacterEquipment('character-1', (equipment) => { seen = equipment; return equipment; });
    expect(seen).toEqual({ inventory: [rope], equipped: { weapons: [] }, money: { gold: 0, silver: 0, copper: 0 } });
  });
});
