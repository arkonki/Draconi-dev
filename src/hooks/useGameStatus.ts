import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../contexts/useAuth';
import { fetchGameStatus } from '../lib/api/mistyVale';

export function useGameStatus() {
  const { user } = useAuth();
  return useQuery({
    queryKey: ['gameStatus', user?.id],
    queryFn: fetchGameStatus,
    enabled: !!user,
    staleTime: 5 * 60_000,
    retry: false,
  });
}
