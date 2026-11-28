import React, { useState, useMemo, useEffect, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
    Package, Search, Coins, Shield, Sword, ShoppingCart,
    ArrowLeft, Plus, X, Wrench, Trash2, CheckSquare, MinusCircle,
    Target, Star, Zap, Weight, ChevronDown,
    Feather, Utensils, MoreVertical, Flame, Anchor, MinusSquare, Minus, Shirt, Backpack,
} from 'lucide-react';
import { Button } from '../shared/Button';
import { GameItem, fetchItems } from '../../lib/api/items';
import { LoadingSpinner } from '../shared/LoadingSpinner';
import { ErrorMessage } from '../shared/ErrorMessage';
import { applyMoneyDelta, formatCost, subtractCost, parseCost, copperToCurrency } from '../../lib/equipment';
import { useCharacterSheetStore } from '../../stores/characterSheetStore';
import { Character, InventoryItem, WeaponEntry } from '../../types/character';
import { formatItemAttackRange } from '../../lib/itemRange';
import { AccessibleDialog } from '../shared/AccessibleDialog';
import { calculateEncumbrance, getStrengthFromCharacter } from '../../lib/encumbrance';
import { HeavyEncumbranceIndicator } from './HeavyEncumbranceIndicator';
import { findItemDefinition, resolveItemSlots } from '../../../shared/encumbrance.js';
import { isService, shopCartTotal, shopPriceInCopper, shopPurchaseContents, type ShopCartLine } from '../../lib/shopCart';
import { ShopCartPanel } from './ShopCartPanel';

// --- CONSTANTS ---
const DEFAULT_EQUIPPABLE_CATEGORIES = ["ARMOR & HELMETS", "MELEE WEAPONS", "RANGED WEAPONS", "CLOTHES"];
const CONSUMABLE_KEYWORDS = ['ration', 'food', 'bread', 'meat', 'drink', 'potion', 'elixir', 'salve', 'antidote', 'torch', 'lamp oil', 'tinder', 'bandage', 'kit', 'arrow', 'bolt', 'stone', 'rope', 'chalk', 'parchment', 'ink'];

const shopGroups = [
    { name: 'Armor & Weapons', categories: ['ARMOR & HELMETS', 'MELEE WEAPONS', 'RANGED WEAPONS'], Icon: Shield },
    { name: 'Clothing', categories: ['CLOTHES'], Icon: Shirt },
    { name: 'Tools & Trade', categories: ['MUSICAL INSTRUMENTS', 'TRADE GOODS', 'TOOLS'], Icon: Wrench },
    { name: 'Magic', categories: ['STUDIES & MAGIC'], Icon: Zap },
    { name: 'Survival', categories: ['LIGHT SOURCES', 'CONTAINERS', 'MEDICINE', 'HUNTING & FISHING', 'MEANS OF TRAVEL'], Icon: Flame },
    { name: 'Services & Mounts', categories: ['SERVICES', 'ANIMALS'], Icon: Anchor }
];

type ItemDetails = (GameItem & Partial<InventoryItem> & { encumbrance_modifier?: number | string }) | undefined;
type ShopGroup = (typeof shopGroups)[number];
type SlotItem = string | InventoryItem | WeaponEntry;
type InventoryPanel = 'main' | 'wallet' | 'forage' | 'cart';

// --- HELPER FUNCTIONS ---

const formatInventoryItemName = (item: InventoryItem): string => {
    return `${item.name}${item.quantity > 1 ? ` (x${item.quantity})` : ''}`;
};

const formatCategoryLabel = (cat: string) => {
    return cat
        .toLowerCase()
        .split(' ')
        .map(word => word.charAt(0).toUpperCase() + word.slice(1))
        .join(' ')
        .replace('&', '&');
};

const isItemEquippable = (details?: ItemDetails): boolean => {
    if (details?.equippable === true) return true;
    const cat = details?.category?.toUpperCase();
    if (cat === 'CONTAINERS' || cat === 'ANIMALS' || details?.is_container) return true;
    return cat ? DEFAULT_EQUIPPABLE_CATEGORIES.includes(cat) : false;
};

const isItemConsumable = (item: InventoryItem, details?: ItemDetails): boolean => {
    if (details?.is_consumable === true) return true;
    if (isItemEquippable(details)) return false;
    const name = item.name.toLowerCase();
    return CONSUMABLE_KEYWORDS.some(k => name.includes(k));
};

