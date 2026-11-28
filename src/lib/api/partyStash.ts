import { supabase } from '../supabase';

// Adding things to a party's stash. Items with the same name and description stack, so the same loot added twice
// shows as one row with a larger quantity. New things go into the stash itself, never onto a vehicle's cargo. Every
// addition is written to the stash history.

export interface StashAddition {
  name: string;
  category?: string;
  description?: string;
  quantity: number;
}

/**
 * One change to the stash, worked out by the server from the quantities it has at that moment (see
 * server/partyStash.js), so two people taking from or adding to the same pile never overwrite each other's counts.
 */
export type StashChange =
  | { take: { id: string; quantity: number; upTo?: boolean } }
  | { add: { name: string; description?: string; category?: string; quantity: number; storedIn?: string | null; stackByName?: boolean } }
  | { move: { id: string; quantity: number; to: string | null } };

/** Someone else changed the stash in a way that makes this change impossible (an item is gone, too few are left). */
export class StashChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StashChangedError';
  }
}

/** Applies all the changes together, or none of them. */
export async function changePartyStash(partyId: string, changes: StashChange[]): Promise<void> {
  if (changes.length === 0) return;
  const { error } = await supabase.rpc('change_party_stash', { p_party_id: partyId, p_changes: changes });
  if (error?.code === 'STASH_CHANGED') throw new StashChangedError(error.message);
  if (error) throw new Error(error.message || 'Could not change the party stash');
}

export async function addItemsToPartyStash(partyId: string, additions: StashAddition[], fromId = 'DM'): Promise<void> {
  const changes: StashChange[] = additions
    .filter((addition) => addition.name.trim() && addition.quantity > 0)
    .map((addition) => ({
      add: {
        name: addition.name.trim(),
        description: addition.description || '',
        category: addition.category || 'LOOT',
        quantity: addition.quantity,
      },
    }));
  if (changes.length === 0) return;
  await changePartyStash(partyId, changes);

  const logs = changes.map((change) => {
    const { name, quantity } = (change as Extract<StashChange, { add: unknown }>).add;
    return { party_id: partyId, item_name: name, quantity, from_type: 'party', from_id: fromId, to_type: 'party', to_id: partyId };
  });
  const { error: logError } = await supabase.from('party_inventory_log').insert(logs);
  if (logError) console.error('Failed to write stash history.', logError);
}
