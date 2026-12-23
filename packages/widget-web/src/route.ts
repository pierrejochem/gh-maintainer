import { useEffect, useState } from 'react';

export type Route = 'dashboard' | 'config' | 'about' | 'fix' | 'runs' | 'housekeeping';

export const ROUTES: { route: Route; hash: string; label: string }[] = [
  { route: 'dashboard', hash: '#/', label: 'Dashboard' },
  { route: 'runs', hash: '#/runs', label: 'Runs' },
  { route: 'housekeeping', hash: '#/housekeeping', label: 'Housekeeping' },
  { route: 'config', hash: '#/config', label: 'Agent config' },
  { route: 'about', hash: '#/about', label: 'About' },
];

/** '#/fix/<encoded repo>/<pr>' -> the stuck PR to fix by hand; null when malformed. */
export function parseFixTarget(hash: string): { repo: string; pr: number } | null {
  const m = /^\/fix\/([^/]+)\/(\d+)$/.exec(hash.replace(/^#/, '').replace(/\/+$/, ''));
  if (!m) return null;
  let repo: string;
  try {
    repo = decodeURIComponent(m[1]!);
  } catch {
    return null;
  }
  const pr = Number(m[2]);
  if (repo === '' || !Number.isSafeInteger(pr) || pr <= 0) return null;
  return { repo, pr };
}

/** '#/config' -> 'config', '#/about' -> 'about', '#/runs' -> 'runs', a valid '#/fix/...' -> 'fix', anything else -> 'dashboard'. */
export function parseHash(hash: string): Route {
  const path = hash.replace(/^#/, '').replace(/\/+$/, '');
  if (path === '/config') return 'config';
  if (path === '/about') return 'about';
  if (path === '/runs') return 'runs';
  if (path === '/housekeeping') return 'housekeeping';
  if (parseFixTarget(hash)) return 'fix';
  return 'dashboard';
}

/** The PR a '#/fix/...' hash points at, kept in sync via hashchange. */
export function useFixTarget(): { repo: string; pr: number } | null {
  const [target, setTarget] = useState(() => parseFixTarget(window.location.hash));
  useEffect(() => {
    const onChange = (): void =>
      setTarget((prev) => {
        const next = parseFixTarget(window.location.hash);
        return prev?.repo === next?.repo && prev?.pr === next?.pr ? prev : next;
      });
    window.addEventListener('hashchange', onChange);
    onChange();
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return target;
}

/** The current route from location.hash, kept in sync via hashchange. */
export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  useEffect(() => {
    const onChange = (): void => setRoute(parseHash(window.location.hash));
    window.addEventListener('hashchange', onChange);
    onChange();
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}
