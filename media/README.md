# gh-maintainer brand kit

<img src="logo/logo-horizontal.svg" alt="gh-maintainer" height="48">

## Concept

The mark is a **commit clock**. The ring is a branch lane with three commits on it. It stays open at the top right, where the next round continues. The hand points at 2 o'clock, because the agent runs every two hours. Together they say what the project is: a caretaker that walks the git graph on a schedule and keeps it tidy.

The palette is **petrol and verdigris on deep ink**: the colours of an old copper fitting that someone keeps polished. The five state colours come from the tray and stay separate from the brand colours.

## Logo

| File | Use |
|---|---|
| `logo/mark.svg` | App icon, favicon, avatar. Petrol tile, white glyph. |
| `logo/mark-mono.svg` | One colour, no tile. The glyph uses `currentColor`, so it takes the surrounding text colour. |
| `logo/logo-horizontal.svg` | Mark plus wordmark on light backgrounds. |
| `logo/logo-horizontal-dark.svg` | Mark plus wordmark on dark backgrounds (verdigris tile, mist wordmark). |

The wordmark is "gh-maintainer" in Instrument Sans SemiBold, converted to outlines. The hyphen takes the accent colour. Always write the name in lower case, also at the start of a sentence.

**Clear space.** Keep free space around the logo equal to a quarter of the mark's height on every side (16 units on the 64-unit grid).

**Minimum size.** The mark works down to 16 px. The horizontal logo needs at least 24 px of height; below that, use the mark alone.

**Don'ts.**

- Don't recolour the mark outside the brand and tray colours, and don't add gradients, shadows or outlines.
- Don't stretch, rotate or redraw the mark, and don't move the hand to another hour.
- Don't set the wordmark in another typeface or re-type it as live text.
- Don't put the light logo on dark backgrounds or the dark logo on light ones.
- Don't combine the logo with GitHub's or Dependabot's logos or the octocat, or use it in any way that suggests GitHub endorses the project. gh-maintainer is independent.

## Palette

Tokens live in [`brand.css`](brand.css) (CSS custom properties, light by default, dark under `prefers-color-scheme` and `[data-theme="dark"]`) and [`brand.json`](brand.json).

### Brand

| Token | Hex | Use |
|---|---|---|
| `--ghm-brand-ink` | `#102A33` | Primary dark surface, wordmark on light |
| `--ghm-brand-petrol` | `#0E6670` | Primary brand colour, mark tile on light |
| `--ghm-brand-verdigris` | `#6FC3B2` | Accent on dark, mark tile on dark |
| `--ghm-brand-mist` | `#EEF4F3` | Light surface, wordmark on dark |
| `--ghm-brand-slate` | `#4D646B` | Secondary text on light |
| `--ghm-brand-fog` | `#93A9AE` | Secondary text on dark |
| `--ghm-brand-deep` | `#0A1E25` | Raised dark surface |
| `--ghm-brand-line` | `#1F4651` | Graph lines and borders on dark |
| `--ghm-brand-icon` | `#2F8A8F` | Default icon colour, readable on light and dark |

### States

The semantic states match the five desktop tray states.

| Token | Tray state | Light | Dark | Tray fill |
|---|---|---|---|---|
| `--ghm-ok` | green, idle | `#24894F` | `#4CC27E` | `#2E9E5E` |
| `--ghm-running` | blue, running | `#2F6FC4` | `#62A0EC` | `#3B82D9` |
| `--ghm-waiting` | amber, approvals waiting | `#C98A12` | `#F0B545` | `#E0A21F` |
| `--ghm-critical` | red, critical finding or run error | `#C93A33` | `#F06A5F` | `#DC4239` |
| `--ghm-disconnected` | grey, disconnected | `#7D8A90` | `#8A979C` | `#8A969B` |

The light and dark values are for text and UI on those themes. The tray fills (`--ghm-tray-*`) are one mid-tone set, because a tray icon sits on panels you don't control.

## Typography

| Role | Face | Weights | Fallback |
|---|---|---|---|
| Headings, wordmark | [Instrument Sans](https://fonts.google.com/specimen/Instrument+Sans) | 600, 700 | `system-ui, sans-serif` |
| Body | [IBM Plex Sans](https://fonts.google.com/specimen/IBM+Plex+Sans) | 400, 500 | `system-ui, sans-serif` |
| Code, event names | [IBM Plex Mono](https://fonts.google.com/specimen/IBM+Plex+Mono) | 500 | `ui-monospace, monospace` |

All three are on Google Fonts under the SIL Open Font License. Text in the SVG and PNG artwork is converted to outlines, so no font needs to be installed to view it. The widget itself keeps its system font stack.

## Icons

24 px grid, 2 px stroke, round caps and joins, 2 px padding, no fills. Each icon draws with `currentColor` and sets `color="#2F8A8F"` on the root as a default, so it reads on light and dark when used as an `<img>`. When you inline an icon, a CSS rule on the `svg` (for example `svg { color: inherit; }`) overrides that default.

| File | Concept |
|---|---|
| `icons/merge.svg` | Auto-merged Dependabot PR |
| `icons/approval.svg` | Needs a human approval |
| `icons/manual-fix.svg` | Stuck PR needs a manual fix |
| `icons/branch-prune.svg` | Stale branch deleted |
| `icons/shield.svg` | Security checks |
| `icons/scanner.svg` | Local scanners (trivy, gitleaks, osv-scanner) |
| `icons/alert-critical.svg` | Critical or high finding |
| `icons/dry-run.svg` | Dry run, nothing changed on GitHub |
| `icons/widget.svg` | Web widget |
| `icons/tray.svg` | Desktop tray |

## Tray icons

The mark on a tile in the state's tray fill. The amber icon uses an ink glyph for contrast; the others use white.

| File | State |
|---|---|
| `tray/tray-idle.svg` | Green: idle |
| `tray/tray-running.svg` | Blue: a run is in progress |
| `tray/tray-waiting.svg` | Amber: approvals are waiting |
| `tray/tray-critical.svg` | Red: critical/high finding, or the last run ended `error`/`aborted` |
| `tray/tray-disconnected.svg` | Grey: no connection to the status server |

The desktop app still ships its own 32×32 PNG circles in `packages/widget-desktop/src-tauri/icons/`. These SVGs are the source for replacing them.

## Banner and social preview

| File | Size | Use |
|---|---|---|
| `banner.svg`, `banner.png` | 1280×320 | Top of the README |
| `social-preview.svg`, `social-preview.png` | 1280×640 | GitHub social preview (Settings → General → Social preview) |

The PNGs are rendered from the SVGs with resvg.

## File inventory

```
media/
  README.md                 this guide
  brand.css                 CSS custom properties, light and dark
  brand.json                the same tokens as JSON
  banner.svg  banner.png
  social-preview.svg  social-preview.png
  logo/   mark.svg  mark-mono.svg  logo-horizontal.svg  logo-horizontal-dark.svg
  icons/  merge  approval  manual-fix  branch-prune  shield  scanner
          alert-critical  dry-run  widget  tray        (.svg)
  tray/   tray-idle  tray-running  tray-waiting  tray-critical  tray-disconnected  (.svg)
```

## Licence

The brand assets are released under the same [MIT licence](../LICENSE) as the code. The fonts are not included; they are licensed separately under the SIL Open Font License.
