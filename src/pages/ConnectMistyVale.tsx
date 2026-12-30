import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Monitor, Swords } from 'lucide-react';
import { Button } from '../components/shared/Button';
import { LoadingSpinner } from '../components/shared/LoadingSpinner';
import { useAuth } from '../contexts/useAuth';
import { useGameStatus } from '../hooks/useGameStatus';
import { createGameCode, playAddress } from '../lib/api/mistyVale';
import { isHandheld } from '../lib/handheld';

const leaveFor = (address: string) => window.location.replace(address);

/**
 * The stop between the game and this site. The game sends the browser here with the marks of its attempt; a person
 * who is signed in and has agreed before goes straight back with a one-time code.
 */
export function ConnectMistyVale({ go = leaveFor }: { go?: (address: string) => void }) {
  const [params] = useSearchParams();
  const state = params.get('state') ?? '';
  const challenge = params.get('challenge') ?? '';
  const { user } = useAuth();
  const { data: status, isLoading, error } = useGameStatus();
  const [problem, setProblem] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const started = useRef(false);
  const handheld = isHandheld();
  const complete = Boolean(state && challenge);

  const enter = useCallback(async (consent: boolean) => {
    setLeaving(true);
    setProblem(null);
    try {
      go((await createGameCode({ state, challenge, consent })).redirect);
    } catch (err) {
      setLeaving(false);
      setProblem(err instanceof Error ? err.message : 'Could not open the game.');
    }
  }, [challenge, go, state]);

  const straightOn = Boolean(status?.allowed && status.consented && complete && !handheld);
  useEffect(() => {
    if (!straightOn || started.current) return;
    started.current = true;
    void enter(false);
  }, [enter, straightOn]);

  const username = user?.user_metadata?.username;
  const body = () => {
    if (handheld) return <p className="flex items-start gap-2"><Monitor className="mt-0.5 h-5 w-5 flex-shrink-0" /> Misty Vale runs on computers only, because it needs a keyboard and a mouse. Open Draconi on a computer to play.</p>;
    if (error) return <p role="alert">Could not check your access to the game. Reload the page to try again.</p>;
    if (!status?.enabled) return <p>The game is not connected to this site at the moment.</p>;
    if (!status.allowed) return <p>Your account does not have access to the game yet. Ask the administrator of this site to turn it on.</p>;
    if (!complete || problem) {
      return (
        <>
          <p role={problem ? 'alert' : undefined}>{problem ?? 'Start the game to continue.'}</p>
          <Button onClick={() => status.origin && go(playAddress(status.origin))}>{problem ? 'Try again' : 'Play Misty Vale'}</Button>
        </>
      );
    }
    if (straightOn || leaving) return <div className="flex items-center gap-3"><LoadingSpinner size="sm" /> Opening Misty Vale…</div>;
    return (
      <>
        <p>
          Misty Vale will see your username{typeof username === 'string' ? <> <strong>{username}</strong></> : null} and a number that
          tells your account apart from others. It does not see your email, password, characters or campaigns. Your journeys in the
          game are kept on the game&apos;s server.
        </p>
        <div className="flex gap-3">
          <Button onClick={() => void enter(true)}>Continue to the game</Button>
          <Link to="/" className="inline-flex h-10 items-center rounded-md px-4 text-sm font-medium text-gray-700 hover:bg-gray-100">Cancel</Link>
        </div>
      </>
    );
  };

  if (isLoading) return <div className="flex justify-center py-16"><LoadingSpinner size="lg" /></div>;
  return (
    <section className="mx-auto max-w-lg space-y-4 rounded-xl border border-gray-200 bg-white p-6 text-gray-700 shadow-sm">
      <h1 className="flex items-center gap-2 text-xl font-bold text-gray-900"><Swords className="h-5 w-5" /> Misty Vale</h1>
      {body()}
    </section>
  );
}
