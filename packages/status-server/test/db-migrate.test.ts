import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openDb } from '../src/db.js';

it('opening an old database adds events_run without touching data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghm-db-'));
  const path = join(dir, 's.db');
  try {
    const first = openDb(path);
    first.exec('DROP INDEX events_run');
    first.prepare("INSERT INTO events (runId, ts, type, data) VALUES ('r', 't', 'run.started', '{}')").run();
    first.close();
    for (let i = 0; i < 2; i++) {
      const db = openDb(path);
      const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'events_run'").all();
      expect(idx).toHaveLength(1);
      expect(db.prepare('SELECT runId, ts FROM events').all()).toEqual([{ runId: 'r', ts: 't' }]);
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('renames old ai-fix / fix values on open, idempotently', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghm-db-'));
  const path = join(dir, 's.db');
  try {
    const first = openDb(path);
    first
      .prepare("INSERT INTO approvals (id, repo, pr, title, url, reason, status) VALUES ('a#1','a',1,'t','u','ai-fix','open'), ('a#2','a',2,'t','u','green','open')")
      .run();
    first
      .prepare(
        `INSERT INTO conflicts (id, repo, pr, title, url, state, step, stuckSince, nextStep, headSha, baseSha, runId, updatedAt)
         VALUES ('a#1','a',1,'t','u','conflicting',1,'x','fix','h','b','r','x'), ('a#2','a',2,'t','u','conflicting',1,'x','recreate','h','b','r','x')`,
      )
      .run();
    first.close();
    for (let i = 0; i < 2; i++) {
      const db = openDb(path);
      expect(db.prepare('SELECT id, reason FROM approvals ORDER BY id').all()).toEqual([
        { id: 'a#1', reason: 'manual-fix' },
        { id: 'a#2', reason: 'green' },
      ]);
      expect(db.prepare('SELECT id, nextStep FROM conflicts ORDER BY id').all()).toEqual([
        { id: 'a#1', nextStep: 'manual' },
        { id: 'a#2', nextStep: 'recreate' },
      ]);
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
