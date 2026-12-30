import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectMistyVale } from './ConnectMistyVale';
import { createGameCode, fetchGameStatus } from '../lib/api/mistyVale';
import { isHandheld } from '../lib/handheld';

vi.mock('../contexts/useAuth', () => ({ useAuth: () => ({ user: { id: 'u1', user_metadata: { username: 'ann' } } }) }));
vi.mock('../lib/handheld', () => ({ isHandheld: vi.fn() }));
vi.mock('../lib/api/mistyVale', async (actual) => ({
  ...(await actual<typeof import('../lib/api/mistyVale')>()),
  fetchGameStatus: vi.fn(),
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
    expect(createGameCode).toHaveBeenCalledWith({ state: 's', challenge: 'c', consent: false });
  });

  it('asks the first time', async () => {
    vi.mocked(fetchGameStatus).mockResolvedValue({ ...access, consented: false });
    const go = open();
    const button = await screen.findByRole('button', { name: 'Continue to the game' });
    expect(createGameCode).not.toHaveBeenCalled();
    fireEvent.click(button);
    await waitFor(() => expect(go).toHaveBeenCalledWith(back));
    expect(createGameCode).toHaveBeenCalledWith({ state: 's', challenge: 'c', consent: true });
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
});
