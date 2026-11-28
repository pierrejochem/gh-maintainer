import type { Finding, Severity } from '@ghm/core';
import { useState } from 'react';
import { safeHref } from '../url.js';

const SEVERITIES: Severity[] = ['critical', 'high', 'medium', 'low'];

export function SecurityPanel({ findings }: { findings: Record<string, Finding> }) {
  const [open, setOpen] = useState<Severity | null>(null);
  const all = Object.values(findings);
  const by = (s: Severity) => all.filter((f) => f.severity === s);
  const shown = open ? by(open).sort((a, b) => a.repo.localeCompare(b.repo) || a.title.localeCompare(b.title)) : [];
  return (
    <section className="panel" aria-labelledby="security-h">
      <h2 id="security-h">
        Security <span className="count">{all.length}</span>
      </h2>
      <div className="sev-row">
        {SEVERITIES.map((s) => {
          const n = by(s).length;
          return (
            <button
              key={s}
              type="button"
              className={`sev sev-${s}`}
              aria-expanded={open === s}
              aria-controls="sev-list"
              aria-label={`${n} ${s} findings${n > 0 ? (open === s ? ', hide list' : ', show list') : ''}`}
              disabled={n === 0}
              onClick={() => setOpen(open === s ? null : s)}
            >
              <span className="sev-n">{n}</span>
              <span className="sev-l">{s}</span>
            </button>
          );
        })}
      </div>
      {open && shown.length > 0 && (
        <ul className="findings" id="sev-list" aria-label={`${open} findings`}>
          {shown.map((f) => {
            const href = safeHref(f.url);
            return (
              <li key={f.id} className="finding">
                <span className="finding-repo">{f.repo}</span>
                {href ? (
                  <a href={href} target="_blank" rel="noopener noreferrer" title={f.title}>
                    {f.title}
                  </a>
                ) : (
                  <span title={f.title}>{f.title}</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
