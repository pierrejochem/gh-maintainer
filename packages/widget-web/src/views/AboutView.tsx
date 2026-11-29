import { formatAge } from '../format.js';
import { Mark, Wordmark } from '../components/Mark.js';
import { useInfo } from '../useInfo.js';
import { InfoStatus } from './InfoStatus.js';

const REPO = 'https://github.com/pierrejochem/gh-maintainer';
const DOCS = 'https://pierrejochem.github.io/gh-maintainer/';

export const ABOUT_LINKS: { label: string; href: string; hint: string }[] = [
  { label: 'Documentation', href: DOCS, hint: 'Install, configure and operate' },
  { label: 'GitHub', href: REPO, hint: 'Source code, issues and releases' },
  { label: 'Troubleshooting', href: `${DOCS}guides/troubleshooting/`, hint: 'When something looks wrong' },
  { label: 'Report a security issue', href: `${REPO}/security`, hint: 'Private disclosure' },
];

/** Server uptime: "just started", "42s", "3h 2m", "2d 4h". */
export function uptime(startedAt: string, now: number): string {
  const age = formatAge(startedAt, now);
  return age === 'now' ? 'just started' : age;
}

/** Short sha, or null when the commit is unknown / not a sha. */
export function shortCommit(commit: string): string | null {
  return /^[0-9a-f]{7,40}$/i.test(commit) ? commit.slice(0, 7) : null;
}

export function AboutView({ baseUrl = '', now }: { baseUrl?: string; now: number }) {
  const { state, retry } = useInfo(baseUrl);
  const info = state.status === 'ok' ? state.info : null;
  const short = info ? shortCommit(info.commit) : null;
  return (
    <main className="view view-about" aria-label="About">
      <section className="panel about-hero" aria-labelledby="about-h">
        <Mark large />
        <h2 id="about-h" className="about-wordmark">
          <Wordmark />
        </h2>
        <p className="about-lede">A self-hosted agent that keeps your GitHub repositories tidy: it merges safe Dependabot updates, fixes failing ones, prunes stale branches and flags security findings, asking you before anything risky.</p>
      </section>

      {info ? (
        <section className="panel" aria-labelledby="about-server-h">
          <h2 id="about-server-h">Server</h2>
          <dl className="kv">
            <div className="kv-row">
              <dt>
                <span className="kv-label">Version</span>
              </dt>
              <dd>
                <span className="val val-mono">{info.version}</span>
              </dd>
            </div>
            <div className="kv-row">
              <dt>
                <span className="kv-label">Commit</span>
              </dt>
              <dd>
                {short ? (
                  <a className="val-mono" href={`${REPO}/commit/${info.commit}`} target="_blank" rel="noopener noreferrer" title={info.commit}>
                    {short}
                  </a>
                ) : (
                  <span className="val val-mono muted">{info.commit}</span>
                )}
              </dd>
            </div>
            <div className="kv-row">
              <dt>
                <span className="kv-label">Owner</span>
              </dt>
              <dd>
                <span className="val val-mono">{info.owner || '—'}</span>
              </dd>
            </div>
            <div className="kv-row">
              <dt>
                <span className="kv-label">Uptime</span>
              </dt>
              <dd>
                <span className="val" title={`Started ${new Date(info.startedAt).toLocaleString()}`}>
                  {uptime(info.startedAt, now)}
                </span>
              </dd>
            </div>
          </dl>
        </section>
      ) : (
        state.status !== 'ok' && <InfoStatus state={state} retry={retry} />
      )}

      <section className="panel" aria-labelledby="about-links-h">
        <h2 id="about-links-h">Links</h2>
        <ul className="link-list">
          {ABOUT_LINKS.map((l) => (
            <li key={l.href}>
              <a href={l.href} target="_blank" rel="noopener noreferrer">
                <span className="link-label">{l.label}</span>
                <span className="link-hint">{l.hint}</span>
                <span className="link-arrow" aria-hidden="true">
                  ↗
                </span>
              </a>
            </li>
          ))}
        </ul>
      </section>

      <footer className="about-legal">
        <p>Released under the MIT licence.</p>
        <p>Not affiliated with GitHub.</p>
      </footer>
    </main>
  );
}
