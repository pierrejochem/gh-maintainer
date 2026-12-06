import { createSign } from 'node:crypto';
import { isGitHubLogin } from '@ghm/core';

const API = 'https://api.github.com';
const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
const DEFAULT_TIMEOUT_MS = 15_000;
const REVOKE_TIMEOUT_MS = 10_000;

/** The GitHub App is not installed on the requested repository. */
export class AppNotInstalledError extends Error {
  constructor(owner: string, repo: string) {
    super(`GitHub App is not installed on ${owner}/${repo}`);
    this.name = 'AppNotInstalledError';
  }
}

/** Minting failed. Messages carry the endpoint and status only, never a body or credential. */
export class AppTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AppTokenError';
  }
}

export interface AppTokenMinterOptions {
  appId: string;
  /** PEM-encoded app private key. The minter never reads files and never logs this. */
  privateKeyPem: string;
  fetch?: typeof fetch;
  now?: () => Date;
  /** Per-request timeout in ms (default 15000). */
  timeoutMs?: number;
}

const b64url = (data: string | Buffer): string => Buffer.from(data).toString('base64url');

/** Mints installation tokens (GitHub issues them for about an hour) scoped to a single repository (contents write). */
export function createAppTokenMinter(opts: AppTokenMinterOptions): {
  mint(repo: string, owner: string): Promise<{ token: string; expiresAt: string }>;
  /** Best-effort revoke of an installation token (DELETE /installation/token). Never throws, never logs. */
  revoke(token: string): Promise<void>;
} {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const now = opts.now ?? (() => new Date());
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pem = opts.privateKeyPem.replace(/\\n/g, '\n');

  async function readJson(res: Response, endpoint: string): Promise<Record<string, unknown>> {
    try {
      const v: unknown = await res.json();
      if (v && typeof v === 'object') return v as Record<string, unknown>;
    } catch {
      /* fall through */
    }
    throw new AppTokenError(`${endpoint} response malformed`);
  }

  function signJwt(): string {
    // iat backdated 60s for clock skew; exp stays within GitHub's 10 minute cap.
    const iat = Math.floor(now().getTime() / 1000) - 60;
    const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(
      JSON.stringify({ iss: opts.appId, iat, exp: iat + 600 }),
    )}`;
    const signer = createSign('RSA-SHA256');
    signer.update(unsigned);
    try {
      return `${unsigned}.${b64url(signer.sign(pem))}`;
    } catch {
      throw new AppTokenError('could not sign app JWT');
    }
  }

  async function call(endpoint: string, url: string, init: RequestInit, jwt: string): Promise<Response> {
    let res: Response;
    try {
      res = await doFetch(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'gh-maintainer',
          Authorization: `Bearer ${jwt}`,
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        },
      });
    } catch {
      throw new AppTokenError(`${endpoint} request failed`);
    }
    return res;
  }

  return {
    async revoke(token) {
      try {
        await doFetch(`${API}/installation/token`, {
          method: 'DELETE',
          signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
          headers: {
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'gh-maintainer',
            Authorization: `Bearer ${token}`,
          },
        });
      } catch {
        /* best effort: the token expires on its own */
      }
    },

    async mint(repo, owner) {
      if (!isGitHubLogin(owner)) throw new AppTokenError('invalid owner');
      if (!REPO_NAME.test(repo) || repo === '.' || repo === '..') throw new AppTokenError('invalid repo name');

      const jwt = signJwt();
      const lookup = await call(
        'installation lookup',
        `${API}/repos/${owner}/${repo}/installation`,
        { method: 'GET' },
        jwt,
      );
      if (lookup.status === 404) throw new AppNotInstalledError(owner, repo);
      if (!lookup.ok) throw new AppTokenError(`installation lookup failed: HTTP ${lookup.status}`);
      const { id } = await readJson(lookup, 'installation lookup');
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) throw new AppTokenError('installation lookup returned no id');

      const res = await call(
        'access token',
        `${API}/app/installations/${id}/access_tokens`,
        {
          method: 'POST',
          body: JSON.stringify({ repositories: [repo], permissions: { contents: 'write', metadata: 'read' } }),
        },
        jwt,
      );
      if (!res.ok) throw new AppTokenError(`access token request failed: HTTP ${res.status}`);
      const body = await readJson(res, 'access token');
      if (
        typeof body.token !== 'string' ||
        body.token === '' ||
        typeof body.expires_at !== 'string' ||
        body.expires_at === ''
      ) {
        throw new AppTokenError('access token response malformed');
      }
      return { token: body.token, expiresAt: body.expires_at };
    },
  };
}

export type AppTokenMinter = ReturnType<typeof createAppTokenMinter>;
