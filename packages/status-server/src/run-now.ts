import { BatchV1Api, KubeConfig } from '@kubernetes/client-node';

/** Label every agent Job carries (base jobTemplate and manual Jobs). */
export const AGENT_JOB_LABEL = { key: 'app', value: 'gh-maintainer-agent' } as const;
/** Manual Jobs are removed this long after they finish (the base jobTemplate sets no TTL). */
export const MANUAL_JOB_TTL_SECONDS = 86400;
const AGENT_CONTAINER = 'agent';

interface JobMeta {
  name?: string;
  labels?: Record<string, string>;
  ownerReferences?: { kind?: string; name?: string; uid?: string }[];
}

/** The slice of BatchV1Api (object-param style, client-node v2) used here. Lets tests inject a fake. */
export interface BatchApiLike {
  readNamespacedCronJob(p: { name: string; namespace: string }): Promise<{
    metadata?: { name?: string; uid?: string };
    spec?: { jobTemplate?: { metadata?: { labels?: Record<string, string>; annotations?: Record<string, string> }; spec?: object } };
  }>;
  createNamespacedJob(p: { namespace: string; body: object }): Promise<{ metadata?: { name?: string } }>;
  listNamespacedJob(p: { namespace: string; labelSelector?: string }): Promise<{
    items: { metadata?: JobMeta; status?: { conditions?: { type: string; status: string }[] } }[];
  }>;
}

export interface RunNowConfig {
  /** Name of the agent CronJob whose jobTemplate is copied. */
  cronJob: string;
  namespace: string;
}

/** Run now wiring for the routes. Absent: POST /run-now answers 503. */
export interface RunNowContext {
  batch: BatchApiLike;
  cfg: RunNowConfig;
  /** Clock for the requested-at annotation (default: new Date()). */
  now?: () => Date;
  /** Bound on the locked check-and-create (default RUN_NOW_TIMEOUT_MS). */
  timeoutMs?: number;
}

/** client-node v2 calls have no default timeout: the locked section gives up after this. */
export const RUN_NOW_TIMEOUT_MS = 15_000;

const ENV = ['RUN_NOW_CRONJOB', 'RUN_NOW_NAMESPACE'] as const;

/**
 * Run now is optional: both env vars unset disables it (null), both set
 * enables it, exactly one set is a config error (throws naming the missing one).
 */
export function parseRunNowEnv(env: Record<string, string | undefined>): RunNowConfig | null {
  const missing = ENV.filter((k) => !env[k]);
  if (missing.length === ENV.length) return null;
  if (missing.length > 0) throw new Error(`run now needs ${missing.join(', ')} (set RUN_NOW_CRONJOB and RUN_NOW_NAMESPACE, or neither)`);
  return { cronJob: env.RUN_NOW_CRONJOB!, namespace: env.RUN_NOW_NAMESPACE! };
}

/** In-process lock (single replica): run() bodies never overlap; a throw releases it. */
export interface Mutex {
  run<T>(fn: () => Promise<T>): Promise<T>;
}

export function createMutex(): Mutex {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run<T>(fn: () => Promise<T>): Promise<T> {
      const result = tail.then(fn);
      tail = result.catch(() => undefined);
      return result;
    },
  };
}

/** Thrown when the CronJob cannot be turned into a Job (the route maps it to 502). */
export class RunNowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunNowError';
  }
}

/** The locked section took longer than its bound (the route maps it to 502). */
export class RunNowTimeoutError extends Error {
  constructor(ms: number) {
    super(`cluster calls did not finish within ${ms} ms`);
    this.name = 'RunNowTimeoutError';
  }
}

/** Set when the timeout fired: the abandoned work must stop before it changes the cluster. */
interface TimeoutSignal {
  timedOut: boolean;
}

