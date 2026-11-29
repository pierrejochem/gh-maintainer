import { useEffect, useState } from 'react';

export type Route = 'dashboard' | 'config' | 'about';

export const ROUTES: { route: Route; hash: string; label: string }[] = [
  { route: 'dashboard', hash: '#/', label: 'Dashboard' },
  { route: 'config', hash: '#/config', label: 'Agent config' },
  { route: 'about', hash: '#/about', label: 'About' },
];

/** '#/config' -> 'config', '#/about' -> 'about', anything else -> 'dashboard'. */
export function parseHash(hash: string): Route {
  const path = hash.replace(/^#/, '').replace(/\/+$/, '');
  if (path === '/config') return 'config';
  if (path === '/about') return 'about';
  return 'dashboard';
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