const generateId = (): string => {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) { return crypto.randomUUID(); }
    return `item-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
};

// FIX: Ensure we don't accidentally merge non-stackable items (like weapons/armor) if they have unique IDs
// But we DO want to stack commodities (torches, rations).
const mergeIntoInventory = (inventory: InventoryItem[], itemToMerge: InventoryItem): InventoryItem[] => {
    // 1. Identify if item is stackable
    // Simple logic: if it has durability or specific stats (like separate IDs for custom items), don't stack.
    // However, for general store logic, we usually stack by name.

    const existingItemIndex = inventory.findIndex(item =>
        item.name === itemToMerge.name &&
        item.containerId === itemToMerge.containerId &&
        item.equippedOn === itemToMerge.equippedOn
    );
    const newInventory = [...inventory];

    if (existingItemIndex > -1) {
        newInventory[existingItemIndex].quantity += itemToMerge.quantity;
    } else {
        newInventory.push({ ...itemToMerge, id: itemToMerge.id || generateId() });
    }
    return newInventory;
};

// --- DISPLAY HELPERS ---

const formatCleanCost = (costStr: string | undefined): string => {
    if (!costStr || costStr === '0') return 'N/A';
    const cost = parseCost(costStr);
    if (!cost) return costStr;

    const parts = [];
    if (cost.gold > 0) parts.push(`${cost.gold} Gold`);
    if (cost.silver > 0) parts.push(`${cost.silver} Silver`);
    if (cost.copper > 0) parts.push(`${cost.copper} Copper`);

    return parts.length > 0 ? parts.join(', ') : 'Free';
};

const getCompactStats = (item: GameItem, characterStrength?: number | null) => {
    const stats: { label: string, value: string | number, color?: string }[] = [];
    if (item.damage) stats.push({ label: 'Dmg', value: item.damage, color: 'text-red-600' });
    if (item.armor_rating) stats.push({ label: 'AR', value: item.armor_rating, color: 'text-blue-600' });
    if (item.grip) stats.push({ label: 'Grip', value: item.grip });
    if (item.range) stats.push({ label: 'Rng', value: formatItemAttackRange(item.range, characterStrength) });
    if (item.durability) stats.push({ label: 'Dur', value: item.durability });
    if (item.strength_requirement) stats.push({ label: 'STR', value: item.strength_requirement });
    if (item.weight !== undefined && item.weight !== null) stats.push({ label: 'W', value: item.weight });
    return stats;
};

// --- COMPONENTS ---

const ShopItemCard = ({ item, onAdd, characterStrength }: { item: GameItem, onAdd: (item: GameItem) => void, characterStrength?: number | null }) => {
    const stats = getCompactStats(item, characterStrength);
    const price = shopPriceInCopper(item);
    const cleanCost = price === null ? 'N/A' : price === 0 ? 'Free' : formatCleanCost(item.cost);
    const featuresList = Array.isArray(item.features) ? item.features.join(', ') : item.features;

    return (
        <div className="flex flex-col p-3 border rounded-lg shadow-sm hover:shadow-md transition-shadow bg-white h-full relative group">
            <div className="mb-2">
                <div className="flex justify-between items-start gap-2">
                    <h4 className="font-bold text-sm text-gray-800 leading-tight">{item.name}</h4>
                    {item.skill && <span className="text-[10px] font-mono text-gray-400 uppercase tracking-tighter">{item.skill}</span>}
                </div>
                <p className="text-[10px] text-gray-500 uppercase font-medium">{item.category}</p>
            </div>

            <div className="flex-1 space-y-2 mb-3">
                {stats.length > 0 && (
                    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs bg-gray-50 p-2 rounded border border-gray-100">
                        {stats.map((stat, i) => (
                            <div key={i} className="flex gap-1 items-center">
                                <span className="text-gray-400 font-bold uppercase text-[9px]">{stat.label}</span>
                                <span className={`font-mono font-medium ${stat.color || 'text-gray-700'}`}>{stat.value}</span>
                            </div>
                        ))}
                    </div>
                )}

                {featuresList && (
                    <div className="flex items-start gap-1.5 text-xs text-indigo-700">
                        <Star size={10} className="mt-0.5 flex-shrink-0" />
                        <span className="font-medium leading-tight">{featuresList}</span>
                    </div>
                )}

                {item.effect && (
                    <div className="text-xs text-gray-600 italic leading-snug">{item.effect}</div>
                )}
            </div>

            <div className="mt-auto pt-2 border-t border-gray-100 flex justify-between items-center">
                <span className="text-xs font-bold text-gray-700 bg-gray-100 px-2 py-1 rounded">{cleanCost}</span>
                <Button type="button" variant="primary" size="sm" aria-label={`Add ${item.name} to cart`} onClick={() => onAdd(item)} disabled={price === null} className="min-h-9 text-xs px-2">Add to cart</Button>
            </div>
        </div>
    );
};

const LoadoutSlot = ({ icon: Icon, label, item, onUnequip, subItems }: { icon: React.ElementType; label: string; item?: SlotItem; onUnequip: () => void; subItems?: React.ReactNode }) => {
    // Determine the name safely. For WeaponEntry, it's just .name
    const name = typeof item === 'string' ? item : item?.name;

    return (
        <div className={`relative flex flex-col p-2 rounded-lg border transition-all ${name ? 'bg-white border-indigo-200 shadow-sm' : 'bg-gray-50 border-gray-200 border-dashed'}`}>
            <div className="flex items-center gap-2 mb-1">
                <div className={`p-1 rounded ${name ? 'bg-indigo-100 text-indigo-600' : 'bg-gray-200 text-gray-400'}`}><Icon size={14} /></div>
                <span className="text-[10px] font-bold text-gray-400 uppercase tracking-wider">{label}</span>
            </div>
            {name ? (
                <div className="flex justify-between items-start">
                    <span className="text-xs font-bold text-gray-800 line-clamp-2 leading-tight pr-4">{name}</span>
                    <button type="button" onClick={onUnequip} className="absolute top-2 right-2 text-gray-400 hover:text-red-500 transition-colors" title="Unequip" aria-label={`Unequip ${name}`}><MinusSquare size={14} /></button>
                </div>
            ) : <span className="text-xs text-gray-400 italic">Empty</span>}
            {subItems}
        </div>
    );
};

export const MoneyManagementPanel = ({
    onBack,
    currentMoney,
    onUpdateMoney,
}: {
    onBack: () => void;
    currentMoney: Character['equipment']['money'];
    onUpdateMoney: (money: Character['equipment']['money']) => void;
}) => {
    const [gold, setGold] = useState(0); const [silver, setSilver] = useState(0); const [copper, setCopper] = useState(0); const [error, setError] = useState<string | null>(null);
    const handleTransaction = (multiplier: 1 | -1) => {
        setError(null); if (gold === 0 && silver === 0 && copper === 0) { setError("Please enter an amount."); return; }
        const { success, newMoney } = applyMoneyDelta(currentMoney || { gold: 0, silver: 0, copper: 0 }, {
            gold: gold * multiplier,
            silver: silver * multiplier,
            copper: copper * multiplier,
        });
        if (!success) { setError("Cannot remove more money than is available."); return; }
        onUpdateMoney(newMoney); onBack();
    };
    const CoinInput = ({
        label,
        value,
        setter,
        color,
    }: {
        label: string;
        value: number;
        setter: React.Dispatch<React.SetStateAction<number>>;
        color: string;
    }) => (
        <div className="flex flex-col items-center"><label className={`text-xs font-bold uppercase tracking-wider mb-2 ${color}`}>{label}</label><div className="flex items-center gap-3"><button onClick={() => setter(Math.max(0, value - 1))} className="w-12 h-12 rounded-xl bg-gray-100 hover:bg-gray-200 flex items-center justify-center text-gray-600 transition-colors active:scale-95 touch-manipulation"><Minus size={20} strokeWidth={3} /></button><div className="w-16 h-12 flex items-center justify-center bg-gray-50 border-2 border-gray-200 rounded-xl"><span className="text-xl font-mono font-bold">{value}</span></div><button onClick={() => setter(value + 1)} className="w-12 h-12 rounded-xl bg-gray-100 hover:bg-gray-200 flex items-center justify-center text-gray-600 transition-colors active:scale-95 touch-manipulation"><Plus size={20} strokeWidth={3} /></button></div><div className="flex gap-1 mt-2">{[5, 10].map(amt => (<button key={amt} onClick={() => setter(value + amt)} className="px-2 py-1 text-[10px] bg-gray-50 border border-gray-200 rounded text-gray-500 hover:bg-gray-100">+{amt}</button>))}</div></div>
    );
    return (
        <section className="inventory-internal-panel flex min-h-full flex-col bg-white" aria-label="Wallet">
            <div className="flex shrink-0 items-center gap-3 border-b border-gray-200 bg-gray-50 px-4 py-3 sm:px-6">
                <button type="button" onClick={onBack} className="flex min-h-11 items-center gap-1 rounded-lg border border-gray-200 bg-white px-3 text-sm font-bold text-gray-700 shadow-sm hover:bg-gray-100" aria-label="Back to inventory">
                    <ArrowLeft size={18} /> Back
                </button>
                <div>
                    <h3 className="font-serif text-xl font-bold text-gray-900">Wallet</h3>
                    <p className="text-xs text-gray-500">Add or spend coins without leaving your inventory.</p>
                </div>
            </div>
            <div className="mx-auto w-full max-w-md flex-1 overflow-y-auto p-4 sm:p-6">
            <div className="mb-6 rounded-xl border border-yellow-100 bg-yellow-50 p-4 text-center shadow-sm">
                <p className="text-sm font-bold uppercase tracking-widest text-yellow-700">Current Balance</p>
                <p className="font-serif text-3xl font-bold text-yellow-900">{formatCost(currentMoney)}</p>
            </div>
            <div className="mb-6 space-y-5">
                <CoinInput label="Gold" value={gold} setter={setGold} color="text-yellow-600" />
                <CoinInput label="Silver" value={silver} setter={setSilver} color="text-gray-500" />
                <CoinInput label="Copper" value={copper} setter={setCopper} color="text-orange-700" />
            </div>
            {error && <ErrorMessage message={error} />}
            <div className="grid grid-cols-2 gap-4">
                <button type="button" onClick={() => handleTransaction(-1)} className="flex min-h-11 items-center justify-center gap-2 rounded-xl bg-red-100 py-3 font-bold text-red-800 transition-colors hover:bg-red-200"><MinusCircle size={20} /> Spend</button>
                <button type="button" onClick={() => handleTransaction(1)} className="flex min-h-11 items-center justify-center gap-2 rounded-xl bg-green-100 py-3 font-bold text-green-800 transition-colors hover:bg-green-200"><Plus size={20} /> Add</button>
            </div>
            </div>
        </section>
    );
};

const ForagePanel = ({ onBack, onAdd }: { onBack: () => void; onAdd: (amount: number) => void; }) => {
    const [amount, setAmount] = useState<number>(1);
    return (
        <section className="inventory-internal-panel flex min-h-full flex-col bg-white" aria-label="Forage and hunt">
            <div className="flex shrink-0 items-center gap-3 border-b border-gray-200 bg-gray-50 px-4 py-3 sm:px-6">
                <button type="button" onClick={onBack} className="flex min-h-11 items-center gap-1 rounded-lg border border-gray-200 bg-white px-3 text-sm font-bold text-gray-700 shadow-sm hover:bg-gray-100" aria-label="Back to inventory">
                    <ArrowLeft size={18} /> Back
                </button>
                <div>
                    <h3 className="flex items-center gap-2 font-serif text-xl font-bold text-gray-900"><Utensils className="h-5 w-5 text-green-700" /> Forage &amp; Hunt</h3>
                    <p className="text-xs text-gray-500">Enter the number of rations obtained.</p>
                </div>
            </div>
            <div className="mx-auto w-full max-w-lg flex-1 overflow-y-auto p-4 sm:p-6">
            <div className="mb-6 space-y-1 rounded border border-gray-200 bg-gray-50 p-3 text-sm text-gray-600">
                <p><strong>Fishing:</strong> Rod (D4), Net (D6)</p>
                <p><strong>Hunting:</strong> Squirrel/Crow (1), Rabbit (D3), Fox (D4), Boar (2D6), Deer (2D8)</p>
                <p><strong>Foraging:</strong> Mushrooms/Roots (D3)</p>
            </div>
            <div className="mb-6 flex items-center justify-center gap-4">
                <button type="button" aria-label="Remove one ration" onClick={() => setAmount(Math.max(1, amount - 1))} className="flex h-11 w-11 items-center justify-center rounded-full border border-gray-300 hover:bg-gray-100"><MinusCircle size={20} /></button>
                <output aria-live="polite" className="w-16 text-center font-mono text-3xl font-bold">{amount}</output>
                <button type="button" aria-label="Add one ration" onClick={() => setAmount(amount + 1)} className="flex h-11 w-11 items-center justify-center rounded-full border border-gray-300 hover:bg-gray-100"><Plus size={20} /></button>
            </div>
            <Button variant="primary" className="w-full bg-green-700 hover:bg-green-800" onClick={() => onAdd(amount)}>Add {amount} Ration{amount !== 1 ? 's' : ''}</Button>
            </div>
        </section>
    );
};

// --- MAIN COMPONENT ---

export function InventoryModal({ onClose }: { onClose: () => void }) {
    const closeButtonRef = useRef<HTMLButtonElement>(null);
    const { character: rawCharacter, updateCharacterData } = useCharacterSheetStore();
    const { data: allGameItems = [] } = useQuery<GameItem[]>({ queryKey: ['gameItems'], queryFn: () => fetchItems(), staleTime: Infinity });

    // States
    const [activeTab, setActiveTab] = useState<'inventory' | 'shop'>('inventory');

    // Separate Search States
    const [inventorySearch, setInventorySearch] = useState('');
    const [shopSearch, setShopSearch] = useState('');

    const [activePanel, setActivePanel] = useState<InventoryPanel>('main');
    const [itemToDelete, setItemToDelete] = useState<InventoryItem | null>(null);
    const [expandedItemId, setExpandedItemId] = useState<string | null>(null);

    // Shop Navigation
    const [selectedShopGroup, setSelectedShopGroup] = useState<ShopGroup | null>(null);
    const [activeShopSubCategory, setActiveShopSubCategory] = useState<string | null>(null);

    const [sortOrder, setSortOrder] = useState('name-asc');
    const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
    const [moveQuantity, setMoveQuantity] = useState<number | null>(null); // null = whole stack
    const [animalSelector, setAnimalSelector] = useState<{ item: InventoryItem, candidates: InventoryItem[] } | null>(null);
    const [activeInventoryTab, setActiveInventoryTab] = useState<string>('main'); // 'main' or containerID
    const [cart, setCart] = useState<ShopCartLine[]>([]);
    const [checkoutBusy, setCheckoutBusy] = useState(false);
    const checkoutInProgress = useRef(false);
    const [checkoutError, setCheckoutError] = useState<string | null>(null);
    const [purchaseNotice, setPurchaseNotice] = useState<string | null>(null);

    useEffect(() => {
        setCart([]);
        setCheckoutError(null);
        setPurchaseNotice(null);
        setActivePanel('main');
    }, [rawCharacter?.id]);

    // Clearing
    const clearInventorySearch = () => setInventorySearch('');
    const clearShopSearch = () => setShopSearch('');

    // Reset sub-category when group changes
    useEffect(() => {
        setActiveShopSubCategory(null);
    }, [selectedShopGroup]);

    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (event.target instanceof Element && event.target.closest('[data-keep-menu]')) return;
            setMenuOpenId(null);
        };
        window.addEventListener('click', handleClickOutside);
        return () => window.removeEventListener('click', handleClickOutside);
    }, []);

    const character = useMemo(() => {
        if (!rawCharacter) return null;
        try {
            const equip = typeof rawCharacter.equipment === 'string' ? JSON.parse(rawCharacter.equipment) : rawCharacter.equipment;
            if (!equip.equipped) equip.equipped = {};
            ['weapons', 'wornClothes', 'animals', 'containers'].forEach(key => { if (!equip.equipped[key]) equip.equipped[key] = []; });
            return { ...rawCharacter, attributes: typeof rawCharacter.attributes === 'string' ? JSON.parse(rawCharacter.attributes) : rawCharacter.attributes, equipment: equip };
        } catch (e) { console.error("Failed to parse data:", e); return rawCharacter; }
    }, [rawCharacter]);

    // Smart Item Lookup
    const getItemData = (item: InventoryItem | string): ItemDetails => {
        const name = typeof item === 'string' ? item : item.name;
        if (!name) return undefined;
        const staticDetails = findItemDefinition(item, allGameItems);
        const slots = resolveItemSlots(item, staticDetails);
        if (typeof item !== 'string') { return { ...staticDetails, ...item, weight: slots.unitWeight } as ItemDetails; }
        return staticDetails ? { ...staticDetails, weight: slots.unitWeight } : undefined;
    };

    const encumbrance = useMemo(() => calculateEncumbrance(character, allGameItems), [character, allGameItems]);

    if (!character) return <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center p-4 z-50"><LoadingSpinner /></div>;

    // Only the equipment is saved: sending the whole character would claim every other field as changed too,
    // and a purchase made while the GM changes hit points would be refused or would put the old ones back.
    const handleUpdateEquipment = (newEquipment: Character['equipment']) => updateCharacterData({ equipment: newEquipment });

    // [Actions]
    const handleAddRations = (amount: number) => {
        const rationItem: InventoryItem = { id: generateId(), name: "Field Rations", quantity: amount };
        const existingPlural = character.equipment?.inventory?.find((i: InventoryItem) => i.name === "Field Rations");
        if (existingPlural) rationItem.name = "Field Rations";
        const newInventory = mergeIntoInventory(character.equipment!.inventory!, rationItem);
        handleUpdateEquipment({ ...character.equipment, inventory: newInventory });
        setActivePanel('main');
    };

    const handleAddToCart = (item: GameItem) => {
        if (shopPriceInCopper(item) === null) return;
        setCheckoutError(null);
        setPurchaseNotice(null);
        setCart(lines => {
            const existing = lines.find(line => line.item.id === item.id);
            return existing ? lines.map(line => line.item.id === item.id ? { ...line, quantity: Math.min(999, line.quantity + 1) } : line) : [...lines, { item, quantity: 1 }];
        });
    };

    const handleConfirmPurchase = async () => {
        if (checkoutInProgress.current || !cart.length) return;
        const total = shopCartTotal(cart);
        if (total === null) { setCheckoutError('Some items have an unavailable price. Remove them before purchasing.'); return; }
        const { success, newMoney } = subtractCost(character.equipment.money || { gold: 0, silver: 0, copper: 0 }, copperToCurrency(total));
        if (!success) { setCheckoutError('Not enough money to purchase this cart.'); return; }
        checkoutInProgress.current = true;
        setCheckoutBusy(true);
        setCheckoutError(null);
        try {
            const equipment = structuredClone(character.equipment);
            const servicesUsed: string[] = [];
            for (const line of cart) {
                if (isService(line.item)) {
                    servicesUsed.push(line.quantity > 1 ? `${line.item.name} ×${line.quantity}` : line.item.name);
                    continue;
                }
                const contents = shopPurchaseContents(line.item);
                const newItem: InventoryItem = {
                    name: contents.name, quantity: contents.quantity * line.quantity,
                    weight: resolveItemSlots({ name: contents.name }, line.item).unitWeight,
                    weightBasis: 'unit', definitionId: line.item.id, originalName: line.item.name, id: generateId(),
                };
                equipment.inventory = mergeIntoInventory(equipment.inventory || [], newItem);
            }
            equipment.money = newMoney;
            await handleUpdateEquipment(equipment);
            setCart([]);
            setPurchaseNotice(`Purchase complete. Spent ${formatCost(copperToCurrency(total))}.${servicesUsed.length ? ` Used right away: ${servicesUsed.join(', ')}.` : ''}`);
            setActivePanel('main');
            setActiveTab('inventory');
            setActiveInventoryTab('main');
        } catch (error) {
            setCheckoutError(error instanceof Error ? error.message : 'Purchase could not be saved. Your cart has been kept.');
        } finally {
            checkoutInProgress.current = false;
            setCheckoutBusy(false);
        }
    };

    const handleEquipItem = (itemToEquip: InventoryItem) => {
        const itemDetails = getItemData(itemToEquip); if (!itemDetails) return;

        const newEquipment = structuredClone(character.equipment!);
        let inventory = newEquipment.inventory;

        const invItemIndex = inventory.findIndex((i: InventoryItem) => i.id === itemToEquip.id);
        if (invItemIndex === -1) return;

        // Remove ONE count of the item from inventory
        const itemToMove = {
            ...inventory[invItemIndex], quantity: 1, containerId: undefined,
            temporarilyPlaced: false, carriedByActorId: character.id, locationId: undefined,
        };

        if (inventory[invItemIndex].quantity > 1) {
            itemToMove.id = generateId();
            inventory[invItemIndex].quantity -= 1;
        } else {
            inventory.splice(invItemIndex, 1);
        }

        const { category, name } = itemDetails;

        if (category === 'CLOTHES') {
            if (newEquipment.equipped.wornClothes.includes(name)) {
                // Already wearing -> put back in bag
                newEquipment.inventory = mergeIntoInventory(inventory, itemToMove);
                handleUpdateEquipment(newEquipment);
                return;
            }
            newEquipment.equipped.wornClothes.push(name);
        } else if (DEFAULT_EQUIPPABLE_CATEGORIES.includes(category!)) {
            const lowerName = name.toLowerCase();
            const isShield = category === 'ARMOR & HELMETS' && lowerName.includes('shield');
            const isHelmet = category === 'ARMOR & HELMETS' && !isShield && (lowerName.includes('helm') || lowerName.includes('hat') || lowerName.includes('cap') || lowerName.includes('coif'));
            const isArmor = category === 'ARMOR & HELMETS' && !isShield && !isHelmet;
            const isWeapon = category === 'MELEE WEAPONS' || category === 'RANGED WEAPONS' || isShield;

            if (isWeapon) {
                if (newEquipment.equipped.weapons.length >= 3) {
                    // Slots full -> return to inventory
                    newEquipment.inventory = mergeIntoInventory(inventory, itemToMove);
                    handleUpdateEquipment(newEquipment);
                    return;
                }
                newEquipment.equipped.weapons.push({
                    id: itemToMove.id || generateId(),
                    name: itemDetails.name,
                    grip: itemDetails.grip,
                    range: itemDetails.range,
                    damage: itemDetails.damage,
                    durability: itemDetails.durability,
                    features: itemDetails.features
                });
            } else if (isArmor) {
                // Swap Logic: If armor already equipped, move OLD armor to inventory
                if (newEquipment.equipped.armor) {
                    inventory = mergeIntoInventory(inventory, { name: newEquipment.equipped.armor, quantity: 1, id: generateId() });
                }
                newEquipment.equipped.armor = name;
            } else if (isHelmet) {
                if (newEquipment.equipped.helmet) {
                    inventory = mergeIntoInventory(inventory, { name: newEquipment.equipped.helmet, quantity: 1, id: generateId() });
                }
                newEquipment.equipped.helmet = name;
            }
        } else if (category === 'ANIMALS') {
            newEquipment.equipped.animals.push(itemToMove);
        } else if (category === 'CONTAINERS' || itemDetails.is_container) {
            // Container Logic (Backpacks, Sacks, Chests)

            // 1. Check for duplicate backpacks if it IS a backpack (limit 1 backpack typically?)
            // Actually, keep generous logic: allow multiple if functionality permits, but Dragonbane usually allows 1 backpack.
            // Existing logic:
            if (name.toLowerCase().includes('backpack') && newEquipment.equipped.containers.some((c: InventoryItem) => c?.name?.toLowerCase().includes('backpack'))) {
                newEquipment.inventory = mergeIntoInventory(inventory, itemToMove);
                handleUpdateEquipment(newEquipment);
                return;
            }

            // 2. Saddle Bag Logic (Auto-equip on mount)
            if (name.toLowerCase().includes('saddle bag')) {
                // Find animals that have < 2 saddle bags equipped
                const validAnimals = newEquipment.equipped.animals.filter((a: InventoryItem) => {
                    const bagsOnThisAnimal = newEquipment.equipped.containers.filter((c: InventoryItem) => c.equippedOn === a.id);
                    return bagsOnThisAnimal.length < 2;
                });

                if (validAnimals.length === 0) {
                    alert("You need a mount with available space (max 2 saddle bags per mount) to equip this.");
                    newEquipment.inventory = mergeIntoInventory(inventory, itemToMove);
                    handleUpdateEquipment(newEquipment);
                    return;
                }

                if (validAnimals.length === 1) {
                    // Auto-equip if only 1 valid choice
                    itemToMove.equippedOn = validAnimals[0].id;
                } else if (validAnimals.length > 1) {
                    // Multiple choices: Open Selector Modal
                    // We must revert the inventory change temporarily or handle it in the modal callback.
                    // Easier approach: Don't remove from inventory yet? or remove and hold in state.
                    // Current flow: itemToMove is already removed from inventory array in memory (not saved yet).
                    // We will save the state *without* the item in inventory, but *not yet* in containers.
                    // Wait, if we return here without saving, the removal is lost. 
                    // Let's SAVE the removal from inventory, but hold the item in state.
                    // IF user cancels, we must add it back.

                    setAnimalSelector({ item: itemToMove, candidates: validAnimals });

                    // We save the inventory update (item removed), but we haven't added it to containers yet.
                    // It is "in limbo" inside the modal state.
                    newEquipment.inventory = inventory;
                    handleUpdateEquipment(newEquipment);

                    return; // Stop here, modal handles the rest
                }
            }

            newEquipment.equipped.containers.push(itemToMove);
        } else {
            // Not an equippable category: keep the item in the bag instead of dropping it.
            inventory = mergeIntoInventory(inventory, itemToMove);
        }
        newEquipment.inventory = inventory;
        handleUpdateEquipment(newEquipment);
    };

    const handleUnequipItem = (itemName: string, type: 'armor' | 'helmet' | 'weapon' | 'clothing' | 'animal' | 'container', itemId?: string, itemIndex?: number) => {
        const newEquipment = structuredClone(character.equipment!);
        let itemToReturn: InventoryItem | null = { id: itemId || generateId(), name: itemName, quantity: 1 };

        if (type === 'armor' || type === 'helmet') {
            newEquipment.equipped[type] = undefined;
        } else {
            const arrKey = type === 'clothing' ? 'wornClothes' : (type + 's' as 'weapons' | 'animals' | 'containers');
            const arr = newEquipment.equipped[arrKey];
            let findIndex = -1;

            if (itemIndex !== undefined && (type === 'weapon' || type === 'clothing')) {
                findIndex = itemIndex;
            } else if (itemId) {
                findIndex = arr.findIndex((i: InventoryItem | WeaponEntry | string) => typeof i !== 'string' && 'id' in i && i.id === itemId);
            } else {
                findIndex = arr.findIndex((i: InventoryItem | WeaponEntry | string) => (typeof i === 'string' ? i : i.name) === itemName);
            }

            if (findIndex > -1) {
                const [removed] = arr.splice(findIndex, 1);
                // For weapons/clothing stored as strings, we recreate object. For objects, we strip equippedOn.
                itemToReturn = (typeof removed === 'string') ? itemToReturn : { ...removed, quantity: 1, equippedOn: undefined };

                // If unequipping a container OR animal, release all items inside it to the main inventory
                if ((type === 'container' || type === 'animal') && itemId) {
                    const releasedIds = new Set([itemId]);

                    // 2. If it's an animal, also unequip any attached items (like Saddle Bags)
                    if (type === 'animal') {
                        const keptContainers: InventoryItem[] = [];
                        const returnedContainers: InventoryItem[] = [];

                        newEquipment.equipped.containers.forEach((c: InventoryItem) => {
                            if (c.equippedOn === itemId) {
                                if (c.id) releasedIds.add(c.id);
                                returnedContainers.push({ ...c, equippedOn: undefined, containerId: undefined });
                            } else {
                                keptContainers.push(c);
                            }
                        });

                        newEquipment.equipped.containers = keptContainers;
                        returnedContainers.forEach((rc: InventoryItem) => {
                            newEquipment.inventory = mergeIntoInventory(newEquipment.inventory, rc);
                        });
                    }
                    newEquipment.inventory = (newEquipment.inventory || []).map((i: InventoryItem) => (
                        i.containerId && releasedIds.has(i.containerId)
                            ? { ...i, containerId: undefined, temporarilyPlaced: false, carriedByActorId: character.id, locationId: undefined }
                            : i
                    ));
                }
            }
        }
        // CRITICAL: Ensure we move the unequipped item back to inventory safely
        newEquipment.inventory = mergeIntoInventory(newEquipment.inventory, itemToReturn!);
        handleUpdateEquipment(newEquipment);
    };

    const handleUseItem = (itemToUse: InventoryItem) => {
        const newEquipment = structuredClone(character.equipment!);
        const invItemIndex = newEquipment.inventory.findIndex((i: InventoryItem) => i.id === itemToUse.id);
        if (invItemIndex === -1) return;
        if (newEquipment.inventory[invItemIndex].quantity > 1) {
            newEquipment.inventory[invItemIndex].quantity -= 1;
        } else {
            newEquipment.inventory.splice(invItemIndex, 1);
        }
        handleUpdateEquipment(newEquipment);
    };

    const handleDropItem = (itemToDrop: InventoryItem) => { setItemToDelete(itemToDrop); };
    const confirmDropItem = () => { if (itemToDelete) { handleUseItem(itemToDelete); setItemToDelete(null); } };

    // --- CONTAINER MOVE LOGIC ---
    // Moves `quantity` units (default: the whole stack); a partial move splits the stack.
    const handleMoveItemToContainer = (itemToMove: InventoryItem, targetContainerId: string | null, quantity?: number) => {
        const newEquipment = structuredClone(character.equipment!);
        const inventory = newEquipment.inventory;

        const invItemIndex = inventory.findIndex((i: InventoryItem) => i.id === itemToMove.id);
        if (invItemIndex === -1) return;

        const source = inventory[invItemIndex];
        const amount = Math.min(source.quantity, Math.max(1, Math.floor(quantity ?? source.quantity)));
        let movedItem: InventoryItem;
        if (amount >= source.quantity) {
            [movedItem] = inventory.splice(invItemIndex, 1);
        } else {
            source.quantity -= amount;
            movedItem = { ...source, id: generateId(), quantity: amount };
        }
        movedItem.temporarilyPlaced = false;
        movedItem.carriedByActorId = character.id;
        delete movedItem.locationId;

        if (targetContainerId) {
            movedItem.containerId = targetContainerId;
        } else {
            delete movedItem.containerId; // Move to main inventory
        }

        newEquipment.inventory = mergeIntoInventory(inventory, movedItem);
        handleUpdateEquipment(newEquipment);
    };

    // A container that is set down (e.g. a basket left at camp) is not carried, so its contents stop counting toward load.
    const handleToggleContainerPlaced = (containerId: string) => {
        const newEquipment = structuredClone(character.equipment!);
        const container = (newEquipment.equipped.containers || []).find((c: InventoryItem) => c.id === containerId);
        if (!container) return;
        const placing = !(container.temporarilyPlaced && !container.carriedByActorId);
        container.temporarilyPlaced = placing;
        container.carriedByActorId = placing ? null : character.id;
        handleUpdateEquipment(newEquipment);
    };

    // --- RENDERERS ---

    const renderLoadout = () => {
        const eq = character.equipment?.equipped;
        if (!eq) return null;
        const clothes = eq.wornClothes || [];

        return (
            <div className="bg-slate-50 border-b p-4">
                <div className="grid grid-cols-2 md:grid-cols-5 gap-3 mb-2">
                    <LoadoutSlot icon={Shield} label="Body" item={eq.armor} onUnequip={() => handleUnequipItem(eq.armor!, 'armor')} />
                    <LoadoutSlot icon={Shield} label="Head" item={eq.helmet} onUnequip={() => handleUnequipItem(eq.helmet!, 'helmet')} />
                    {[0, 1, 2].map(idx => (<LoadoutSlot key={idx} icon={Sword} label={`Hand ${idx + 1}`} item={eq.weapons[idx]} onUnequip={() => handleUnequipItem(eq.weapons[idx]?.name, 'weapon', undefined, idx)} />))}
                </div>
                {((eq.containers?.length || 0) > 0 || (eq.animals?.length || 0) > 0) && (
                    <div className="mt-3 border-t border-slate-200 pt-3">
                        <h3 className="mb-2 text-[10px] font-bold uppercase tracking-wider text-gray-500">Packs, containers & mounts</h3>
                        <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                            {(eq.containers || []).map((container: InventoryItem, index: number) => {
                                const bonus = encumbrance.capacityBonuses.find(entry => entry.id === container.id && entry.name === container.name)?.slots;
                                const storage = container.id ? encumbrance.containerStats[container.id] : undefined;
                                const mount = container.equippedOn ? (eq.animals || []).find((animal: InventoryItem) => animal.id === container.equippedOn) : undefined;
                                const mountBonus = Number(getItemData(container)?.encumbrance_modifier) || 0;
                                // Packs and bags only add slots; a chest or basket holds things and is either carried or set down.
                                const label = mount ? `Bag on ${mount.name}` : !storage ? 'Worn pack' : storage.storageKind === 'external' ? 'Set down' : 'Carried container';
                                const detail = mount ? `+${mountBonus} slots for the mount`
                                    : !storage ? (bonus ? `+${bonus} carrying slots` : 'Adds no carrying slots')
                                    : storage.storageKind === 'external' ? `Holds ${storage.load} / ${storage.capacity} · not carried`
                                    : `Holds ${storage.load} / ${storage.capacity} · counts toward your load`;
                                return <LoadoutSlot key={container.id || `container-${index}`} icon={Backpack} label={label} item={container} onUnequip={() => handleUnequipItem(container.name, 'container', container.id)} subItems={<><span className="mt-1 text-[10px] text-gray-500">{detail}</span>{container.id && storage && storage.storageKind !== 'mount' && <button type="button" onClick={() => handleToggleContainerPlaced(container.id!)} className="mt-1 self-start text-[10px] font-bold text-indigo-600 hover:underline">{storage.storageKind === 'external' ? 'Pick up' : 'Set down (not carried)'}</button>}</>} />;
                            })}
                            {(eq.animals || []).map((animal: InventoryItem, index: number) => <LoadoutSlot key={animal.id || `animal-${index}`} icon={Anchor} label="Mount / pack animal" item={animal} onUnequip={() => handleUnequipItem(animal.name, 'animal', animal.id)} subItems={<span className="mt-1 text-[10px] text-gray-500">Cargo does not count toward your load</span>} />)}
                        </div>
                    </div>
                )}
                {/* Worn Clothes (Just display chips, not tabs) */}
                {clothes.length > 0 && (
                    <div className="flex gap-2 overflow-x-auto pb-2 no-scrollbar mt-2 border-t pt-2 border-gray-100">
                        {clothes.map((c: string, i: number) => (<div key={i} className="flex items-center gap-2 px-2 py-1 bg-white border border-blue-100 rounded text-xs whitespace-nowrap text-blue-700"><Shirt size={12} className="text-blue-500" /> <span>{c}</span><button onClick={() => handleUnequipItem(c, 'clothing', undefined, i)} className="text-blue-300 hover:text-red-500"><X size={12} /></button></div>))}
                    </div>
                )}
            </div>
        );
    };

    const renderInventoryRow = (item: InventoryItem, itemDetails: ItemDetails) => {
        const isEquippable = isItemEquippable(itemDetails);
        const isUsable = isItemConsumable(item, itemDetails);
        const isMenuOpen = menuOpenId === item.id;
        const isDetailsExpanded = expandedItemId === item.id;
        const toggleMenu = (e: React.MouseEvent) => { e.stopPropagation(); setMoveQuantity(null); setMenuOpenId(isMenuOpen ? null : (item.id ?? null)); };
        const description = itemDetails?.effect || itemDetails?.description;

        // Get valid move targets (equipped containers OR animals THAT ARE STORAGE)
        const allEquippedStorage = [
            ...(character.equipment?.equipped?.containers || []),
            ...(character.equipment?.equipped?.animals || [])
        ];

        const equippedContainers = allEquippedStorage.filter((c: InventoryItem) => c.id && encumbrance.containerStats[c.id]);
        // Filter out the container we are currently in (if any)
        const currentContainerId = item.containerId;
        const moveTargets = equippedContainers.filter((c: InventoryItem) => c.id !== currentContainerId);
        // If we are in a container, we can also move back to "Main Inventory" (which is effectively null containerId)
        const canMoveToMain = !!currentContainerId && !!encumbrance.containerStats[currentContainerId];
        const isVehicle = String(itemDetails?.category || '').toUpperCase() === 'MEANS OF TRAVEL';

        return (
            <div key={item.id} className="inventory-item-row p-2.5 sm:p-3 border border-gray-200 rounded-xl flex flex-col gap-2 bg-white relative shadow-sm hover:shadow-md transition-shadow">
                <div className="flex items-center justify-between gap-2">
                    <div className="flex flex-col min-w-0 flex-1">
                        <h3 className="truncate font-bold text-sm text-gray-900" title={formatInventoryItemName(item)}>{formatInventoryItemName(item)}</h3>

                        <div className="flex flex-wrap gap-1.5 mt-1">
                            {itemDetails?.weight !== undefined && (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 text-[10px] font-medium" title="Weight">
                                    <Weight size={10} /> {/ration/i.test(item.name) ? '4 rations/slot' : `${itemDetails.weight} slots/unit`}
                                </span>
                            )}

                            {itemDetails?.damage && (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-red-50 text-red-700 text-[10px] font-bold" title="Damage">
                                    <Sword size={10} /> {itemDetails.damage}
                                </span>
                            )}
                            {itemDetails?.armor_rating && (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 text-[10px] font-bold" title="Armor Rating">
                                    <Shield size={10} /> {itemDetails.armor_rating}
                                </span>
                            )}
                            {itemDetails?.range && (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 text-[10px] font-medium" title="Range">
                                    <Target size={10} /> {formatItemAttackRange(itemDetails.range, getStrengthFromCharacter(character))}
                                </span>
                            )}
                        </div>
                    </div>

                    <div className="flex items-center gap-1 flex-shrink-0">
                        {isEquippable ? (
                            <Button variant="secondary" size="sm" icon={CheckSquare} onClick={() => handleEquipItem(item)} className="h-8 text-xs px-3">
                                Equip
                            </Button>
                        ) : isUsable ? (
                            <Button variant="outline" size="sm" icon={MinusCircle} onClick={() => handleUseItem(item)} className="h-8 text-xs px-3">
                                Use
                            </Button>
                        ) : null}

                        {description && (
                            <button
                                type="button"
                                onClick={() => setExpandedItemId(isDetailsExpanded ? null : (item.id ?? null))}
                                aria-expanded={isDetailsExpanded}
                                aria-label={`${isDetailsExpanded ? 'Hide' : 'Show'} details for ${item.name}`}
                                className="flex min-h-9 items-center gap-1 rounded-lg px-2 text-xs font-bold text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-800"
                            >
                                Details <ChevronDown size={14} className={`transition-transform ${isDetailsExpanded ? 'rotate-180' : ''}`} />
                            </button>
                        )}

                        <div className="relative">
                            <button type="button" onClick={toggleMenu} aria-expanded={isMenuOpen} aria-label={`More actions for ${item.name}`} className="p-2 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg transition-colors">
                                <MoreVertical size={16} />
                            </button>
                        </div>
                    </div>
                </div>

                {isMenuOpen && (
                    <div className="rounded-lg border border-gray-200 bg-gray-50 p-1.5 shadow-inner">
                        <div className="flex flex-wrap gap-1">
                                    {/* Move Actions */}
                                    {(moveTargets.length > 0 || canMoveToMain) && (
                                        <>
                                            <div className="w-full px-2 py-1 text-[10px] font-bold text-gray-400 uppercase tracking-wider">
                                                Move To...
                                            </div>
                                            {item.quantity > 1 && (
                                                <label data-keep-menu className="flex w-full items-center gap-2 px-2 text-xs text-gray-600">
                                                    Amount
                                                    <input type="number" min={1} max={item.quantity} value={Math.min(moveQuantity ?? item.quantity, item.quantity)} onChange={(e) => setMoveQuantity(Math.min(item.quantity, Math.max(1, Math.floor(Number(e.target.value)) || 1)))} className="w-16 rounded border border-gray-300 px-2 py-1 text-xs" />
                                                    <span className="text-gray-400">of {item.quantity}</span>
                                                </label>
                                            )}
                                            {canMoveToMain && (
                                                <button type="button" onClick={(e) => { e.stopPropagation(); setMenuOpenId(null); handleMoveItemToContainer(item, null, moveQuantity ?? undefined); setMoveQuantity(null); }} className="flex min-h-9 items-center gap-2 rounded-md bg-white px-3 py-2 text-xs font-medium text-indigo-600 transition-colors hover:bg-indigo-50">
                                                    <Package size={14} /> Main Inventory
                                                </button>
                                            )}
                                            {moveTargets.map((c: InventoryItem) => (
                                                <button type="button" key={c.id} onClick={(e) => { e.stopPropagation(); setMenuOpenId(null); handleMoveItemToContainer(item, c.id!, moveQuantity ?? undefined); setMoveQuantity(null); }} className="flex min-h-9 items-center gap-2 rounded-md bg-white px-3 py-2 text-xs font-medium text-gray-700 transition-colors hover:bg-indigo-50">
                                                    <Backpack size={14} /> {c.name}
                                                </button>
                                            ))}
                                        </>
                                    )}

                            <button type="button" onClick={(e) => { e.stopPropagation(); setMenuOpenId(null); handleDropItem(item); }} className="ml-auto flex min-h-9 items-center gap-2 rounded-md bg-white px-3 py-2 text-xs font-medium text-red-600 transition-colors hover:bg-red-50"><Trash2 size={14} /> Drop</button>
                        </div>
                    </div>
                )}

                {isVehicle && (
                    <p className="text-[11px] text-gray-500">Vehicles belong to the party: put it in the party stash to load cargo onto it.</p>
                )}
                {description && isDetailsExpanded && (
                    <div className="text-xs text-gray-600 leading-relaxed italic border-t border-gray-100 pt-2">
                        {description}
                    </div>
                )}
            </div>
        );
    };

    return (
        <>
            {/* Animal Selector Modal */}
            {animalSelector && (
                <AccessibleDialog
                    onClose={() => {
                        const eq = structuredClone(character.equipment);
                        eq.inventory = mergeIntoInventory(eq.inventory, animalSelector.item);
                        handleUpdateEquipment(eq);
                        setAnimalSelector(null);
                    }}
                    title={`Equip ${animalSelector.item.name}`}
                    description="Choose which animal carries this item."
                    size="sm"
                    layer="nested"
                    bodyClassName="p-6"
                >
                        <div className="space-y-2 mb-6">
                            {animalSelector.candidates.map(animal => (
                                <button
                                    key={animal.id}
                                    onClick={() => {
                                        const newItem = { ...animalSelector.item, equippedOn: animal.id };
                                        const eq = structuredClone(character.equipment);
                                        eq.equipped.containers.push(newItem);
                                        handleUpdateEquipment(eq);
                                        setAnimalSelector(null);
                                    }}
                                    className="w-full text-left px-4 py-3 bg-gray-50 hover:bg-indigo-50 border border-gray-200 hover:border-indigo-200 rounded-lg transition-all flex items-center justify-between group"
                                >
                                    <span className="font-medium text-gray-700 group-hover:text-indigo-700">{animal.name}</span>
                                    <CheckSquare size={16} className="text-gray-300 group-hover:text-indigo-500" />
                                </button>
                            ))}
                        </div>
                        <Button
                            variant="ghost"
                            className="w-full"
                            onClick={() => {
                                // Cancel: Put item back in inventory
                                const eq = structuredClone(character.equipment);
                                eq.inventory = mergeIntoInventory(eq.inventory, animalSelector.item);
                                handleUpdateEquipment(eq);
                                setAnimalSelector(null);
                            }}
                        >
                            Cancel
                        </Button>
                </AccessibleDialog>
            )}

            {itemToDelete && (
                <AccessibleDialog
                    onClose={() => setItemToDelete(null)}
                    title="Drop item?"
                    description={<>Are you sure you want to drop <strong>{itemToDelete.name}</strong>? {itemToDelete.quantity > 1 ? 'One unit will be removed.' : 'This cannot be undone.'}</>}
                    icon={<Trash2 className="h-6 w-6 text-red-600" />}
                    size="sm"
                    layer="critical"
                    bodyClassName="p-6"
                >
                    <div className="grid grid-cols-2 gap-3">
                        <Button variant="ghost" onClick={() => setItemToDelete(null)}>Cancel</Button>
                        <Button variant="danger" onClick={confirmDropItem}>Confirm</Button>
                    </div>
                </AccessibleDialog>
            )}
            <AccessibleDialog
                onClose={onClose}
                closeDisabled={checkoutBusy}
                title="Inventory"
                ariaLabel="Character inventory"
                size="xl"
                fullScreenMobile
                hideHeader
                initialFocusRef={closeButtonRef}
                panelClassName="inventory-modal-shell md:h-[90dvh] md:max-w-4xl"
                bodyClassName="relative flex flex-col overflow-hidden"
            >
                    <div className="inventory-modal-header px-4 py-3 border-b flex items-center justify-between bg-white z-20">
                        <div className="inventory-modal-heading flex items-center gap-3"><div className="p-2 bg-indigo-50 text-indigo-600 rounded-xl hidden sm:block"><Package size={20} /></div><div><h2 className="text-lg font-bold text-gray-900 leading-tight">Inventory</h2><div className="flex items-center gap-2 mt-0.5"><span className="text-xs text-gray-500 font-medium">{encumbrance.load} / {encumbrance.capacity} Load</span>{encumbrance.isEncumbered && <HeavyEncumbranceIndicator load={encumbrance.load} capacity={encumbrance.capacity} />}</div></div></div>
                        <div className="inventory-modal-toolbar flex items-center gap-2"><button type="button" disabled={checkoutBusy} onClick={() => setActivePanel('wallet')} aria-label="Open wallet" className="flex min-h-10 items-center gap-1.5 px-3 py-1.5 bg-amber-100 text-amber-800 rounded-full text-xs font-bold hover:bg-amber-200 transition-colors disabled:opacity-50"><Coins size={14} />{formatCost(character.equipment?.money || {})}</button><div className="h-8 w-px bg-gray-200 mx-1"></div><button ref={closeButtonRef} type="button" disabled={checkoutBusy} onClick={onClose} aria-label="Close inventory" className="flex h-10 w-10 items-center justify-center bg-gray-100 hover:bg-gray-200 text-gray-600 rounded-full transition-colors disabled:opacity-50"><X size={20} /></button></div>
                    </div>
                    {activePanel === 'main' ? (
                    <>
                    <div className="inventory-modal-tabs px-4 py-2 bg-white border-b flex gap-2" role="tablist" aria-label="Inventory sections"><button type="button" role="tab" aria-selected={activeTab === 'inventory'} onClick={() => setActiveTab('inventory')} className={`inventory-main-tab flex-1 py-2 text-sm font-bold rounded-lg transition-colors ${activeTab === 'inventory' ? 'bg-indigo-600 text-white shadow-md' : 'bg-gray-50 text-gray-600 hover:bg-gray-100'}`}>My Gear</button><button type="button" role="tab" aria-selected={activeTab === 'shop'} onClick={() => setActiveTab('shop')} className={`inventory-main-tab flex-1 py-2 text-sm font-bold rounded-lg transition-colors ${activeTab === 'shop' ? 'bg-indigo-600 text-white shadow-md' : 'bg-gray-50 text-gray-600 hover:bg-gray-100'}`}>Shop</button></div>
                    <div className="inventory-modal-body flex-1 overflow-y-auto bg-gray-50/50 relative">
                        {activeTab === 'inventory' && (
                            <div className="inventory-tab-body pb-4">
                                {renderLoadout()}
                                <div className="border-b bg-indigo-50/50 px-4 py-2 text-xs text-gray-600" aria-label="Encumbrance breakdown">
                                    <p><strong>{encumbrance.load} carried slots / {encumbrance.capacity} capacity</strong> · STR {getStrengthFromCharacter(character)} → {encumbrance.baseCapacity} base{encumbrance.capacityBonuses.map((bonus, index) => <span key={bonus.id || index}> + {bonus.slots} {bonus.name}</span>)}{encumbrance.coinLoad > 0 && <span> · coins take {encumbrance.coinLoad} {encumbrance.coinLoad === 1 ? 'slot' : 'slots'}</span>}</p>
                                    <p className="mt-1">Worn equipment is excluded. A carried chest or basket counts, and so do its contents; mount cargo and things set down do not.</p>
                                    {encumbrance.unresolvedContainerItemIds.length > 0 && <p className="mt-1 text-amber-800">Some items reference missing containers. They are shown in Main Inventory and still count unless explicitly stored elsewhere.</p>}
                                </div>

                                <div className="inventory-quick-actions flex items-center justify-between gap-3 border-b border-gray-200 bg-white px-4 py-2">
                                    <p className="text-xs text-gray-500">Record provisions gathered during play.</p>
                                    <button type="button" onClick={() => setActivePanel('forage')} className="flex min-h-10 shrink-0 items-center gap-2 rounded-lg bg-green-600 px-4 py-2 text-sm font-bold text-white shadow-sm transition-colors hover:bg-green-700">
                                        <Utensils size={16} /> Forage
                                    </button>
                                </div>

                                {/* STORAGE TABS */}
                                <div className="inventory-storage-tabs px-4 pb-0 pt-2 bg-slate-50 border-b border-gray-200 overflow-x-auto flex gap-2 no-scrollbar">
                                    <button
                                        onClick={() => setActiveInventoryTab('main')}
                                        className={`flex items-center gap-2 px-3 py-2 text-xs font-bold whitespace-nowrap border-b-2 transition-all ${activeInventoryTab === 'main' ? 'border-indigo-600 text-indigo-700 bg-indigo-50/50' : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-100/50'}`}
                                    >
                                        <Package size={14} /> Main Inventory
                                    </button>
                                    {(character.equipment.inventory || []).some((item: InventoryItem) => item.id && encumbrance.itemLocations[item.id] === 'external' && (!item.containerId || !encumbrance.containerStats[item.containerId])) && (
                                        <button type="button" onClick={() => setActiveInventoryTab('external')} className={`flex items-center gap-2 px-3 py-2 text-xs font-bold whitespace-nowrap border-b-2 ${activeInventoryTab === 'external' ? 'border-indigo-600 text-indigo-700' : 'border-transparent text-gray-500'}`}><Anchor size={14} /> Items stored elsewhere</button>
                                    )}

                                    {/* Render tabs for all storage providers (Containers + Animals) */}
                                    {(() => {
                                        const eq = character.equipment?.equipped;
                                        // Filter for actual STORAGE containers + Animals
                                        const storageTabs = [
                                            ...(eq?.containers || []),
                                            ...(eq?.animals || [])
                                        ].filter(c => c.id && encumbrance.containerStats[c.id]);

                                        return storageTabs.map(tab => {
                                            const isActive = activeInventoryTab === tab.id;
                                            const unequipType = eq?.animals?.some((a: InventoryItem) => a.id === tab.id) ? 'animal' : 'container';

                                            return (
                                                <div
                                                    key={tab.id}
                                                    className={`group relative flex items-center text-xs font-bold whitespace-nowrap border-b-2 transition-all ${isActive ? 'border-indigo-600 text-indigo-700 bg-indigo-50/50' : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-100/50'}`}
                                                >
                                                    <button type="button" onClick={() => setActiveInventoryTab(tab.id!)} aria-label={`Open ${tab.name} storage`} aria-pressed={isActive} className="flex items-center gap-2 pl-3 pr-8 py-2">
                                                    {unequipType === 'animal' ? <Anchor size={14} /> : <Backpack size={14} />}
                                                    {tab.name}
                                                    <span className="text-[9px] font-normal opacity-70">{encumbrance.containerStats[tab.id!]?.storageKind === 'carried' ? 'Carried' : encumbrance.containerStats[tab.id!]?.storageKind === 'mount' ? 'Mount' : 'Stored'}</span>
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            if (confirm(`Unequip ${tab.name}? Items inside will be moved to Main Inventory.`)) {
                                                                handleUnequipItem(tab.name, unequipType, tab.id);
                                                                if (isActive) setActiveInventoryTab('main');
                                                            }
                                                        }}
                                                        className={`absolute right-1 p-1 rounded-full hover:bg-red-100 hover:text-red-600 ${isActive ? 'text-indigo-400' : 'text-gray-300'}`}
                                                        aria-label={`Unequip ${tab.name}`}
                                                    >
                                                        <X size={12} />
                                                    </button>
                                                </div>
                                            );
                                        });
                                    })()}
                                </div>

                                <div className="inventory-pane p-4">
                                    <div className="inventory-search relative mb-4">
                                        <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 w-5 h-5" />
                                        <input
                                            type="text"
                                            placeholder="Filter my items..."
                                            value={inventorySearch}
                                            onChange={(e) => setInventorySearch(e.target.value)}
                                            className="w-full pl-10 pr-10 py-3 bg-white border border-gray-200 rounded-xl text-sm shadow-sm focus:ring-2 focus:ring-indigo-500 outline-none touch-manipulation"
                                        />
                                        {inventorySearch && (
                                            <button onClick={clearInventorySearch} className="absolute right-2 top-1/2 -translate-y-1/2 p-2 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-full">
                                                <X size={16} />
                                            </button>
                                        )}
                                    </div>
                                    <div className="inventory-list space-y-3">
                                        {(() => {
                                            const allItems = (character.equipment?.inventory || []).filter((item: InventoryItem) => item?.name && item.name.toLowerCase().includes(inventorySearch.toLowerCase()));

                                            // FILTER LIST BASED ON ACTIVE TAB
                                            const currentItems = allItems.filter((item: InventoryItem) => {
                                                const looseItem = !item.containerId || !encumbrance.containerStats[item.containerId];
                                                const external = item.id && encumbrance.itemLocations[item.id] === 'external';
                                                if (activeInventoryTab === 'main') return looseItem && !external;
                                                if (activeInventoryTab === 'external') return looseItem && external;
                                                return item.containerId === activeInventoryTab;
                                            });

                                            // Get stats for current tab
                                            let currentStats = { load: encumbrance.load, capacity: encumbrance.capacity };
                                            if (activeInventoryTab !== 'main' && activeInventoryTab !== 'external') {
                                                currentStats = encumbrance.containerStats?.[activeInventoryTab] || { load: 0, capacity: 10 };
                                            }

                                            return (
                                                <>
                                                    {/* Context Header for Current View */}
                                                    <div className="flex items-center justify-between mb-4">
                                                        <h3 className="text-xs font-bold text-gray-400 uppercase tracking-widest">
                                                            {activeInventoryTab === 'main' ? "Items Carried" : activeInventoryTab === 'external' ? 'Items stored elsewhere' : "Container Contents"}
                                                        </h3>
                                                        <div className={`px-2 py-0.5 rounded text-[10px] font-bold border ${currentStats.load > currentStats.capacity ? 'bg-red-50 text-red-600 border-red-100' : 'bg-white text-gray-500 border-gray-200'}`}>
                                                            {activeInventoryTab === 'external' ? 'Excluded from carried load' : `LOAD: ${currentStats.load} / ${currentStats.capacity}`}
                                                        </div>
                                                    </div>
                                                    {activeInventoryTab !== 'main' && activeInventoryTab !== 'external' && <p className="mb-3 text-xs text-gray-500">{encumbrance.containerStats[activeInventoryTab]?.countsTowardCarriedLoad ? 'These contents also count toward your total carried load.' : 'These contents are carried by a mount or stored elsewhere and do not count toward your load.'}</p>}

                                                    {currentItems.length === 0 ? (
                                                        <div className="text-center py-8 border-2 border-dashed border-gray-100 rounded-lg">
                                                            <p className="text-gray-300 text-sm italic">Empty</p>
                                                            {activeInventoryTab !== 'main' && (
                                                                <p className="text-[10px] text-gray-400 mt-1">Move items here using the item menu.</p>
                                                            )}
                                                        </div>
                                                    ) : (
                                                        (() => {
                                                            const tinyItems: InventoryItem[] = [];
                                                            const carriedItems: InventoryItem[] = [];
                                                            currentItems.forEach((item: InventoryItem) => {
                                                                const details = getItemData(item);
                                                                if (details?.weight === 0) {
                                                                    tinyItems.push(item);
                                                                } else {
                                                                    carriedItems.push(item);
                                                                }
                                                            });

                                                            return (
                                                                <div className="space-y-3">
                                                                    {carriedItems.map(item => renderInventoryRow(item, getItemData(item)))}

                                                                    {tinyItems.length > 0 && (
                                                                        <div className="mt-6 pt-4 border-t border-gray-100">
                                                                            <h4 className="font-bold text-[10px] text-gray-400 uppercase tracking-widest mb-3 flex items-center gap-2">
                                                                                <Feather size={12} /> Tiny Items <span className="text-gray-300 font-normal normal-case ml-auto">{tinyItems.length} items</span>
                                                                            </h4>
                                                                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                                                                {tinyItems.map(item => renderInventoryRow(item, getItemData(item)))}
                                                                            </div>
                                                                        </div>
                                                                    )}
                                                                </div>
                                                            );
                                                        })()
                                                    )}
                                                </>
                                            );
                                        })()}
                                    </div>
                                </div>
                            </div>
                        )}
                        {activeTab === 'shop' && (
                            <div className="shop-pane p-4 min-h-full flex flex-col">

                                {/* Universal Shop Search Bar */}
                                <div className="shop-search relative mb-6 flex-shrink-0">
                                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 w-5 h-5" />
                                    <input
                                        type="text"
                                        placeholder="Search everything in shop..."
                                        value={shopSearch}
                                        onChange={(e) => setShopSearch(e.target.value)}
                                        className="w-full pl-10 pr-10 py-3 bg-white border border-gray-200 rounded-xl text-sm shadow-sm focus:ring-2 focus:ring-indigo-500 outline-none touch-manipulation"
                                    />
                                    {shopSearch && (
                                        <button onClick={clearShopSearch} className="absolute right-2 top-1/2 -translate-y-1/2 p-2 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-full">
                                            <X size={16} />
                                        </button>
                                    )}
                                </div>

                                {/* Search Results (Global) */}
                                {shopSearch ? (
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                        {allGameItems
                                            .filter(item => !item.is_custom && !item.always_available && item.name.toLowerCase().includes(shopSearch.toLowerCase()))
                                            .sort((a, b) => a.name.localeCompare(b.name))
                                            .map(item => <ShopItemCard key={item.id} item={item} onAdd={handleAddToCart} characterStrength={getStrengthFromCharacter(character)} />)
                                        }
                                        {allGameItems.filter(item => !item.is_custom && !item.always_available && item.name.toLowerCase().includes(shopSearch.toLowerCase())).length === 0 && (
                                            <div className="col-span-full text-center py-10 text-gray-400">
                                                <Search size={32} className="mx-auto mb-2 opacity-30" />
                                                <p>No items found matching "{shopSearch}"</p>
                                            </div>
                                        )}
                                    </div>
                                ) : (
                                    // Browse Mode (Categories)
                                    <>
                                        {!selectedShopGroup ? (
                                            // Main Categories Grid
                                            <div className="shop-group-grid grid grid-cols-2 md:grid-cols-3 gap-4 animate-in fade-in slide-in-from-bottom-2 duration-300">
                                                {shopGroups.map(g => (
                                                    <button
                                                        key={g.name}
                                                        onClick={() => setSelectedShopGroup(g)}
                                                        className="flex flex-col items-center justify-center p-6 bg-white border border-gray-200 rounded-xl hover:border-indigo-500 hover:shadow-md transition-all group active:scale-95"
                                                    >
                                                        <g.Icon className="w-8 h-8 text-gray-400 group-hover:text-indigo-600 mb-3 transition-colors" />
                                                        <span className="font-bold text-gray-700 text-sm text-center">{g.name}</span>
                                                    </button>
                                                ))}
                                            </div>
                                        ) : (
                                            // Selected Category View
                                            <div className="flex flex-col h-full animate-in fade-in zoom-in-95 duration-200">

                                                {/* Header & Back Button */}
                                                <div className="shop-category-header flex items-center gap-3 mb-4">
                                                    <button onClick={() => setSelectedShopGroup(null)} className="p-2 bg-white border rounded-lg hover:bg-gray-50 text-gray-600">
                                                        <ArrowLeft size={18} />
                                                    </button>
                                                    <h3 className="font-bold text-lg text-gray-800 flex items-center gap-2">
                                                        <selectedShopGroup.Icon size={20} className="text-indigo-600" />
                                                        {selectedShopGroup.name}
                                                    </h3>
                                                </div>

                                                {/* Sub-Category Filter Tabs */}
                                                <div className="shop-subtabs flex items-center gap-2 mb-4 overflow-x-auto pb-2 no-scrollbar -mx-4 px-4 sm:mx-0 sm:px-0">
                                                    <button
                                                        onClick={() => setActiveShopSubCategory(null)}
                                                        className={`whitespace-nowrap px-4 py-1.5 rounded-full text-xs font-bold transition-colors border ${!activeShopSubCategory ? 'bg-gray-800 text-white border-gray-800' : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'}`}
                                                    >
                                                        All
                                                    </button>
                                                    {selectedShopGroup.categories.map((cat: string) => (
                                                        <button
                                                            key={cat}
                                                            onClick={() => setActiveShopSubCategory(cat)}
                                                            className={`whitespace-nowrap px-4 py-1.5 rounded-full text-xs font-bold transition-colors border ${activeShopSubCategory === cat ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'}`}
                                                        >
                                                            {formatCategoryLabel(cat)}
                                                        </button>
                                                    ))}
                                                </div>

                                                {/* Sorting & Results */}
                                                <div className="flex justify-end mb-3">
                                                    <div className="relative">
                                                        <select value={sortOrder} onChange={(e) => setSortOrder(e.target.value)} className="appearance-none bg-transparent text-xs font-bold text-gray-500 py-1 pr-6 focus:outline-none cursor-pointer">
                                                            <option value="name-asc">Name (A-Z)</option>
                                                            <option value="name-desc">Name (Z-A)</option>
                                                            <option value="cost-asc">Price (Low)</option>
                                                            <option value="cost-desc">Price (High)</option>
                                                        </select>
                                                        <ChevronDown className="absolute right-0 top-1/2 -translate-y-1/2 w-3 h-3 text-gray-400 pointer-events-none" />
                                                    </div>
                                                </div>

                                                <div className="shop-item-grid grid grid-cols-1 sm:grid-cols-2 gap-3 pb-20">
                                                    {allGameItems
                                                        .filter(item => {
                                                            if (item.is_custom || item.always_available) return false;
                                                            // Filter by Group Categories
                                                            if (!selectedShopGroup.categories.includes(item.category?.toUpperCase())) return false;
                                                            // Filter by specific sub-category tab if active
                                                            if (activeShopSubCategory && item.category?.toUpperCase() !== activeShopSubCategory) return false;
                                                            return true;
                                                        })
                                                        .sort((a, b) => {
                                                            const costA = shopPriceInCopper(a) ?? Infinity;
                                                            const costB = shopPriceInCopper(b) ?? Infinity;
                                                            switch (sortOrder) {
                                                                case 'cost-asc': return costA - costB;
                                                                case 'cost-desc': return costB - costA;
                                                                case 'name-desc': return b.name.localeCompare(a.name);
                                                                case 'name-asc': default: return a.name.localeCompare(b.name);
                                                            }
                                                        })
                                                        .map(item => <ShopItemCard key={item.id} item={item} onAdd={handleAddToCart} characterStrength={getStrengthFromCharacter(character)} />)
                                                    }
                                                </div>
                                            </div>
                                        )}
                                    </>
                                )}
                            </div>
                        )}
                    </div>
                    {activeTab === 'shop' && <div className="flex shrink-0 items-center justify-between gap-3 border-t bg-white px-4 py-3">
                        <div aria-live="polite" className="min-w-0 text-xs text-gray-500"><p className="font-bold text-gray-800">Cart · {cart.reduce((sum, line) => sum + line.quantity, 0)} purchases</p><p>{formatCost(copperToCurrency(shopCartTotal(cart) ?? 0))} total · not purchased yet</p></div>
                        <Button type="button" icon={ShoppingCart} onClick={() => { setCheckoutError(null); setActivePanel('cart'); }}>Review cart</Button>
                    </div>}
                    {purchaseNotice && <p role="status" className="shrink-0 border-t bg-green-50 px-4 py-2 text-xs text-green-800">{purchaseNotice}</p>}
                    </>
                    ) : (
                        <div className="min-h-0 flex-1 overflow-hidden">
                            {activePanel === 'cart' ? (
                                <ShopCartPanel lines={cart} money={character.equipment.money || { gold: 0, silver: 0, copper: 0 }} busy={checkoutBusy} error={checkoutError}
                                    onBack={() => setActivePanel('main')}
                                    onQuantity={(id, quantity) => { setCheckoutError(null); setCart(lines => lines.map(line => line.item.id === id ? { ...line, quantity: Math.min(999, Math.max(1, quantity)) } : line)); }}
                                    onRemove={id => { setCheckoutError(null); setCart(lines => lines.filter(line => line.item.id !== id)); }}
                                    onClear={() => { setCheckoutError(null); setCart([]); }}
                                    onConfirm={handleConfirmPurchase} />
                            ) : activePanel === 'wallet' ? (
                                <MoneyManagementPanel
                                    onBack={() => setActivePanel('main')}
                                    currentMoney={character.equipment?.money || {}}
                                    onUpdateMoney={(newMoney: Character['equipment']['money']) => handleUpdateEquipment({ ...character.equipment, money: newMoney })}
                                />
                            ) : (
                                <ForagePanel onBack={() => setActivePanel('main')} onAdd={handleAddRations} />
                            )}
                        </div>
                    )}
            </AccessibleDialog>
            <style>{`
              @media (orientation: landscape) and (max-width: 932px) and (max-height: 540px) {
                .shop-cart-header {
                  padding: 0.45rem 0.8rem;
                }

                .shop-cart-footer {
                  display: grid;
                  grid-template-columns: minmax(0, 1fr) minmax(12rem, 0.7fr);
                  gap: 0.4rem 1rem;
                  align-items: center;
                  padding: 0.45rem 0.8rem;
                }

                .shop-cart-footer > * {
                  margin-top: 0;
                }

                .shop-cart-footer > button {
                  grid-column: 2;
                  grid-row: 1;
                }

                .shop-cart-footer > [role="alert"] {
                  grid-column: 1 / -1;
                }

                .inventory-modal-shell {
                  border-radius: 0;
                }

                .inventory-modal-header {
                  padding: 0.65rem 0.8rem;
                }

                .inventory-modal-heading {
                  gap: 0.55rem;
                }

                .inventory-modal-heading h2 {
                  font-size: 1rem;
                }

                .inventory-modal-heading .text-xs {
                  font-size: 0.65rem;
                }

                .inventory-modal-toolbar {
                  gap: 0.35rem;
                }

                .inventory-modal-toolbar button {
                  padding-top: 0.45rem;
                  padding-bottom: 0.45rem;
                }

                .inventory-modal-tabs {
                  padding: 0.45rem 0.8rem;
                }

                .inventory-main-tab {
                  padding-top: 0.45rem;
                  padding-bottom: 0.45rem;
                  font-size: 0.75rem;
                }

                .inventory-tab-body {
                  padding-bottom: 4rem;
                }

                .inventory-pane,
                .shop-pane {
                  padding: 0.8rem;
                }

                .inventory-search,
                .shop-search {
                  margin-bottom: 0.75rem;
                }

                .inventory-search input,
                .shop-search input {
                  padding-top: 0.6rem;
                  padding-bottom: 0.6rem;
                  font-size: 0.78rem;
                }

                .inventory-storage-tabs {
                  padding-left: 0.8rem;
                  padding-right: 0.8rem;
                  padding-top: 0.45rem;
                }

                .inventory-storage-tabs button,
                .inventory-storage-tabs div[role="button"] {
                  padding-left: 0.6rem;
                  padding-right: 1.6rem;
                  padding-top: 0.45rem;
                  padding-bottom: 0.45rem;
                  font-size: 0.68rem;
                }

                .inventory-list,
                .shop-item-grid {
                  gap: 0.55rem;
                }

                .shop-group-grid {
                  gap: 0.7rem;
                }

                .shop-group-grid button {
                  padding: 1rem 0.75rem;
                }

                .shop-category-header {
                  margin-bottom: 0.75rem;
                }

                .shop-subtabs {
                  margin-bottom: 0.7rem;
                }

                .inventory-modal-body .grid.grid-cols-2.md\\:grid-cols-5 {
                  gap: 0.45rem;
                  margin-bottom: 0.45rem;
                }

                .inventory-modal-body .grid.grid-cols-2.md\\:grid-cols-5 > div {
                  padding: 0.45rem;
                }

                .inventory-modal-body .grid.grid-cols-2.md\\:grid-cols-5 .text-xs,
                .inventory-modal-body .grid.grid-cols-2.md\\:grid-cols-5 .text-\\[10px\\] {
                  font-size: 0.55rem;
                }

                .inventory-modal-body .grid.grid-cols-2.md\\:grid-cols-5 .text-sm {
                  font-size: 0.7rem;
                  line-height: 0.95rem;
                }

                .inventory-modal-body .p-3.border.border-gray-200.rounded-xl {
                  padding: 0.65rem;
                  gap: 0.55rem;
                }

                .inventory-modal-body .p-3.border.border-gray-200.rounded-xl .text-sm {
                  font-size: 0.78rem;
                  line-height: 1rem;
                }

                .inventory-modal-body .p-3.border.border-gray-200.rounded-xl .h-8 {
                  height: 1.8rem;
                }

                .inventory-modal-body .p-3.border.border-gray-200.rounded-xl .text-xs {
                  font-size: 0.68rem;
                }

                .inventory-modal-body .p-3.border.border-gray-200.rounded-xl .text-\\[10px\\] {
                  font-size: 0.52rem;
                }
              }
            `}</style>
        </>
    );
}