/** Rejects with RunNowTimeoutError after `ms` and flags `signal`; the timer is always cleared. */
async function withTimeout<T>(run: (signal: TimeoutSignal) => Promise<T>, ms: number): Promise<T> {
  const signal: TimeoutSignal = { timedOut: false };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      signal.timedOut = true;
      reject(new RunNowTimeoutError(ms));
    }, ms);
  });
  try {
    return await Promise.race([run(signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

type Job = Awaited<ReturnType<BatchApiLike['listNamespacedJob']>>['items'][number];

/** Finished = a Complete or Failed condition that is True. Not status.active: a new Job has none yet. */
const finished = (job: Job): boolean =>
  (job.status?.conditions ?? []).some((c) => (c.type === 'Complete' || c.type === 'Failed') && c.status === 'True');

/** An agent Job: carries the agent label, or is owned by the CronJob (scheduled Jobs from before the label). */
function isAgentJob(job: Job, cfg: RunNowConfig, cronJobUid: string | undefined): boolean {
  const m = job.metadata ?? {};
  if (m.labels?.[AGENT_JOB_LABEL.key] === AGENT_JOB_LABEL.value) return true;
  return (m.ownerReferences ?? []).some(
    (o) => o.kind === 'CronJob' && o.name === cfg.cronJob && (cronJobUid === undefined || o.uid === undefined || o.uid === cronJobUid),
  );
}

interface EnvVar {
  name: string;
  value?: string;
}
interface Container {
  name: string;
  env?: EnvVar[];
}
interface JobSpecLike {
  ttlSecondsAfterFinished?: number;
  template?: { spec?: { containers?: Container[] } };
}

/** The Job body for a manual run: the CronJob's jobTemplate spec verbatim, plus the manual-run markers. */
export function manualJobManifest(
  cronJob: Awaited<ReturnType<BatchApiLike['readNamespacedCronJob']>>,
  cfg: RunNowConfig,
  now: Date,
): Record<string, unknown> {
  const template = cronJob.spec?.jobTemplate;
  const uid = cronJob.metadata?.uid;
  if (!template?.spec || !uid) throw new RunNowError('cronjob has no jobTemplate spec or uid');
  const spec = structuredClone(template.spec) as JobSpecLike;
  const agent = spec.template?.spec?.containers?.find((c) => c.name === AGENT_CONTAINER);
  if (!agent) throw new RunNowError(`cronjob has no container named ${AGENT_CONTAINER}`);
  agent.env = [...(agent.env ?? []).filter((e) => e.name !== 'GHM_TRIGGER'), { name: 'GHM_TRIGGER', value: 'manual' }];
  spec.ttlSecondsAfterFinished = MANUAL_JOB_TTL_SECONDS;
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      generateName: `${cfg.cronJob}-manual-`,
      namespace: cfg.namespace,
      // What `kubectl create job --from` copies, then the manual-run markers on top.
      labels: { ...template.metadata?.labels, [AGENT_JOB_LABEL.key]: AGENT_JOB_LABEL.value, 'ghm.io/trigger': 'manual' },
      annotations: {
        ...template.metadata?.annotations,
        'cronjob.kubernetes.io/instantiate': 'manual',
        'ghm.io/requested-at': now.toISOString(),
        'ghm.io/requested-via': 'widget',
      },
      // No blockOwnerDeletion: it would need update on cronjobs/finalizers (Role stays create/list/get).
      ownerReferences: [{ apiVersion: 'batch/v1', kind: 'CronJob', name: cfg.cronJob, uid, controller: true }],
    },
    spec,
  };
}

/**
 * Creates one manual agent Job unless an agent Job is active. Check and create
 * run under `mutex`, so two simultaneous calls create at most one Job.
 * Cluster errors are thrown unchanged (the route logs them and answers 502).
 */
export async function createManualRun(deps: {
  batch: BatchApiLike;
  cfg: RunNowConfig;
  mutex: Mutex;
  now?: () => Date;
  timeoutMs?: number;
}): Promise<{ job: string } | { conflict: string }> {
  const { batch, cfg, mutex } = deps;
  const ms = deps.timeoutMs ?? RUN_NOW_TIMEOUT_MS;
  // The bound covers the whole locked section, so a hung call releases the mutex.
  // Abandoned work checks the signal after each read and never starts a create
  // once the timeout fired. Residual window: a create ALREADY IN FLIGHT when the
  // timeout fires can still land late, after the next request listed Jobs. That
  // needs a create slower than the bound that still succeeds plus a re-click,
  // costs at most one duplicate manual run, and is accepted.
  return mutex.run(() => withTimeout(checkAndCreate, ms));

  async function checkAndCreate(signal: TimeoutSignal): Promise<{ job: string } | { conflict: string }> {
    const abandoned = (): void => {
      if (signal.timedOut) throw new RunNowTimeoutError(ms);
    };
    const cronJob = await batch.readNamespacedCronJob({ name: cfg.cronJob, namespace: cfg.namespace });
    abandoned();
    // Unfiltered: RBAC cannot restrict list by label, and owner-only (pre-label) Jobs must be seen too.
    const { items } = await batch.listNamespacedJob({ namespace: cfg.namespace });
    abandoned();
    const active = items.find((j) => isAgentJob(j, cfg, cronJob.metadata?.uid) && !finished(j));
    if (active) return { conflict: active.metadata?.name ?? 'unknown' };
    const body = manualJobManifest(cronJob, cfg, (deps.now ?? (() => new Date()))());
    abandoned();
    const created = await batch.createNamespacedJob({ namespace: cfg.namespace, body });
    const name = created.metadata?.name;
    if (!name) throw new RunNowError('created job has no name');
    return { job: name };
  }
}

/** In-cluster BatchV1Api, created on first use (so startup never touches the cluster). */
export function lazyBatchApi(kubeConfig?: KubeConfig): BatchApiLike {
  let cached: BatchApiLike | undefined;
  const api = (): BatchApiLike => {
    if (!cached) {
      const kc = kubeConfig ?? new KubeConfig();
      if (!kubeConfig) kc.loadFromCluster();
      cached = kc.makeApiClient(BatchV1Api) as unknown as BatchApiLike;
    }
    return cached;
  };
  return {
    readNamespacedCronJob: (p) => api().readNamespacedCronJob(p),
    createNamespacedJob: (p) => api().createNamespacedJob(p),
    listNamespacedJob: (p) => api().listNamespacedJob(p),
  };
}

/** Loggable summary of a cluster error: never the request, headers or full response. */
export function clusterErrSummary(err: unknown): Record<string, unknown> {
  if (!(err instanceof Error)) return { name: 'unknown' };
  const e = err as Error & { code?: unknown; body?: unknown };
  let body = e.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      body = undefined;
    }
  }
  const status = typeof body === 'object' && body !== null ? (body as { reason?: unknown; message?: unknown }) : {};
  return {
    name: e.name,
    ...(typeof e.code === 'number' ? { code: e.code } : {}),
    ...(typeof status.reason === 'string' ? { reason: status.reason } : {}),
    ...(typeof status.message === 'string'
      ? { message: status.message.slice(0, 300) }
      : err instanceof RunNowError || err instanceof RunNowTimeoutError
        ? { message: err.message }
        : {}),
  };
}
