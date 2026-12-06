import { CoreV1Api, KubeConfig } from '@kubernetes/client-node';
import type { FixPodSpec, KubePods } from './fix-sessions.js';

/** The slice of CoreV1Api (object-param style, client-node v2) used here. Lets tests inject a fake. */
export interface CoreApiLike {
  createNamespacedSecret(p: { namespace: string; body: object }): Promise<unknown>;
  createNamespacedPod(p: { namespace: string; body: object }): Promise<unknown>;
  deleteNamespacedPod(p: { name: string; namespace: string }): Promise<unknown>;
  listNamespacedSecret(p: {
    namespace: string;
    labelSelector?: string;
  }): Promise<{ items: { metadata?: { name?: string; creationTimestamp?: Date | string } }[] }>;
  deleteNamespacedSecret(p: { name: string; namespace: string }): Promise<unknown>;
  listNamespacedPod(p: {
    namespace: string;
    labelSelector?: string;
  }): Promise<{ items: { metadata?: { name?: string; creationTimestamp?: Date | string } }[] }>;
}

export interface KubePodsOptions {
  namespace: string;
  kubeConfig?: KubeConfig;
  api?: CoreApiLike;
}

const isNotFound = (err: unknown): boolean => (err as { code?: number } | null)?.code === 404;

export function podManifest(spec: FixPodSpec): Record<string, unknown> {
  const env = { ...spec.env, HOME: spec.env.HOME ?? '/work/home' };
  return {
    metadata: { name: spec.name, labels: spec.labels },
    spec: {
      restartPolicy: 'Never',
      enableServiceLinks: false,
      automountServiceAccountToken: false,
      activeDeadlineSeconds: 3300,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 10001,
        runAsGroup: 10001,
        fsGroup: 10001,
        seccompProfile: { type: 'RuntimeDefault' },
      },
      containers: [
        {
          name: 'shell',
          image: spec.image,
          env: Object.entries(env).map(([name, value]) => ({ name, value })),
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: false,
            capabilities: { drop: ['ALL'] },
          },
          resources: {
            requests: { cpu: '100m', memory: '128Mi' },
            limits: { cpu: '500m', memory: '512Mi' },
          },
          // Ready only once the entrypoint has finished (or failed) the checkout and
          // written /work/.motd, so the terminal bridge never attaches mid-clone.
          readinessProbe: { exec: { command: ['test', '-e', '/work/.ready'] }, periodSeconds: 1 },
          volumeMounts: [
            { name: 'secrets', mountPath: '/secrets', readOnly: true },
            { name: 'work', mountPath: '/work' },
            { name: 'tmp', mountPath: '/tmp' },
          ],
        },
      ],
      volumes: [
        { name: 'secrets', secret: { secretName: spec.secretName, defaultMode: 0o440 } },
        { name: 'work', emptyDir: { sizeLimit: '1Gi' } },
        { name: 'tmp', emptyDir: { sizeLimit: '64Mi' } },
      ],
    },
  };
}

/** Real KubePods. Builds its client only when called, so importing this module costs nothing. */
export function createKubePods(opts: KubePodsOptions): KubePods {
  const ns = opts.namespace;
  let cached = opts.api;
  const api = (): CoreApiLike => {
    if (!cached) {
      const kc = opts.kubeConfig ?? new KubeConfig();
      if (!opts.kubeConfig) kc.loadFromCluster();
      cached = kc.makeApiClient(CoreV1Api) as unknown as CoreApiLike;
    }
    return cached;
  };
  return {
    async createSecret(name, data, labels) {
      await api().createNamespacedSecret({
        namespace: ns,
        body: { metadata: { name, labels }, type: 'Opaque', stringData: data },
      });
    },
    async createPod(spec) {
      await api().createNamespacedPod({ namespace: ns, body: podManifest(spec) });
    },
    async deletePod(name) {
      try {
        await api().deleteNamespacedPod({ name, namespace: ns });
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
    },
    async deleteSecret(name) {
      try {
        await api().deleteNamespacedSecret({ name, namespace: ns });
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
    },
    async listPods(label) {
      return toList(await api().listNamespacedPod({ namespace: ns, labelSelector: label }));
    },
    async listSecrets(label) {
      return toList(await api().listNamespacedSecret({ namespace: ns, labelSelector: label }));
    },
  };
}

function toList(res: {
  items: { metadata?: { name?: string; creationTimestamp?: Date | string } }[];
}): { name: string; createdAt: string }[] {
  return res.items.flatMap((p) =>
    p.metadata?.name
      ? [
          {
            name: p.metadata.name,
            createdAt: p.metadata.creationTimestamp ? new Date(p.metadata.creationTimestamp).toISOString() : '',
          },
        ]
      : [],
  );
}
