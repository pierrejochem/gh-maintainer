// @ts-check
import starlight from '@astrojs/starlight';
import { defineConfig } from 'astro/config';

const SITE = 'https://pierrejochem.github.io';
const BASE = '/gh-maintainer';
const REPO = 'https://github.com/pierrejochem/gh-maintainer';
const DESCRIPTION =
  'gh-maintainer is a self-hosted GitHub maintenance bot: it auto-merges green Dependabot PRs, fixes failing ones with Claude Code, deletes stale branches and runs security scans, with a live web widget and desktop tray app.';

// Structured data (schema.org SoftwareApplication) for search engines.
const jsonLd = {
  '@context': 'https://schema.org',
  '@type': 'SoftwareApplication',
  name: 'gh-maintainer',
  description: DESCRIPTION,
  applicationCategory: 'DeveloperApplication',
  operatingSystem: 'Kubernetes, Linux, macOS, Windows',
  license: 'https://opensource.org/licenses/MIT',
  url: `${SITE}${BASE}/`,
  codeRepository: REPO,
  image: `${SITE}${BASE}/og.png`,
  offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
};

export default defineConfig({
  site: SITE,
  base: BASE,
  trailingSlash: 'always',
  integrations: [
    starlight({
      title: 'gh-maintainer',
      description: DESCRIPTION,
      logo: { light: './src/assets/logo-light.svg', dark: './src/assets/logo-dark.svg', replacesTitle: true },
      favicon: '/favicon.svg',
      social: [{ icon: 'github', label: 'GitHub', href: REPO }],
      editLink: { baseUrl: `${REPO}/edit/main/docs-site/` },
      lastUpdated: true,
      customCss: ['./src/styles/brand.css'],
      head: [
        { tag: 'meta', attrs: { property: 'og:image', content: `${SITE}${BASE}/og.png` } },
        { tag: 'meta', attrs: { property: 'og:image:width', content: '1280' } },
        { tag: 'meta', attrs: { property: 'og:image:height', content: '640' } },
        { tag: 'meta', attrs: { name: 'twitter:card', content: 'summary_large_image' } },
        { tag: 'meta', attrs: { name: 'twitter:image', content: `${SITE}${BASE}/og.png` } },
        { tag: 'meta', attrs: { name: 'keywords', content: 'github automation, dependabot auto merge, dependabot bot, stale branch cleanup, github security scanning, claude code, kubernetes cronjob, self-hosted github bot, repository maintenance' } },
        { tag: 'script', attrs: { type: 'application/ld+json' }, content: JSON.stringify(jsonLd) },
      ],
      sidebar: [
        { label: 'Start here', items: ['overview', 'quick-start'] },
        {
          label: 'Guides',
          items: ['guides/installation', 'guides/desktop-app', 'guides/manual', 'guides/operations', 'guides/troubleshooting'],
        },
        {
          label: 'Reference',
          items: ['reference/configuration', 'reference/events', 'reference/security-model', 'reference/faq'],
        },
      ],
    }),
  ],
});
