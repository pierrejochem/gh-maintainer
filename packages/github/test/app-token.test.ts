import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AppNotInstalledError, AppTokenError, createAppTokenMinter } from '../src/app-token.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const NOW = new Date('2026-12-06T12:00:00Z');
const TOKEN = 'ghs_secrettoken123';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function decode(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
}

function setup(responses: Response[], extra: { timeoutMs?: number; pem?: string } = {}) {
  const fetchMock = vi.fn(async () => {
    const r = responses.shift();
    if (!r) throw new Error('unexpected request');
    return r;
  });
  const minter = createAppTokenMinter({
    appId: '12345',
    privateKeyPem: extra.pem ?? pem,
    ...(extra.timeoutMs ? { timeoutMs: extra.timeoutMs } : {}),
    fetch: fetchMock as unknown as typeof fetch,
    now: () => NOW,
  });
  return { fetchMock, minter };
}

describe('createAppTokenMinter', () => {
  it('looks up the installation and mints a repo-scoped token', async () => {
    const { fetchMock, minter } = setup([
      json(200, { id: 777 }),
      json(201, { token: TOKEN, expires_at: '2026-12-06T13:00:00Z' }),
    ]);
    const out = await minter.mint('repo-a', 'octo');
    expect(out).toEqual({ token: TOKEN, expiresAt: '2026-12-06T13:00:00Z' });

    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0]![0]).toBe('https://api.github.com/repos/octo/repo-a/installation');
    expect(calls[0]![1].method ?? 'GET').toBe('GET');
    expect(calls[1]![0]).toBe('https://api.github.com/app/installations/777/access_tokens');
    expect(calls[1]![1].method).toBe('POST');
    expect(JSON.parse(calls[1]![1].body as string)).toEqual({
      repositories: ['repo-a'],
      permissions: { contents: 'write', metadata: 'read' },
    });
    const headers = calls[1]![1].headers as Record<string, string>;
    expect(headers['Accept']).toBe('application/vnd.github+json');
    expect(headers['X-GitHub-Api-Version']).toBe('2022-11-28');
    expect(headers['User-Agent']).toBe('gh-maintainer');
  });

  it('signs a valid RS256 JWT with iss, iat and exp <= 600s', async () => {
    const { fetchMock, minter } = setup([
      json(200, { id: 1 }),
      json(201, { token: TOKEN, expires_at: '2026-12-06T13:00:00Z' }),
    ]);
    await minter.mint('repo-a', 'octo');
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    const auth = (calls[0]![1].headers as Record<string, string>)['Authorization']!;
    expect(auth.startsWith('Bearer ')).toBe(true);
    const jwt = auth.slice('Bearer '.length);
    const [h, c, s] = jwt.split('.') as [string, string, string];
    expect(decode(h)).toEqual({ alg: 'RS256', typ: 'JWT' });
    const claims = decode(c) as { iss: string; iat: number; exp: number };
    expect(claims.iss).toBe('12345');
    expect(claims.iat).toBe(Math.floor(NOW.getTime() / 1000) - 60);
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
    expect(jwt).not.toMatch(/[=+/]/);
    const v = createVerify('RSA-SHA256');
    v.update(`${h}.${c}`);
    expect(v.verify(publicKey, Buffer.from(s, 'base64url'))).toBe(true);
  });

  it('throws AppNotInstalledError naming owner/repo on 404', async () => {
    const { minter } = setup([json(404, { message: 'Not Found' })]);
    const err = await minter.mint('repo-a', 'octo').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppNotInstalledError);
    expect((err as Error).message).toContain('octo/repo-a');
  });

  it('throws AppTokenError on 500 without leaking credentials or body', async () => {
    const { fetchMock, minter } = setup([json(500, { message: `boom ${TOKEN}` })]);
    const err = await minter.mint('repo-a', 'octo').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppTokenError);
    expect(err).not.toBeInstanceOf(AppNotInstalledError);
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    const jwt = (calls[0]![1].headers as Record<string, string>)['Authorization']!.slice(7);
    const msg = (err as Error).message;
    expect(msg).toContain('500');
    for (const secret of [TOKEN, jwt, pem, 'PRIVATE KEY', 'boom']) expect(msg).not.toContain(secret);
  });

  it('throws AppTokenError when the token POST fails', async () => {
    const { minter } = setup([json(200, { id: 1 }), json(422, { message: 'nope' })]);
    const err = await minter.mint('repo-a', 'octo').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppTokenError);
    expect((err as Error).message).toContain('422');
    expect((err as Error).message).not.toContain('nope');
  });

  it('wraps a non-JSON 200 body without leaking it', async () => {
    const { minter } = setup([new Response('ghs_secret-html', { status: 200 })]);
    const err = await minter.mint('repo-a', 'octo').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppTokenError);
    expect((err as Error).message).not.toContain('ghs_secret');
  });

  it('wraps a null JSON body', async () => {
    const { minter } = setup([new Response('null', { status: 200 })]);
    await expect(minter.mint('repo-a', 'octo')).rejects.toBeInstanceOf(AppTokenError);
    const t = setup([json(200, { id: 1 }), new Response('null', { status: 201 })]);
    await expect(t.minter.mint('repo-a', 'octo')).rejects.toBeInstanceOf(AppTokenError);
  });

  it('wraps a fetch rejection without cause text', async () => {
    const minter = createAppTokenMinter({
      appId: '1',
      privateKeyPem: pem,
      fetch: (async () => {
        throw new Error('ECONNRESET secret-detail');
      }) as unknown as typeof fetch,
    });
    const err = await minter.mint('repo-a', 'octo').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppTokenError);
    expect((err as Error).message).not.toContain('secret-detail');
    expect((err as Error).cause).toBeUndefined();
  });

  it('times out hung requests as AppTokenError', async () => {
    const minter = createAppTokenMinter({
      appId: '1',
      privateKeyPem: pem,
      timeoutMs: 20,
      fetch: ((_u: string, init: RequestInit) =>
        new Promise((_res, rej) => {
          init.signal?.addEventListener('abort', () => rej(new Error('aborted')));
        })) as unknown as typeof fetch,
    });
    await expect(minter.mint('repo-a', 'octo')).rejects.toBeInstanceOf(AppTokenError);
  });

  it.each([
    ['missing id', { name: 'x' }],
    ['zero id', { id: 0 }],
    ['float id', { id: 1.5 }],
    ['string id', { id: '7' }],
  ])('rejects installation lookup with %s', async (_n, body) => {
    const { minter } = setup([json(200, body)]);
    await expect(minter.mint('repo-a', 'octo')).rejects.toBeInstanceOf(AppTokenError);
  });

  it.each([
    ['empty token', { token: '', expires_at: 'x' }],
    ['no token', { expires_at: 'x' }],
    ['no expiry', { token: 't' }],
    ['empty expiry', { token: 't', expires_at: '' }],
  ])('rejects malformed token response: %s', async (_n, body) => {
    const { minter } = setup([json(200, { id: 1 }), json(201, body)]);
    await expect(minter.mint('repo-a', 'octo')).rejects.toBeInstanceOf(AppTokenError);
  });

  it('accepts PKCS#1 PEM and literal \\n escapes', async () => {
    const pkcs1 = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    for (const p of [pkcs1, pkcs1.trim().replace(/\n/g, '\\n')]) {
      const { minter } = setup(
        [json(200, { id: 1 }), json(201, { token: TOKEN, expires_at: '2026-12-06T13:00:00Z' })],
        { pem: p },
      );
      await expect(minter.mint('repo-a', 'octo')).resolves.toMatchObject({ token: TOKEN });
    }
  });

  it.each([
    ['repo-a', 'bad/owner'],
    ['../x', 'octo'],
    ['..', 'octo'],
    ['.', 'octo'],
    ['', 'octo'],
    ['a b', 'octo'],
    ['repo-a', ''],
    ['repo-a', '-octo'],
    ['a%2fb', 'octo'],
    ['repo?x', 'octo'],
    ['repo#x', 'octo'],
    ['repo\n', 'octo'],
    ['repö', 'octo'],
    ['a'.repeat(101), 'octo'],
    ['repo-a', 'octo\n'],
    ['repo-a', 'oc%2fto'],
  ])('rejects invalid repo %j / owner %j without fetching', async (repo, owner) => {
    const { fetchMock, minter } = setup([]);
    await expect(minter.mint(repo, owner)).rejects.toBeInstanceOf(AppTokenError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('revoke', () => {
  it('DELETEs /installation/token with the token as bearer', async () => {
    const { fetchMock, minter } = setup([new Response(null, { status: 204 })]);
    await minter.revoke(TOKEN);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.github.com/installation/token');
    expect(init.method).toBe('DELETE');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('never throws, on network errors or error statuses', async () => {
    const failing = setup([]); // fetch mock throws "unexpected request"
    await expect(failing.minter.revoke(TOKEN)).resolves.toBeUndefined();
    const bad = setup([new Response('nope', { status: 401 })]);
    await expect(bad.minter.revoke(TOKEN)).resolves.toBeUndefined();
  });
});
