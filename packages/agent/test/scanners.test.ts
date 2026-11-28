import { existsSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { findingId, type Finding } from '@ghm/core';
import { describe, expect, test, vi } from 'vitest';
import { defaultExec, type ExecFn } from '../src/exec.js';
import { parseGitleaks, parseOsv, parseTrivy } from '../src/scanners/parse.js';
import { runScanners, SCANNER_TIMEOUT_MS } from '../src/scanners/run.js';

const REPO = 'pierrejochem/demo';
const SECRET = 'AKIAFAKEFAKEFAKE1234';

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
const fixtureText = (name: string): string =>
  readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8');

const byRule = (fs: Finding[], rule: string) => fs.find((f) => f.rule === rule);

describe('parseTrivy', () => {
  const fs = parseTrivy(REPO, fixture('trivy'));

  test('returns 2 vulns and 1 misconfig', () => {
    expect(fs).toHaveLength(3);
    expect(fs.every((f) => f.source === 'trivy' && f.repo === REPO)).toBe(true);
  });

  test('vuln: rule = VulnerabilityID, location = package@version, CRITICAL -> critical', () => {
    const loc = 'lodash@4.17.20';
    expect(byRule(fs, 'CVE-2021-23337')).toEqual({
      id: findingId(REPO, 'trivy', 'CVE-2021-23337', loc),
      repo: REPO,
      source: 'trivy',
      rule: 'CVE-2021-23337',
      severity: 'critical',
      title: expect.stringContaining('lodash'),
      location: loc,
    });
  });

  test('UNKNOWN -> low', () => {
    expect(byRule(fs, 'CVE-2099-0001')?.severity).toBe('low');
    expect(byRule(fs, 'CVE-2099-0001')?.location).toBe('left-pad@1.0.0');
  });

  test('misconfig: rule = ID, location = file:line', () => {
    const f = byRule(fs, 'DS002');
    expect(f?.severity).toBe('high');
    expect(f?.location).toBe('Dockerfile:3');
    expect(f?.id).toBe(findingId(REPO, 'trivy', 'DS002', 'Dockerfile:3'));
    expect(f?.title).toContain("Image user should not be 'root'");
  });

  test('tolerates null/missing arrays and junk input', () => {
    expect(parseTrivy(REPO, { Results: null })).toEqual([]);
    expect(parseTrivy(REPO, {})).toEqual([]);
    expect(parseTrivy(REPO, null)).toEqual([]);
    expect(parseTrivy(REPO, 'nope')).toEqual([]);
    expect(parseTrivy(REPO, { Results: [{ Target: 'x', Vulnerabilities: null, Misconfigurations: null }, null] })).toEqual([]);
  });

  test('missing severity -> low; misconfig without line uses target only', () => {
    const out = parseTrivy(REPO, {
      Results: [
        { Target: 'a', Vulnerabilities: [{ VulnerabilityID: 'CVE-1', PkgName: 'p', InstalledVersion: '1' }] },
        { Target: 'main.tf', Misconfigurations: [{ ID: 'AVD-AWS-0001', Title: 't', Severity: 'MEDIUM' }] },
      ],
    });
    expect(out.map((f) => [f.rule, f.severity, f.location])).toEqual([
      ['CVE-1', 'low', 'p@1'],
      ['AVD-AWS-0001', 'medium', 'main.tf'],
    ]);
  });

  test('same vuln in the same package across two targets is reported once', () => {
    const v = { VulnerabilityID: 'CVE-1', PkgName: 'p', InstalledVersion: '1', Severity: 'HIGH' };
    const out = parseTrivy(REPO, { Results: [{ Target: 'a', Vulnerabilities: [v] }, { Target: 'b', Vulnerabilities: [v] }] });
    expect(out).toHaveLength(1);
  });
});

describe('parseGitleaks', () => {
  const fs = parseGitleaks(REPO, fixture('gitleaks'));

  test('one leak, always high, rule = RuleID, location = File:StartLine', () => {
    const loc = 'config/settings.py:12';
    expect(fs).toEqual([
      {
        id: findingId(REPO, 'gitleaks', 'aws-access-token', loc),
        repo: REPO,
        source: 'gitleaks',
        rule: 'aws-access-token',
        severity: 'high',
        title: expect.any(String),
        location: loc,
      },
    ]);
  });

  test('never contains the secret value', () => {
    expect(fixtureText('gitleaks')).toContain(SECRET); // sanity: fixture really has it
    expect(JSON.stringify(fs)).not.toContain(SECRET);
    expect(JSON.stringify(fs)).not.toContain('AKIA');
  });

  test('tolerates null/missing input', () => {
    expect(parseGitleaks(REPO, null)).toEqual([]);
    expect(parseGitleaks(REPO, {})).toEqual([]);
    expect(parseGitleaks(REPO, [null, 1])).toEqual([]);
  });
});

describe('parseOsv', () => {
  test('one vuln, rule = id, location = package@version, severity from database_specific', () => {
    const loc = 'minimist@1.2.5';
    expect(parseOsv(REPO, fixture('osv'))).toEqual([
      {
        id: findingId(REPO, 'osv', 'GHSA-xvch-5gv4-984h', loc),
        repo: REPO,
        source: 'osv',
        rule: 'GHSA-xvch-5gv4-984h',
        severity: 'critical',
        title: expect.stringContaining('Prototype Pollution'),
        location: loc,
      },
    ]);
  });

  test('missing severity -> medium; MODERATE -> medium; LOW -> low', () => {
    const pkg = (vulns: unknown[]) => ({ results: [{ packages: [{ package: { name: 'x', version: '1' }, vulnerabilities: vulns }] }] });
    const out = parseOsv(
      REPO,
      pkg([
        { id: 'A' },
        { id: 'B', database_specific: { severity: 'MODERATE' } },
        { id: 'C', database_specific: { severity: 'LOW' } },
      ]),
    );
    expect(out.map((f) => [f.rule, f.severity])).toEqual([
      ['A', 'medium'],
      ['B', 'medium'],
      ['C', 'low'],
    ]);
  });

  test('tolerates null/missing arrays', () => {
    expect(parseOsv(REPO, { results: null })).toEqual([]);
    expect(parseOsv(REPO, { results: [{ packages: null }] })).toEqual([]);
    expect(parseOsv(REPO, { results: [{ packages: [{ package: { name: 'x', version: '1' }, vulnerabilities: null }] }] })).toEqual([]);
    expect(parseOsv(REPO, undefined)).toEqual([]);
  });
});

describe('runScanners', () => {
  const outputs: Record<string, string> = {
    trivy: fixtureText('trivy'),
    gitleaks: fixtureText('gitleaks'),
    'osv-scanner': fixtureText('osv'),
  };

  function fakeExec(behaviour: Record<string, { code: number } | 'timeout' | 'garbage'>) {
    const calls: { cmd: string; args: string[]; opts: { cwd: string; timeoutMs: number } }[] = [];
    const exec: ExecFn = async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      const b = behaviour[cmd];
      if (b === 'timeout') {
        const e = new Error('timed out');
        e.name = 'TimeoutError';
        throw e;
      }
      const out = b === 'garbage' ? 'not json' : (outputs[cmd] ?? '');
      const code = b === 'garbage' ? 0 : (b?.code ?? 0);
      // gitleaks writes its report to the file after -r, like the real binary.
      const ri = cmd === 'gitleaks' ? args.indexOf('-r') : -1;
      if (ri >= 0) {
        await writeFile(args[ri + 1] as string, out);
        return { code, stdout: '' };
      }
      return { code, stdout: out };
    };
    return { exec, calls };
  }

  test('invokes each scanner with exact args, cwd and a 10-minute timeout', async () => {
    const { exec, calls } = fakeExec({});
    const fs = await runScanners('/work/demo', REPO, exec);
    expect(SCANNER_TIMEOUT_MS).toBe(600_000);
    expect(calls).toEqual([
      { cmd: 'trivy', args: ['fs', '--scanners', 'vuln,misconfig', '-f', 'json', '.'], opts: { cwd: '/work/demo', timeoutMs: 600_000 } },
      { cmd: 'gitleaks', args: ['detect', '--no-git', '-f', 'json', '-r', expect.stringMatching(/ghm-gitleaks-[^/]+\/report\.json$/)], opts: { cwd: '/work/demo', timeoutMs: 600_000 } },
      { cmd: 'osv-scanner', args: ['-r', '--format', 'json', '.'], opts: { cwd: '/work/demo', timeoutMs: 600_000 } },
    ]);
    expect(fs).toHaveLength(5);
    expect(fs.some((f) => f.rule === 'scanner-error')).toBe(false);
  });

  test('gitleaks reports through a temp file (not /dev/stdout), ignores its stdout and removes the file', async () => {
    // Regression: gitleaks cannot open /dev/stdout when stdout is a Node pipe (ENXIO).
    const { exec, calls } = fakeExec({ gitleaks: { code: 1 } });
    const fs = await runScanners('/w', REPO, exec);
    const args = calls.find((c) => c.cmd === 'gitleaks')?.args ?? [];
    expect(args).not.toContain('/dev/stdout');
    const report = args[args.indexOf('-r') + 1] as string;
    expect(report.startsWith('/w')).toBe(false);
    expect(existsSync(dirname(report))).toBe(false);
    expect(fs.filter((f) => f.source === 'gitleaks').map((f) => f.rule)).toEqual(['aws-access-token']);
  });

  test('exit 1 with parseable JSON counts as "ran" for gitleaks and osv', async () => {
    const { exec } = fakeExec({ gitleaks: { code: 1 }, 'osv-scanner': { code: 1 } });
    const fs = await runScanners('/w', REPO, exec);
    expect(fs).toHaveLength(5);
    expect(fs.some((f) => f.rule === 'scanner-error')).toBe(false);
  });

  test('trivy: any non-zero exit is a scanner-error, even with valid JSON (trivy exits 0 with vulns)', async () => {
    const { exec } = fakeExec({ trivy: { code: 1 } });
    const fs = await runScanners('/w', REPO, exec);
    expect(fs.filter((f) => f.source === 'trivy').map((f) => f.rule)).toEqual(['scanner-error']);
  });

  test('one scanner exits >= 2: other two still report and a low scanner-error is added', async () => {
    const { exec } = fakeExec({ gitleaks: { code: 2 } });
    const fs = await runScanners('/w', REPO, exec);
    expect(fs.filter((f) => f.source === 'trivy')).toHaveLength(3);
    expect(fs.filter((f) => f.source === 'osv')).toHaveLength(1);
    const errs = fs.filter((f) => f.rule === 'scanner-error');
    expect(errs).toEqual([
      {
        id: findingId(REPO, 'gitleaks', 'scanner-error'),
        repo: REPO,
        source: 'gitleaks',
        rule: 'scanner-error',
        severity: 'low',
        title: expect.stringContaining('gitleaks'),
      },
    ]);
    expect(fs.filter((f) => f.source === 'gitleaks')).toEqual(errs);
  });

  test('timeout, rejected exec (e.g. binary missing) and unparseable output are scanner errors', async () => {
    const { exec } = fakeExec({ trivy: 'timeout', 'osv-scanner': 'garbage' });
    const fs = await runScanners('/w', REPO, exec);
    expect(fs.filter((f) => f.rule === 'scanner-error').map((f) => f.source).sort()).toEqual(['osv', 'trivy']);
    expect(fs.find((f) => f.source === 'trivy')?.title).toMatch(/timed out/i);
    expect(fs.filter((f) => f.source === 'gitleaks' && f.rule !== 'scanner-error')).toHaveLength(1);

    const missing: ExecFn = async () => {
      throw new Error('spawn trivy ENOENT');
    };
    const all = await runScanners('/w', REPO, missing);
    expect(all.map((f) => [f.source, f.rule])).toEqual([
      ['trivy', 'scanner-error'],
      ['gitleaks', 'scanner-error'],
      ['osv', 'scanner-error'],
    ]);
  });

  test('scanner-error finding never echoes scanner output (could hold a secret)', async () => {
    const exec: ExecFn = async () => ({ code: 0, stdout: `oops ${SECRET}` });
    const fs = await runScanners('/w', REPO, exec);
    expect(JSON.stringify(fs)).not.toContain(SECRET);
  });
});

