import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { Monitor, Swords } from 'lucide-react';
import { Button } from '../components/shared/Button';
import { LoadingSpinner } from '../components/shared/LoadingSpinner';
import { useAuth } from '../contexts/useAuth';
import { useGameStatus } from '../hooks/useGameStatus';
import { createGameCode, fetchGameCharacters, playAddress } from '../lib/api/mistyVale';
import { isHandheld } from '../lib/handheld';

const leaveFor = (address: string) => window.location.replace(address);

/**
 * The stop between the game and this site. The game sends the browser here with the marks of its attempt; a person
 * who is signed in and has agreed before goes straight back with a one-time code. With `character` in the address
 * (an id, or 1 for any) the person first picks who comes along.
 */
export function ConnectMistyVale({ go = leaveFor }: { go?: (address: string) => void }) {
  const [params] = useSearchParams();
  const state = params.get('state') ?? '';
  const challenge = params.get('challenge') ?? '';
  const wanted = params.get('character') ?? '';
  const { user } = useAuth();
  const { data: status, isLoading, error } = useGameStatus();
  const [problem, setProblem] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const started = useRef(false);
  const handheld = isHandheld();
  const complete = Boolean(state && challenge);
  const { data: characters, error: listError } = useQuery({
    queryKey: ['gameCharacters', user?.id],
    queryFn: fetchGameCharacters,
    enabled: Boolean(status?.allowed && wanted && complete && !handheld),
    // Somebody may have changed or made a character a moment ago.
    staleTime: 0,
    retry: false,
  });
  const chosen = picked ?? characters?.find((one) => one.id === wanted && !one.problem)?.id ?? '';

  const enter = useCallback(async (consent: boolean, character: string | null = null) => {
    setLeaving(true);
    setProblem(null);
    try {
      go((await createGameCode({ state, challenge, consent, character })).redirect);
    } catch (err) {
      setLeaving(false);
      setProblem(err instanceof Error ? err.message : 'Could not open the game.');
    }
  }, [challenge, go, state]);

  const straightOn = Boolean(status?.allowed && status.consented && complete && !handheld && !wanted);
  useEffect(() => {
    if (!straightOn || started.current) return;
    started.current = true;
    void enter(false);
  }, [enter, straightOn]);

  const username = user?.user_metadata?.username;
  const cancel = <Link to="/" className="inline-flex h-10 items-center rounded-md px-4 text-sm font-medium text-gray-700 hover:bg-gray-100">Cancel</Link>;

  const list = () => {
    if (listError) return <p role="alert">Could not load your characters. Reload the page to try again.</p>;
    if (!characters) return <LoadingSpinner size="sm" />;
    if (!characters.length) return <p>You have no characters here yet. <Link to="/" className="underline">Create one</Link>, or go on without and make one in the game.</p>;
    return (
      <fieldset className="space-y-2">
        <legend className="mb-2 font-medium text-gray-900">Who comes along?</legend>
        <div className="max-h-80 space-y-2 overflow-y-auto">
          {characters.map((one) => (
            <label
              key={one.id}
              className={`flex items-start gap-3 rounded-md border p-3 ${one.problem ? 'border-gray-100 text-gray-500' : 'cursor-pointer border-gray-200 hover:bg-gray-50'}`}
            >
              <input type="radio" name="character" className="mt-1" value={one.id} checked={chosen === one.id} disabled={Boolean(one.problem)} onChange={() => setPicked(one.id)} />
              <span>
                <span className="font-medium">{one.name}</span>
                <span className="block text-sm">{[one.age, one.kin, one.profession].filter(Boolean).join(' · ')}</span>
                {one.problem && <span className="block text-sm">{one.problem}</span>}
              </span>
            </label>
          ))}
        </div>
        <p className="text-sm">
          The game gets a copy of the character&apos;s name, kin, profession, age, attributes, skills, abilities, spells, equipment,
          money, weakness and memento. Notes, background, looks and portrait stay here, and nothing in the game changes the original.
        </p>
      </fieldset>
    );
  };

  const body = () => {
    if (handheld) return <p className="flex items-start gap-2"><Monitor className="mt-0.5 h-5 w-5 flex-shrink-0" /> Misty Vale runs on computers only, because it needs a keyboard and a mouse. Open Draconi on a computer to play.</p>;
    if (error) return <p role="alert">Could not check your access to the game. Reload the page to try again.</p>;
    if (!status?.enabled) return <p>The game is not connected to this site at the moment.</p>;
    if (!status.allowed) return <p>Your account does not have access to the game yet. Ask the administrator of this site to turn it on.</p>;
    if (!complete || problem) {
      return (
        <>
          <p role={problem ? 'alert' : undefined}>{problem ?? 'Start the game to continue.'}</p>
          <Button onClick={() => status.origin && go(playAddress(status.origin, wanted || undefined))}>{problem ? 'Try again' : 'Play Misty Vale'}</Button>
        </>
      );
    }
    if (straightOn || leaving) return <div className="flex items-center gap-3"><LoadingSpinner size="sm" /> Opening Misty Vale…</div>;
    const agree = !status.consented;
    return (
      <>
        {agree && (
          <p>
            Misty Vale will see your username{typeof username === 'string' ? <> <strong>{username}</strong></> : null} and a number that
            tells your account apart from others. It does not see your email, password or campaigns, and a character only when you
            choose to take one along. Your journeys in the game are kept on the game&apos;s server.
          </p>
        )}
        {wanted && list()}
        <div className="flex flex-wrap gap-3">
          {wanted ? (
            <>
              <Button disabled={!chosen} onClick={() => void enter(agree, chosen)}>Take along to the game</Button>
              <Button variant="secondary" onClick={() => void enter(agree)}>Go on without</Button>
            </>
          ) : <Button onClick={() => void enter(true)}>Continue to the game</Button>}
          {cancel}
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
