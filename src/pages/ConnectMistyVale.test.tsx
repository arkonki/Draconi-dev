import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectMistyVale } from './ConnectMistyVale';
import { createGameCode, fetchGameCharacters, fetchGameStatus } from '../lib/api/mistyVale';
import { isHandheld } from '../lib/handheld';

vi.mock('../contexts/useAuth', () => ({ useAuth: () => ({ user: { id: 'u1', user_metadata: { username: 'ann' } } }) }));
vi.mock('../lib/handheld', () => ({ isHandheld: vi.fn() }));
vi.mock('../lib/api/mistyVale', async (actual) => ({
  ...(await actual<typeof import('../lib/api/mistyVale')>()),
  fetchGameStatus: vi.fn(),
  fetchGameCharacters: vi.fn(),
  createGameCode: vi.fn(),
}));

const origin = 'https://game.example.com';
const back = `${origin}/draconi/tagasi?code=c&state=s`;
const access = { enabled: true, allowed: true, consented: true, origin };

function open(address = '/connect/misty-vale?state=s&challenge=c') {
  const go = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[address]}><ConnectMistyVale go={go} /></MemoryRouter>
    </QueryClientProvider>,
  );
  return go;
}

describe('the way into Misty Vale', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isHandheld).mockReturnValue(false);
    vi.mocked(createGameCode).mockResolvedValue({ redirect: back });
    vi.mocked(fetchGameStatus).mockResolvedValue(access);
  });

  it('goes straight on for someone who has agreed before', async () => {
    const go = open();
    await waitFor(() => expect(go).toHaveBeenCalledWith(back));
    expect(createGameCode).toHaveBeenCalledTimes(1);
    expect(createGameCode).toHaveBeenCalledWith({ state: 's', challenge: 'c', consent: false, character: null });
    expect(fetchGameCharacters).not.toHaveBeenCalled();
  });

  it('asks the first time', async () => {
    vi.mocked(fetchGameStatus).mockResolvedValue({ ...access, consented: false });
    const go = open();
    const button = await screen.findByRole('button', { name: 'Continue to the game' });
    expect(createGameCode).not.toHaveBeenCalled();
    fireEvent.click(button);
    await waitFor(() => expect(go).toHaveBeenCalledWith(back));
    expect(createGameCode).toHaveBeenCalledWith({ state: 's', challenge: 'c', consent: true, character: null });
  });

  it('explains missing access and a missing connection', async () => {
    vi.mocked(fetchGameStatus).mockResolvedValue({ ...access, allowed: false, origin: null });
    open();
    expect(await screen.findByText(/does not have access/)).toBeInTheDocument();
    vi.mocked(fetchGameStatus).mockResolvedValue({ enabled: false, allowed: false, consented: false, origin: null });
    open();
    expect(await screen.findByText(/not connected/)).toBeInTheDocument();
    expect(createGameCode).not.toHaveBeenCalled();
  });

  it('sends nobody to the game from a phone', async () => {
    vi.mocked(isHandheld).mockReturnValue(true);
    const go = open();
    expect(await screen.findByText(/computers only/)).toBeInTheDocument();
    expect(createGameCode).not.toHaveBeenCalled();
    expect(go).not.toHaveBeenCalled();
  });

  it('starts from the game when the link is incomplete or fails', async () => {
    const go = open('/connect/misty-vale');
    fireEvent.click(await screen.findByRole('button', { name: 'Play Misty Vale' }));
    expect(go).toHaveBeenCalledWith(`${origin}/draconi`);
    vi.mocked(createGameCode).mockRejectedValue(new Error('No luck'));
    open();
    expect(await screen.findByText('No luck')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  describe('with a character', () => {
    const thora = { id: 'c1', name: 'Thora', kin: 'Dwarf', profession: 'Knight', age: 'Old', problem: null };
    const morg = { id: 'c2', name: 'Morg', kin: 'Orc', profession: 'Knight', age: 'Adult', problem: 'The game has no Orc yet.' };
    const link = '/connect/misty-vale?state=s&challenge=c&character=';
    beforeEach(() => vi.mocked(fetchGameCharacters).mockResolvedValue([thora, morg]));

    it('asks who comes along, also someone who has agreed before', async () => {
      const go = open(`${link}1`);
      const take = await screen.findByRole('button', { name: 'Take along to the game' });
      expect(await screen.findByRole('radio', { name: /Morg/ })).toBeDisabled();
      expect(screen.getByText('The game has no Orc yet.')).toBeInTheDocument();
      expect(take).toBeDisabled();
      fireEvent.click(screen.getByRole('radio', { name: /Thora/ }));
      fireEvent.click(take);
      await waitFor(() => expect(go).toHaveBeenCalledWith(back));
      expect(createGameCode).toHaveBeenCalledExactlyOnceWith({ state: 's', challenge: 'c', consent: false, character: 'c1' });
    });

    it('has the one of the link ready, but not one that cannot go', async () => {
      open(`${link}c1`);
      expect(await screen.findByRole('radio', { name: /Thora/ })).toBeChecked();
      expect(createGameCode).not.toHaveBeenCalled();
    });

    it('leaves one that cannot go unpicked, and lets them go on without', async () => {
      const go = open(`${link}c2`);
      expect(await screen.findByRole('radio', { name: /Morg/ })).not.toBeChecked();
      fireEvent.click(screen.getByRole('button', { name: 'Go on without' }));
      await waitFor(() => expect(go).toHaveBeenCalledWith(back));
      expect(createGameCode).toHaveBeenCalledWith({ state: 's', challenge: 'c', consent: false, character: null });
    });

    it('agrees and picks in one go the first time', async () => {
      vi.mocked(fetchGameStatus).mockResolvedValue({ ...access, consented: false });
      open(`${link}c1`);
      expect(await screen.findByText(/will see your username/)).toBeInTheDocument();
      await screen.findByRole('radio', { name: /Thora/ });
      fireEvent.click(screen.getByRole('button', { name: 'Take along to the game' }));
      await waitFor(() => expect(createGameCode).toHaveBeenCalledWith({ state: 's', challenge: 'c', consent: true, character: 'c1' }));
    });

    it('says so when there are none', async () => {
      vi.mocked(fetchGameCharacters).mockResolvedValue([]);
      open(`${link}1`);
      expect(await screen.findByText(/no characters here yet/)).toBeInTheDocument();
    });
  });
});