/**
 * Adapts a fake that returns gitleaks JSON on stdout to the real contract:
 * gitleaks writes its report to the file after -r and prints nothing.
 */
function viaReport(exec: ExecFn): ExecFn {
  return async (cmd, args, opts) => {
    const res = await exec(cmd, args, opts);
    const ri = cmd === 'gitleaks' ? args.indexOf('-r') : -1;
    if (ri < 0) return res;
    await writeFile(args[ri + 1] as string, res.stdout);
    return { code: res.code, stdout: '' };
  };
}

describe('runScanners fix round 1', () => {
  const ok: Record<string, string> = {
    trivy: fixtureText('trivy'),
    gitleaks: fixtureText('gitleaks'),
    'osv-scanner': fixtureText('osv'),
  };

  test('osv-scanner exit 128 (no package sources) = ran with zero findings', async () => {
    const exec: ExecFn = async (cmd) => (cmd === 'osv-scanner' ? { code: 128, stdout: '' } : { code: 0, stdout: ok[cmd] ?? '' });
    const fs = await runScanners('/w', REPO, viaReport(exec));
    expect(fs.some((f) => f.rule === 'scanner-error')).toBe(false);
    expect(fs.filter((f) => f.source === 'osv')).toEqual([]);
    expect(fs).toHaveLength(4);
  });

  test('exit 128 from trivy or gitleaks is still a scanner-error', async () => {
    const exec: ExecFn = async (cmd) => (cmd === 'osv-scanner' ? { code: 0, stdout: ok[cmd] ?? '' } : { code: 128, stdout: '' });
    const fs = await runScanners('/w', REPO, viaReport(exec));
    expect(fs.filter((f) => f.rule === 'scanner-error').map((f) => f.source)).toEqual(['trivy', 'gitleaks']);
  });

  test('empty or whitespace-only stdout with exit 0 = zero findings', async () => {
    const exec: ExecFn = async (cmd) => {
      if (cmd === 'gitleaks') return { code: 0, stdout: '' };
      if (cmd === 'osv-scanner') return { code: 0, stdout: '  \n\t ' };
      return { code: 0, stdout: ok[cmd] ?? '' };
    };
    const fs = await runScanners('/w', REPO, viaReport(exec));
    expect(fs.some((f) => f.rule === 'scanner-error')).toBe(false);
    expect(fs.map((f) => f.source)).toEqual(['trivy', 'trivy', 'trivy']);
  });

  test('empty stdout with a non-zero exit is a scanner-error (a failed scanner must not resolve its findings)', async () => {
    const exec: ExecFn = async (cmd) => {
      if (cmd === 'trivy') return { code: 1, stdout: '' };
      if (cmd === 'gitleaks') return { code: 1, stdout: '' };
      return { code: 1, stdout: '  \n\t ' };
    };
    const fs = await runScanners('/w', REPO, viaReport(exec));
    expect(fs.map((f) => [f.source, f.rule])).toEqual([
      ['trivy', 'scanner-error'],
      ['gitleaks', 'scanner-error'],
      ['osv', 'scanner-error'],
    ]);
  });

  test('wrong top-level JSON shape is a scanner-error', async () => {
    const cases: Record<string, string>[] = [
      { trivy: '{"Results":[]}', gitleaks: '{}', 'osv-scanner': '[]' },
      { trivy: '[]', gitleaks: 'null', 'osv-scanner': '{"results":null}' },
      { trivy: '"x"', gitleaks: '42', 'osv-scanner': '{"other":1}' },
    ];
    for (const c of cases) {
      const exec: ExecFn = async (cmd) => ({ code: 0, stdout: c[cmd] ?? '' });
      const fs = await runScanners('/w', REPO, viaReport(exec));
      expect(fs.map((f) => [f.source, f.rule])).toEqual([
        ['trivy', 'scanner-error'],
        ['gitleaks', 'scanner-error'],
        ['osv', 'scanner-error'],
      ]);
    }
  });

  test('valid minimal shapes = ran with zero findings: trivy {SchemaVersion}, gitleaks [], osv {} or {results:[]}', async () => {
    for (const osv of ['{}', '{"results":[]}']) {
      const out: Record<string, string> = { trivy: '{"SchemaVersion":2}', gitleaks: '[]', 'osv-scanner': osv };
      const exec: ExecFn = async (cmd) => ({ code: 0, stdout: out[cmd] ?? '' });
      expect(await runScanners('/w', REPO, viaReport(exec))).toEqual([]);
    }
    // gitleaks exit 1 with an (unusual) empty array is still parseable JSON: ran.
    const exec: ExecFn = async (cmd) => (cmd === 'gitleaks' ? { code: 1, stdout: '[]' } : { code: 0, stdout: ok[cmd] ?? '' });
    expect((await runScanners('/w', REPO, viaReport(exec))).some((f) => f.rule === 'scanner-error')).toBe(false);
  });

  test('all three scanners start before any resolves; order and failure isolation kept', async () => {
    const started: string[] = [];
    const pending = new Map<string, { resolve: (r: { code: number; stdout: string }) => void; reject: (e: Error) => void }>();
    const exec: ExecFn = (cmd) =>
      new Promise((resolve, reject) => {
        started.push(cmd);
        pending.set(cmd, { resolve, reject });
      });
    const run = runScanners('/w', REPO, viaReport(exec));
    // Report dirs are created (real I/O) before the scanners start; none resolves meanwhile.
    await vi.waitFor(() => expect(started).toHaveLength(3));
    expect(started).toEqual(['trivy', 'gitleaks', 'osv-scanner']);
    // Resolve in reverse order; trivy fails.
    pending.get('osv-scanner')?.resolve({ code: 0, stdout: ok['osv-scanner'] ?? '' });
    pending.get('gitleaks')?.resolve({ code: 1, stdout: ok['gitleaks'] ?? '' });
    pending.get('trivy')?.reject(new Error('spawn trivy ENOENT'));
    const fs = await run;
    expect(fs.map((f) => [f.source, f.rule])).toEqual([
      ['trivy', 'scanner-error'],
      ['gitleaks', 'aws-access-token'],
      ['osv', 'GHSA-xvch-5gv4-984h'],
    ]);
  });
});

describe('defaultExec', () => {
  const node = process.execPath;

  test('returns exit code and stdout', async () => {
    const r = await defaultExec(node, ['-e', 'process.stdout.write("hi"); process.exit(3)'], { cwd: process.cwd(), timeoutMs: 10_000 });
    expect(r).toEqual({ code: 3, stdout: 'hi' });
  });

  test('kills the process and rejects with TimeoutError', async () => {
    const p = defaultExec(node, ['-e', 'setTimeout(() => {}, 60_000)'], { cwd: process.cwd(), timeoutMs: 100 });
    await expect(p).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  test('rejects when the binary does not exist', async () => {
    await expect(defaultExec('definitely-not-a-real-binary-ghm', [], { cwd: process.cwd(), timeoutMs: 1000 })).rejects.toThrow();
  });
});
