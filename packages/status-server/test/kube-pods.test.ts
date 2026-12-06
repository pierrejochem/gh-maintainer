/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from 'vitest';
import { createKubePods, type CoreApiLike } from '../src/kube-pods.js';

function fake() {
  const log: { op: string; arg: Record<string, any> }[] = [];
  const api: CoreApiLike = {
    createNamespacedSecret: async (a) => void log.push({ op: 'createSecret', arg: a }),
    createNamespacedPod: async (a) => void log.push({ op: 'createPod', arg: a }),
    deleteNamespacedPod: async (a) => void log.push({ op: 'deletePod', arg: a }),
    listNamespacedSecret: async (a) => {
      log.push({ op: 'listSecrets', arg: a });
      return { items: [{ metadata: { name: 'fix-x', creationTimestamp: new Date('2026-01-02T00:00:00Z') } }] };
    },
    deleteNamespacedSecret: async (a) => void log.push({ op: 'deleteSecret', arg: a }),
    listNamespacedPod: async (a) => {
      log.push({ op: 'list', arg: a });
      return {
        items: [
          { metadata: { name: 'p1', creationTimestamp: new Date('2026-01-01T00:00:00Z') } },
          { metadata: {} },
        ],
      };
    },
  };
  return { api, log };
}
const err = (code: number) => Object.assign(new Error('x'), { code });

describe('createKubePods', () => {
  it('creates a Secret with stringData', async () => {
    const { api, log } = fake();
    await createKubePods({ namespace: 'ns', api }).createSecret('fix-a', { token: 't' }, { app: 'fix-shell', session: 'a' });
    expect(log[0]).toEqual({
      op: 'createSecret',
      arg: {
        namespace: 'ns',
        body: { metadata: { name: 'fix-a', labels: { app: 'fix-shell', session: 'a' } }, type: 'Opaque', stringData: { token: 't' } },
      },
    });
  });

  it('builds a hardened pod manifest', async () => {
    const { api, log } = fake();
    await createKubePods({ namespace: 'ns', api }).createPod({
      name: 'fix-shell-a',
      secretName: 'fix-a',
      image: 'img:1',
      env: { REPO: 'r' },
      labels: { app: 'fix-shell', session: 'a' },
    });
    const { namespace, body } = log[0]!.arg;
    expect(namespace).toBe('ns');
    expect(body.metadata).toEqual({ name: 'fix-shell-a', labels: { app: 'fix-shell', session: 'a' } });
    const s = body.spec;
    expect(s.restartPolicy).toBe('Never');
    expect(s.enableServiceLinks).toBe(false);
    expect(s.automountServiceAccountToken).toBe(false);
    expect(s.activeDeadlineSeconds).toBe(3300);
    expect(s.securityContext).toEqual({
      runAsNonRoot: true,
      runAsUser: 10001,
      runAsGroup: 10001,
      fsGroup: 10001,
      seccompProfile: { type: 'RuntimeDefault' },
    });
    expect(s.containers).toHaveLength(1);
    const c = s.containers[0];
    expect(c.name).toBe('shell');
    expect(c.image).toBe('img:1');
    expect(c.securityContext).toEqual({
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: false,
      capabilities: { drop: ['ALL'] },
    });
    expect(c.resources).toEqual({
      requests: { cpu: '100m', memory: '128Mi' },
      limits: { cpu: '500m', memory: '512Mi' },
    });
    expect(c.env).toEqual([
      { name: 'REPO', value: 'r' },
      { name: 'HOME', value: '/work/home' },
    ]);
    expect(c.readinessProbe).toEqual({ exec: { command: ['test', '-e', '/work/.ready'] }, periodSeconds: 1 });
    expect(c.volumeMounts).toEqual([
      { name: 'secrets', mountPath: '/secrets', readOnly: true },
      { name: 'work', mountPath: '/work' },
      { name: 'tmp', mountPath: '/tmp' },
    ]);
    expect(s.volumes).toEqual([
      { name: 'secrets', secret: { secretName: 'fix-a', defaultMode: 0o440 } },
      { name: 'work', emptyDir: { sizeLimit: '1Gi' } },
      { name: 'tmp', emptyDir: { sizeLimit: '64Mi' } },
    ]);
  });

  it('lists pods by label selector', async () => {
    const { api, log } = fake();
    const out = await createKubePods({ namespace: 'ns', api }).listPods('app=fix-shell');
    expect(log[0]!.arg).toEqual({ namespace: 'ns', labelSelector: 'app=fix-shell' });
    expect(out).toEqual([{ name: 'p1', createdAt: '2026-01-01T00:00:00.000Z' }]);
  });

  it('lists secrets by label selector', async () => {
    const { api, log } = fake();
    const out = await createKubePods({ namespace: 'ns', api }).listSecrets('app=fix-shell');
    expect(log[0]!.arg).toEqual({ namespace: 'ns', labelSelector: 'app=fix-shell' });
    expect(out).toEqual([{ name: 'fix-x', createdAt: '2026-01-02T00:00:00.000Z' }]);
  });

  it('deletes pod and secret; swallows NotFound but not other errors', async () => {
    const { api, log } = fake();
    const k = createKubePods({ namespace: 'ns', api });
    await k.deletePod('p');
    await k.deleteSecret('s');
    expect(log.map((l) => l.arg)).toEqual([
      { name: 'p', namespace: 'ns' },
      { name: 's', namespace: 'ns' },
    ]);
    api.deleteNamespacedPod = async () => {
      throw err(404);
    };
    await expect(k.deletePod('p')).resolves.toBeUndefined();
    api.deleteNamespacedPod = async () => {
      throw err(500);
    };
    await expect(k.deletePod('p')).rejects.toThrow();
  });
});
