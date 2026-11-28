import { findingId, type Finding, type Severity } from '@ghm/core';
import { parse } from 'yaml';

type Obj = Record<string, unknown>;

const SHA_PIN = /@[0-9a-f]{40}$/i;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Local actions are trusted; docker refs need a digest; everything else needs a full 40-hex commit SHA. */
function isPinned(uses: string): boolean {
  if (uses.startsWith('./')) return true;
  if (uses.startsWith('docker://')) return uses.includes('@sha256:');
  return SHA_PIN.test(uses);
}

/** `on` may be a string, an array of event names or a map keyed by event name. */
function hasTrigger(on: unknown, event: string): boolean {
  if (typeof on === 'string') return on === event;
  if (Array.isArray(on)) return on.includes(event);
  if (isObj(on)) return Object.hasOwn(on, event);
  return false;
}

function isHeadCheckout(step: Obj): boolean {
  const uses = step['uses'];
  if (typeof uses !== 'string' || !(uses === 'actions/checkout' || uses.startsWith('actions/checkout@'))) return false;
  const ref = isObj(step['with']) ? step['with']['ref'] : undefined;
  return typeof ref === 'string' && ref.includes('github.event.pull_request.head');
}

/**
 * Static audit of one GitHub Actions workflow file. Never throws: unparseable
 * or non-mapping YAML yields a single `workflow-parse-error` finding.
 */
export function auditWorkflow(repo: string, path: string, yamlText: string): Finding[] {
  const out: Finding[] = [];
  const add = (rule: string, severity: Severity, title: string, location: string) =>
    out.push({ id: findingId(repo, 'workflow', rule, location), repo, source: 'workflow', rule, severity, title, location });

  let doc: unknown;
  try {
    doc = parse(yamlText);
  } catch {
    doc = undefined;
  }
  if (!isObj(doc)) {
    add('workflow-parse-error', 'low', `Workflow ${path} could not be parsed`, path);
    return out;
  }

  const prt = hasTrigger(doc['on'], 'pull_request_target');
  const topPerms = doc['permissions'];
  if (topPerms === 'write-all') add('permissions-broad', 'medium', `Workflow ${path} grants write-all permissions`, path);

  const jobs = isObj(doc['jobs']) ? doc['jobs'] : {};
  for (const [jobName, job] of Object.entries(jobs)) {
    if (!isObj(job)) continue;
    const jobLoc = `${path}:${jobName}`;

    const jobPerms = job['permissions'];
    if (jobPerms === 'write-all') {
      add('permissions-broad', 'medium', `Job ${jobName} in ${path} grants write-all permissions`, jobLoc);
    } else if (topPerms === undefined && jobPerms === undefined) {
      add('permissions-broad', 'medium', `Job ${jobName} in ${path} has no permissions block`, jobLoc);
    }

    // Reusable workflow call at job level.
    const jobUses = job['uses'];
    if (typeof jobUses === 'string' && !isPinned(jobUses)) {
      add('unpinned-action', 'low', `Unpinned reusable workflow ${jobUses}`, jobLoc);
    }

    const steps = Array.isArray(job['steps']) ? job['steps'] : [];
    steps.forEach((step: unknown, i) => {
      if (!isObj(step)) return;
      const loc = `${jobLoc}:${i}`;
      const uses = step['uses'];
      if (typeof uses === 'string' && !isPinned(uses)) {
        add('unpinned-action', 'low', `Unpinned action ${uses}`, loc);
      }
      if (prt && isHeadCheckout(step)) {
        add('prt-head-checkout', 'high', `pull_request_target checks out PR head in ${path} (job ${jobName})`, loc);
      }
    });
  }
  return out;
}
