import type { InfoResponse } from '@ghm/core';
import { useCallback, useEffect, useState } from 'react';
import { fetchInfo } from './api.js';

export type InfoState = { status: 'loading' } | { status: 'error'; reason: string } | { status: 'ok'; info: InfoResponse };

/** Loads GET /info on mount; `retry` loads it again. */
export function useInfo(baseUrl: string): { state: InfoState; retry: () => void } {
  const [state, setState] = useState<InfoState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setState({ status: 'loading' });
    void fetchInfo(baseUrl).then((r) => {
      if (!live) return;
      setState(r.ok ? { status: 'ok', info: r.info } : { status: 'error', reason: r.reason });
    });
    return () => {
      live = false;
    };
  }, [baseUrl, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { state, retry };
}
