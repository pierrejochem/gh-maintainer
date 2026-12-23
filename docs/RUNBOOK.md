# gh-maintainer runbook

Operating gh-maintainer on the home microk8s. All commands run from the repo root.
Namespace `gh-maintainer`. Main objects: CronJob `gh-maintainer-agent`,
Deployment and Service `status-server`, PVC `status-server-data`, ConfigMap
`gh-maintainer-config`, Ingress `status-server` (host `gh-maintainer.lan`).

The manifests in `deploy/base` are install-neutral (owner `CHANGE_ME`, host
`gh-maintainer.example.com`, default Ingress/StorageClass). This cluster's values
(owner, host, `public` IngressClass, `microk8s-hostpath`, private CA, Traefik auth)
live in `deploy/overlays/pjo-vpn`; other installs copy `deploy/overlays/example`.
The agent and the status server refuse to start while the owner is `CHANGE_ME`.

Contents: [1 Prerequisites](#1-prerequisites) · [2 Secrets](#2-secrets) ·
[3 Build and deploy](#3-build-and-deploy) · [4 First-run checks](#4-first-run-checks) ·
[5 Dry-run week](#5-dry-run-week) · [6 Operations](#6-operations) ·
[7 Sandbox e2e](#7-sandbox-e2e) · [8 Desktop widget](#8-desktop-widget) ·
[9 Known risks and limitations](#9-known-risks-and-limitations)

## 1. Prerequisites

1. **Kubeconfig.** The current `~/.kube/config` fails TLS verification. Back it up (it may hold other clusters), then replace it with the one microk8s generates:

   ```sh
   cp -p ~/.kube/config ~/.kube/config.bak.$(date +%Y%m%d%H%M%S)   # keep the old one
   microk8s config > ~/.kube/config
   chmod 600 ~/.kube/config
   kubectl get nodes
   ```

2. **Addons.** Enable the ingress controller (IngressClass `public`, namespace `ingress`), cert-manager (it issues the private CA and the TLS cert, §3 and §8), hostpath storage (StorageClass `microk8s-hostpath`) and DNS:

   ```sh
   microk8s enable dns ingress cert-manager hostpath-storage
   microk8s status --wait-ready
   kubectl get ingressclass public
   kubectl get storageclass microk8s-hostpath
   kubectl -n cert-manager get pods
   ```

3. **NetworkPolicy enforcement.** `deploy/base/networkpolicy.yaml` only works if the CNI enforces it. Calico, the microk8s default, does. Flannel silently ignores NetworkPolicy.

   ```sh
   kubectl -n kube-system get pods -l k8s-app=calico-node   # must list Running pods
   ```

   If this lists nothing, the default-deny and status-server policies are not enforced, so any pod can POST `/events` with a stolen token.

4. **Name resolution.** Point `gh-maintainer.lan` at the node's LAN IP, either with a LAN DNS record or on each client:

   ```sh
   echo "<node-lan-ip> gh-maintainer.lan" | sudo tee -a /etc/hosts
   ```

5. **Local tools:** docker (image build), `htpasswd` (Debian: `apache2-utils`), `openssl`. The sandbox script also needs `gh`, `git` and `npm`.

## 2. Secrets

Never commit real values. `.gitignore` already covers `deploy/secret.yaml` and `deploy/auth.htpasswd`. Don't paste tokens into the widget, issues or logs.

### GitHub fine-grained PAT (`GITHUB_TOKEN`)

GitHub → Settings → Developer settings → Fine-grained tokens. Resource owner `pierrejochem`, **All repositories**. Repository permissions:

| Permission | Access |
|---|---|
| Contents | Read and write |
| Pull requests | Read and write |
| Administration | Read-only |
| Actions | Read-only |
| Issues | Read-only |
| Dependabot alerts | Read-only |
| Code scanning alerts | Read-only |
| Secret scanning alerts | Read-only |
| Metadata | Read-only (mandatory) |

**Do not grant Workflows.** Spec §6 listed Workflows RW for fixes that touch workflow files. This is a deliberate deviation: a push that adds or modifies a workflow runs with the repo's secrets before any human approval, so workflow edits must be made by hand. The agent never pushes code, and without Workflows permission GitHub rejects such a push anyway.

The status-server uses the same token for `/approve` (merge) and `/reject` (comment).

### Event token (`EVENT_TOKEN`)

This is the bearer token the agent uses to POST `/events` to the status-server.

```sh
openssl rand -hex 32
```

### Create the secrets

The namespace must exist first:

```sh
kubectl apply -f deploy/base/namespace.yaml

# 1. App secret: copy the template, fill in the two values, apply.
cp deploy/secret.example.yaml deploy/secret.yaml
chmod 600 deploy/secret.yaml         # before any real value goes in
$EDITOR deploy/secret.yaml           # replace the two REPLACE_ME_* values
kubectl apply -f deploy/secret.yaml
shred -u deploy/secret.yaml 2>/dev/null || rm -f deploy/secret.yaml   # the cluster has it now

# 2. Ingress basic auth (key `auth`, htpasswd format; -B = bcrypt).
htpasswd -cB deploy/auth.htpasswd <user>
kubectl -n gh-maintainer create secret generic gh-maintainer-auth --from-file=auth=deploy/auth.htpasswd          # ingress-nginx
kubectl -n gh-maintainer create secret generic gh-maintainer-traefik-auth --from-file=users=deploy/auth.htpasswd # Traefik
```

Current microk8s ships **Traefik** as its `ingress` addon. Traefik ignores the `nginx.ingress.kubernetes.io/*` annotations and uses the `basic-auth` Middleware from the component `deploy/components/traefik`, which reads its own single-key secret `gh-maintainer-traefik-auth`. Traefik rejects a secret with more than one key. Create both secrets so either controller works. After deploying, check that auth is enforced: `curl -sk -o /dev/null -w "%{http_code}\n" https://gh-maintainer.lan/state` must print `401`.

Check the keys without printing the values:

```sh
kubectl -n gh-maintainer get secret gh-maintainer \
  -o go-template='{{range $k, $v := .data}}{{$k}}{{"\n"}}{{end}}'
# expected: EVENT_TOKEN, GITHUB_TOKEN (plus TERMINAL_TOKEN, GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY with the fix console)
```

The agent reads the tokens as files `/secrets/<KEY>` (secret volume, mode 0400, group 10001), never from env. The status-server gets `EVENT_TOKEN` and `GITHUB_TOKEN` as env (`secretKeyRef`).

**Rotation:** recreate `deploy/secret.yaml` from the template (`chmod 600` first), `kubectl apply -f deploy/secret.yaml`, delete the file again, then `kubectl -n gh-maintainer rollout restart deployment/status-server`. The next agent job picks up the new files by itself.

### Fix console secrets (optional)

The manual fix console needs a GitHub App and three more keys in the same Secret. **Create them before you apply the manifests that enable it**: the status-server reads `TERMINAL_TOKEN` and `GITHUB_APP_ID` through required `secretKeyRef`s and stays in `CreateContainerConfigError` while a key is missing.

- GitHub → Settings → Developer settings → GitHub Apps → New. Repository permissions: Contents **Read and write**, Metadata **Read-only**. No webhook, no Workflows. Install it on the owner's repositories, generate a private key.
- Add to the Secret `gh-maintainer`: `TERMINAL_TOKEN` (`openssl rand -hex 32`), `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` (the PEM). `deploy/secret.example.yaml` has the commented lines.
- Enable `deploy/components/fix-console` in the overlay and pin `FIX_SHELL_IMAGE` to the release (`ghcr.io/pierrejochem/gh-maintainer-fix-shell:<tag>`; `deploy/overlays/pjo-vpn` does both). Bump that tag with the other two on every release. The GHCR package `gh-maintainer-fix-shell` must be public: the session pods set no `imagePullSecrets`.
- With none of `TERMINAL_TOKEN`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_FILE`, `FIX_SHELL_IMAGE` set, the terminal is off (`503 terminal disabled`); with only some set, the status-server exits at start.

Read the terminal risk in §9 first. Rotation: change the Secret key and restart the status-server.

## 3. Build and deploy

```sh
scripts/build-images.sh --import
```

This builds `gh-maintainer/agent:<git short sha>` and `gh-maintainer/status-server:<sha>` with docker, rewrites `newTag:` in `deploy/kustomization.yaml` to that sha, and imports both images into microk8s containerd (`imagePullPolicy: Never`, so there is no registry). Build from a clean, committed tree, since the tag is the commit. Afterwards `deploy/kustomization.yaml` shows as modified; commit it or keep it local. The images are linux/amd64 only.

```sh
kubectl kustomize deploy | less      # optional: review the rendered manifests
kubectl apply -k deploy
```

The `deploy/` root renders the neutral base (owner `CHANGE_ME`, no Traefik auth,
no private CA), so the agent and the status server refuse to start until the
owner is set. It is meant for development with locally built images; patch the
owner in a kustomization outside `deploy/` (one inside `deploy/overlays/` that
builds on `deploy/` makes kustomize stop with "cycle detected"). The home
cluster is deployed from GHCR with `deploy/overlays/pjo-vpn` (§5).

The ConfigMap ships with `dryRun: true`. Keep it that way for the first week (§5).

Verify:

```sh
kubectl -n gh-maintainer get pods,svc,ingress,pvc,certificate,cronjob
kubectl -n gh-maintainer rollout status deployment/status-server
kubectl -n cert-manager get certificate gh-maintainer-ca        # READY=True (the private CA)
kubectl -n gh-maintainer get certificate gh-maintainer-tls      # READY=True (leaf, issued by the CA)

# Trigger one agent run now instead of waiting for the schedule (0 */2 * * *):
kubectl -n gh-maintainer create job --from=cronjob/gh-maintainer-agent e2e-1
kubectl -n gh-maintainer get job e2e-1 -w
kubectl -n gh-maintainer logs -f job/e2e-1 -c agent
kubectl -n gh-maintainer logs deployment/status-server --tail=100
```

A healthy job ends with `gh-maintainer: run <runId> finished {...}` and `Completed`. Delete manual jobs when you are done: `kubectl -n gh-maintainer delete job e2e-1`. Each manual job needs a new name (`e2e-2`, ...).

Open the widget at **https://gh-maintainer.lan/** and log in with the htpasswd user. The cert is issued by a private CA (`ClusterIssuer gh-maintainer-ca`, itself bootstrapped by `gh-maintainer-selfsigned`), so the browser warns until you trust that CA once on each client (§8). The leaf is renewed automatically; the CA (10 years) stays the same.

Only these UI paths are routed by the ingress: `/`, `/state`, `/info`, `/stream`, `/approve/*`, `/reject/*` and `/assets/*`, plus `/fix-sessions` with the fix-console component. Agent routes such as `/events` and `/healthz` are not reachable from outside.

### Deploy from GHCR

Instead of building locally, you can use the images that `.github/workflows/release.yml` pushes to `ghcr.io/pierrejochem/gh-maintainer-agent` and `ghcr.io/pierrejochem/gh-maintainer-status-server` (linux/amd64; tags `main`, `sha-<short>`, `<version>`, `<major>.<minor>`). The overlay `deploy/overlays/ghcr` reuses `deploy/base` with those images and `imagePullPolicy: IfNotPresent`. The local `deploy/` root above is unaffected.

```sh
# Follow main (tag `main`):
kubectl apply -k deploy/overlays/ghcr

# Or a release: every vX.Y.Z GitHub release carries the rendered manifests.
gh release download v1.6.0 -R pierrejochem/gh-maintainer -p 'gh-maintainer-1.6.0.yaml'
kubectl apply -f gh-maintainer-1.6.0.yaml
```

To pin another tag in the overlay, use `kustomize edit set image` if kustomize is installed, otherwise sed the tag:

```sh
(cd deploy/overlays/ghcr && kustomize edit set image \
  gh-maintainer/agent=ghcr.io/pierrejochem/gh-maintainer-agent:1.6.0 \
  gh-maintainer/status-server=ghcr.io/pierrejochem/gh-maintainer-status-server:1.6.0)
# or
sed -i 's/^    newTag: .*/    newTag: "1.6.0"/' deploy/overlays/ghcr/kustomization.yaml
kubectl kustomize deploy/overlays/ghcr | grep image:   # check, then apply -k
```

With `main` and `IfNotPresent`, a node keeps the image it already has. Pin a version or `sha-<short>` tag to roll forward.

**Registry access.** GHCR packages start private, and the kubelet pulls anonymously. Either:

- **Make both packages public (simplest):** GitHub → your profile → Packages → `gh-maintainer-agent` → Package settings → Danger Zone → Change visibility → Public. Repeat for `gh-maintainer-status-server`.
- **Or give the cluster a pull secret:** create a classic PAT with only `read:packages`, then:

  ```sh
  read -rs GHCR_PAT    # paste the token; it stays out of shell history
  kubectl -n gh-maintainer create secret docker-registry ghcr-pull \
    --docker-server=ghcr.io --docker-username=pierrejochem --docker-password="$GHCR_PAT"
  unset GHCR_PAT
  # Both workloads run as the namespace's default ServiceAccount:
  kubectl -n gh-maintainer patch serviceaccount default \
    -p '{"imagePullSecrets":[{"name":"ghcr-pull"}]}'
  ```

## 4. First-run checks

1. **The agent can read `/secrets`.** If any secret file is missing, empty or unreadable, the job log shows `gh-maintainer: startup failed: <reason>` and the pod exits 1 (`Error`). Check the job log. Then check the secret keys (§2) and that the pod runs as uid 10001 with `fsGroup: 10001`. A `401` from GitHub also exits 1, so check the PAT.

   ```sh
   kubectl -n gh-maintainer logs job/e2e-1 -c agent | grep -E 'startup failed|run failed' || echo "no startup errors"
   ```

2. **The hostpath PV is writable by uid 10001.** microk8s-hostpath ignores `fsGroup`. If `/data` is not writable, the status-server crash-loops on opening `/data/state.db`.

   ```sh
   kubectl -n gh-maintainer exec deploy/status-server -- \
     node -e "require('fs').accessSync('/data', require('fs').constants.W_OK); console.log('writable')"
   # If not writable, fix ownership on the node:
   PV=$(kubectl -n gh-maintainer get pvc status-server-data -o jsonpath='{.spec.volumeName}')
   DIR=$(kubectl get pv "$PV" -o jsonpath='{.spec.hostPath.path}')
   sudo chown 10001:10001 "$DIR"
   kubectl -n gh-maintainer rollout restart deployment/status-server
   ```

3. **The ingress namespace label matches the NetworkPolicy.** The `status-server-ingress` policy admits traffic from the namespace labelled `kubernetes.io/metadata.name=ingress`, where microk8s runs its ingress controller (Traefik on current microk8s, nginx on older releases). If the controller lives elsewhere, the widget gets 502/504.

   ```sh
   kubectl get ns ingress --show-labels          # must include kubernetes.io/metadata.name=ingress
   kubectl -n ingress get pods                   # traefik-* (or nginx-ingress-microk8s-controller-*) Running
   # Negative test: a random pod in the namespace must NOT reach the server (expect a timeout).
   kubectl -n gh-maintainer run np-test --rm -it --restart=Never --image=busybox:1.36 -- \
     wget -qO- -T 3 http://status-server:8080/healthz
   ```

4. **The widget connects.** The page loads, shows the last run, and the feed updates within 2s while a job runs. From the CLI:

   ```sh
   curl -sk -u <user> https://gh-maintainer.lan/state | head -c 300; echo
   curl -sk -o /dev/null -w '%{http_code}\n' https://gh-maintainer.lan/state   # 401 without auth
   ```

## 5. Dry-run week

With `dryRun: true`, every mutating GitHub call is replaced by an event, and nothing is changed on GitHub:

| Event | Meaning |
|---|---|
| `action.would_merge` `{pr, method, sha?}` | A green patch/minor Dependabot PR would be squash-merged. |
| `action.would_delete_branch` `{branch}` | A stale branch (>90 days, no open PR, or a merged PR at the tip) would be deleted. |
| `action.would_comment` `{pr, body}` | A comment would be posted (`@dependabot rebase`/`recreate`, approval closed). |

Findings and approvals (`approval.requested`) are real in dry run. In dry run the ladder does not advance and `pr.manual_required` is not sent. **`/approve` from the widget still merges for real, even in dry run.** The widget shows a DRY-RUN badge.

Run it for a week. Each day, review the feed:

- Would any `would_delete_branch` hit a branch you want to keep? Add it to `branches.keep` in `deploy/base/configmap.yaml`. `main`, `master`, `develop` and `release/*` are always kept, and so are the default branch and protected branches.
- Are the `would_merge` targets really safe patch/minor bumps?

Use `repos.include` / `repos.exclude` (repo names, not `owner/name`) to narrow the scope. A Dependabot PR with failing checks stays `pr.pending` with reason `checks-failed`; nothing fixes it automatically.

`pr.pending` reasons: `checks` (CI running or mergeability not computed yet), `blocked` (a green patch/minor bump, but GitHub's `mergeable_state` is not `clean`/`has_hooks`: branch protection, required reviews, behind base, draft; majors go to the approval queue regardless), `head moved` (a push landed between the check and the sha-pinned merge), `checks-failed` (CI failed), `conflict state unavailable`, and `error` (one PR failed, e.g. a 405 from GitHub; `data.message` has the scrubbed reason; the rest of the repo still runs).

**Flip to live:**

```sh
$EDITOR deploy/overlays/<yours>/config.yaml   # dryRun: true  ->  dryRun: false
kubectl apply -k deploy/overlays/<yours>
kubectl -n gh-maintainer get configmap gh-maintainer-config -o jsonpath='{.data.config\.yaml}' | grep dryRun
```

The base keeps `dryRun: true` as the safe default; never edit it for one install. `deploy/overlays/pjo-vpn` is this cluster's overlay (GHCR images pinned to a `sha-<short>` tag, `dryRun: false`, owner, host, classes, Traefik auth and private CA):

```sh
kubectl kustomize deploy/overlays/pjo-vpn | ssh pjo-vpn microk8s kubectl apply -f -
```

The next job reads the new config; no restart is needed. **From then on the agent really merges PRs, posts comments and deletes branches.** To go back, set `dryRun: true` and re-apply.

## 6. Operations

**Restore a deleted branch.** Each real deletion emits `branch.deleted` `{name, sha, reason}`. You can see it in the widget feed, or query `/state` (the last 100 events):

```sh
curl -sk -u <user> https://gh-maintainer.lan/state \
  | jq '.recentEvents[] | select(.type=="branch.deleted") | {repo, data}'
# then, in a clone of that repo:
git fetch origin <sha>          # if the commit is not in your clone
git push origin <sha>:refs/heads/<name>
```

GitHub keeps unreferenced commits for a while, but not forever, so restore soon after the deletion.

**Approve or reject from the widget.** Approvals are queued for major or unparseable bumps and for every PR with a commit that is not Dependabot's (reason `manual-fix`: a commit pushed from the fix console, or a human edit). Such a PR is never auto-merged, even after its CI turns green. If Dependabot rebases it (dropping the extra commits), it is treated as a plain Dependabot PR again. Conflicted or out-of-date Dependabot PRs climb a ladder (`@dependabot rebase`, then `@dependabot recreate` after 24 h, then a hand-over to you after 48 h, `dependabot.conflicts.manualAfterHours`); the widget's Conflicts panel shows each one and its conflicting files. A PR with a foreign commit skips straight to the hand-over.

**Fix a stuck PR manually (fix console).** A PR at step 3 shows **needs manual fix** with a **Fix manually** button. It asks for the terminal token (`TERMINAL_TOKEN`, kept in the browser's localStorage), then the status-server starts a pod `fix-shell-<id>` with a per-session Secret, the pod clones the Dependabot branch and starts a merge of the base into it. In the terminal: resolve the files, `git add <files>`, `git commit`, `git push origin HEAD`. The next agent run sees the foreign commit and the PR goes to the approval queue as `manual-fix`. **Press Esc twice** to give the keyboard back to the page. Limits: 55 min total (the GitHub token is revoked on close), 30 min without terminal activity, one session per PR, one console at a time per session (a second window takes over; a status-server restart ends live sessions). **Close session** deletes the pod and Secret (`kubectl -n gh-maintainer get pods,secrets -l app=fix-shell` should be empty afterwards). A push that touches `.github/workflows` is refused by GitHub.

- **Approve** re-checks the PR (open, green, mergeable, `mergeable_state` `clean`/`has_hooks`; otherwise 409 `blocked by branch protection` with the approval left open), then merges it with the configured `dependabot.mergeMethod` (squash by default, and when the config is unreadable), pinned to the checked head sha. If the repo forbids that method, 409 `merge method not allowed on this repo`, approval left open. If the PR changed, was already merged or closed, or the approval was clicked twice, it returns 409 with a reason and closes the approval.
- **Reject** asks for confirmation. It posts a closing comment on the PR (the PR itself stays open) and marks the approval `rejected`.

**How a reject sticks.** The agent re-requests open approvals every run. A request for a rejected PR with the same title and reason is stored with `data.ignored=true` and hidden. A new Dependabot version (the title changes) or a new reason (e.g. major → manual-fix) asks again. A merged or closed approval reopens if requested again. To undo a reject, merge or close the PR on GitHub yourself.

**Rate limits.** The agent checks the PAT's remaining REST quota (5000/h) before each repo. Below 100, or on a rate-limit error anywhere, it emits `run.rate_limited` (`remaining` may be `null`), marks the interrupted repo `pending`, finishes the run and resumes on the next schedule. Local scans (trivy, gitleaks, osv-scanner) run at most once per 24h per repo, and no new scans start after 60 min of run time. The repo order rotates every run (start index = 2-hour slot since the epoch mod the number of repos), so the repos at the end of the list are not always the ones cut off. Seeing an occasional `run.rate_limited` is normal on a first run across many repos.

A scanner that fails (non-zero trivy exit, gitleaks/osv exit 1 without JSON or with the wrong JSON shape, timeout) reports a low `scanner-error` finding and its source is left out of the run, so its earlier findings stay open instead of being resolved.

**Logs and the stdout fallback.** The agent POSTs events to `http://status-server:8080/events` in chunks of at most 500 and retries 3 times (1s/2s/4s) on network errors, timeouts, 5xx, 408 and 429. If the server is still unreachable, or answers any other 4xx (not retried, e.g. a wrong `EVENT_TOKEN`), it writes each event to stdout as one JSON line and drops it, and maintenance continues regardless. Those events are only in the job log:

```sh
kubectl -n gh-maintainer get jobs                               # cronjob keeps last 3 ok / 3 failed
kubectl -n gh-maintainer logs job/<job-name> -c agent | grep '^{' | jq -c '{type, repo, data}'
kubectl -n gh-maintainer logs deployment/status-server          # JSON request log, prune messages
```

Events are kept for 30 days (pruned daily). A run with `run.started` but no `run.finished` (killed pod, `activeDeadlineSeconds: 5400` hit) is marked `aborted` when the next run starts.

**Pause and resume.**

```sh
kubectl -n gh-maintainer patch cronjob gh-maintainer-agent -p '{"spec":{"suspend":true}}'
kubectl -n gh-maintainer patch cronjob gh-maintainer-agent -p '{"spec":{"suspend":false}}'
kubectl -n gh-maintainer get jobs                                 # optional: stop a running job too
kubectl -n gh-maintainer delete job <job-name>
```

**Upgrade:** commit, then `scripts/build-images.sh --import` and `kubectl apply -k deploy`. The status-server uses the `Recreate` strategy (SQLite on an RWO volume), so expect a few seconds of widget downtime.

## 7. Sandbox e2e

`scripts/seed-sandbox.sh` creates and seeds the **private** repo `<you>/gh-maintainer-sandbox`, where `<you>` is the account `gh` is logged in as (override with `OWNER=...`). It asks `Create/seed <repo>? [y/N]` before any write; pass `--yes` to skip the prompt. It is idempotent: an existing repo is not recreated, and only missing branches or PRs are added. A `merged-feature` branch deleted by a live run is restored at the merged PR's head. It works in a `mktemp -d` clone. It needs an authenticated `gh` with the `workflow` scope (`gh auth refresh -s workflow`, used to push `ci.yml`), plus `git` and `npm`. Safety checks: `OWNER` must match `^[A-Za-z0-9-]+$`, and an existing repo is only seeded when `gh repo view --json isPrivate` says it is private. `bash scripts/seed-sandbox.test.sh` tests those checks and `test.js` without contacting GitHub.

```sh
scripts/seed-sandbox.sh
```

It seeds:

- `main`: `package.json` with `lodash` 4.17.20, `package-lock.json`, `test.js` (fails on any lodash other than 4.17.20; an existing `test.js` is not rewritten), `.github/workflows/ci.yml` (`actions/checkout@v4`, no `permissions`, runs `npm test`) and `.github/dependabot.yml` (npm, weekly). There is no `SECURITY.md`.
- `old-feature`: one commit backdated about 120 days.
- `merged-feature`: a merged PR; the branch is kept.
- `dependabot/npm_and_yarn/lodash-4.17.21`: PR **Bump lodash from 4.17.20 to 4.17.21**, with failing CI.

Point the agent at the sandbox only, with dry run on. In `deploy/base/configmap.yaml`:

```yaml
dryRun: true
repos: { include: [gh-maintainer-sandbox], exclude: [] }
```

```sh
kubectl apply -k deploy
# e2e-1 was used in §3; a manual job name can't be reused until that job is deleted.
kubectl -n gh-maintainer create job --from=cronjob/gh-maintainer-agent e2e-2
kubectl -n gh-maintainer logs -f job/e2e-2 -c agent
```

Expected in the widget and `/state`:

- `action.would_delete_branch` for `old-feature` and `merged-feature`, and nothing for `main` or the open-PR branch.
- Findings: `unpinned-action` (checkout@v4), `permissions-broad` (job `test` has no permissions block), `no-security-md`, and an osv-scanner/trivy vulnerability on `lodash@4.17.20` (fixed in 4.17.21). Expect also `no-branch-protection`, plus `dependabot-alerts-disabled` while Dependabot alerts are off, and `secret-scanning-disabled` depending on the repo's settings.
- `run.finished` with `errors: 0`.

**Limitation: the seeded "Dependabot" PR is authored by you, not `dependabot[bot]`.** The agent only processes PRs from `dependabot[bot]`, so it ignores this PR. You will **not** see a `pr.pending` or approval event for it. To exercise the Dependabot path:

1. Close the fake PR and delete its branch. Dependabot would use the same branch name.
2. Make sure Dependabot version updates are enabled for the repo (it reads the seeded `.github/dependabot.yml`; repo Settings → Code security). Optionally enable Dependabot alerts.
3. Wait for Dependabot to open its own `Bump lodash from 4.17.20 to 4.17.21` PR. Its CI fails because of `test.js`. The next run classifies it as a patch bump with failing checks and reports `pr.pending` with reason `checks-failed`. Nothing is changed on the PR.

Afterwards, reset `repos.include: []` (all repos) or keep the sandbox excluded, and re-apply.

## 8. Desktop widget

See [`packages/widget-desktop/README.md`](../packages/widget-desktop/README.md) for the full guide. In short:

- Install the Tauri system libraries (`libwebkit2gtk-4.1-dev`, `libsoup-3.0-dev`, `libgtk-3-dev`, `libayatana-appindicator3-dev`, ... listed in the README).
- Build: `corepack pnpm install`, then in `packages/widget-desktop` run `corepack pnpm tauri build`. Install the bundle from `/tmp/cargo-target/release/bundle/` (the `.deb` or the AppImage). Don't set `CARGO_TARGET_DIR`.
- On first launch, the Settings screen asks for the server URL (`https://gh-maintainer.lan`), username and password; **Test connection** checks them. Use a dedicated htpasswd user, because the app stores the password in plain text in `settings.json`.
- **Settings…** in the tray menu reopens it (Cancel returns to the widget); **About gh-maintainer** shows app and server versions.

**Trust the private CA** (once per client). The tray's background task uses reqwest with rustls and the **system** trust store (`rustls-tls-native-roots`), so it trusts `gh-maintainer.lan` once the CA is installed system-wide:

```sh
kubectl -n cert-manager get secret gh-maintainer-ca -o jsonpath='{.data.ca\.crt}' | base64 -d > /tmp/gh-maintainer-ca.crt
openssl x509 -in /tmp/gh-maintainer-ca.crt -noout -subject -enddate    # CN = gh-maintainer CA
sudo cp /tmp/gh-maintainer-ca.crt /usr/local/share/ca-certificates/gh-maintainer-ca.crt   # must end in .crt
sudo update-ca-certificates
curl -s -o /dev/null -w '%{http_code}\n' https://gh-maintainer.lan/state   # 401 (auth), not a TLS error
rm /tmp/gh-maintainer-ca.crt
```

Browsers: Firefox uses its own store (Settings → Privacy & Security → Certificates → View Certificates → Authorities → Import, tick "identify websites"), or set `security.enterprise_roots.enabled`. Chrome/Chromium on Linux uses the NSS db (`certutil -d sql:$HOME/.pki/nssdb -A -t "C,," -n gh-maintainer-ca -i <file>`). The Tauri webview (WebKitGTK) uses the system store, so `update-ca-certificates` covers it; restart the app afterwards. To remove the CA later, delete the file and run `sudo update-ca-certificates --fresh`.

## 9. Known risks and limitations

- **The fix console is remote code execution in the cluster.** From outside the cluster, anyone who has both the ingress basic-auth login and `TERMINAL_TOKEN` gets a shell in a pod in the `gh-maintainer` namespace, with a one-hour GitHub App token (Contents write, one repository) in a file. The pod has no service account token and may only open connections to DNS and public port 443 (needs a CNI that enforces NetworkPolicy), so a shell can exfiltrate data to any public HTTPS host. Inside the cluster the base NetworkPolicy admits agent pods and the ingress and `kube-system` namespaces to the status-server without basic auth, so a compromised pod there needs only `TERMINAL_TOKEN`. The egress policy only blocks the cluster and node networks if their addresses are private; a node or API server on a public IP:443 stays reachable. Both secrets must be strong; leave the component out of the overlay if you do not use it.
- **A console push runs CI with your Actions secrets.** A push to the Dependabot branch from the console is not Dependabot's, so GitHub runs the PR's existing workflows with the repo's full Actions secrets and the new dependency's code **before** any human approval. Withholding Workflows only blocks workflow-file edits. Use the console only where that is acceptable.
- **Pod Security Admission `restricted` is enforced on the namespace** by the label in `deploy/base/namespace.yaml`, because the status-server can create pods in its namespace (RBAC: pods create/delete/list/get, pods/exec, secrets create/delete/list). On an existing install re-apply `deploy/base/namespace.yaml` (try `kubectl label --dry-run=server --overwrite namespace gh-maintainer pod-security.kubernetes.io/enforce=restricted` first). All workloads of this repo comply; your own extra workloads in the namespace must too.
- **`secrets list` exposes every Secret in the namespace.** The Role needs `list` to remove orphaned per-session Secrets, and RBAC cannot restrict it to labelled Secrets. That includes `gh-maintainer` itself. Pod `create` plus `pods/exec` gives the same reach, so a compromised status-server equals a compromised namespace.
- **The terminal ticket shows up in logs.** The single-use, 60-second ticket is in the WebSocket URL: ingress access logs and Fastify's default 404 message can contain it. Low impact because it works once. The WebSocket `Origin` must equal the `Host` header, so proxies must preserve `Host`.
- **Console commits use a generic identity.** `gh-maintainer fix shell <noreply@github.com>` unless you run `git config` in the shell. The agent treats them as foreign (approval reason `manual-fix`).
- **The token is in the clone argv.** `git clone https://x-access-token:<token>@github.com/...` puts the PAT on the git command line, which is visible in `/proc/<pid>/cmdline` to processes in the pod while the clone runs.
- **Workflow changes need a human.** No token has the Workflows permission, so GitHub rejects any push that changes `.github/workflows`, also from the console. Do such PRs on your own machine.
- **The desktop app is not runtime-tested on this machine.** The Tauri system libraries were missing during development. Only `tray-core` (cargo tests) is verified, and the tray, notifications and webview auth have never run. reqwest now uses the system trust store, so the tray should trust `gh-maintainer.lan` once the private CA is installed (§8); this has not been verified on a real build.
- **The images are amd64 only.** The scanner binaries and checksums are for linux/amd64.
- **The base images are not digest-pinned.** `node:22-slim` is a tag, and apt packages float. The scanner binaries are pinned. Rebuilds are not bit-for-bit reproducible.
- **There is a single status-server replica.** SQLite runs on an RWO hostpath volume with `Recreate`, so there is no HA. The widget is down during restarts and node maintenance, while the agent keeps working (stdout fallback). The PVC lives on the node's disk, so back up `state.db` if the history matters.
- **The emitter may duplicate events.** If a POST succeeded but the response was lost (timeout), the retry sends the same events again. The server has no idempotency key, so the feed can show duplicates.
- **0.x minor bumps auto-merge.** Classification is plain semver: `0.4.1 → 0.5.0` is a "minor" and is auto-merged when green, although in 0.x a minor bump may break the API. Exclude such repos, or rely on CI catching the break.
- **PRs without CI stay pending forever.** With no check runs and no commit statuses the checks state is `pending`, so the PR is never merged (`pr.pending` reason `checks` every run). Merge such PRs by hand or add CI.
- **Blocked PRs are pending, not merged.** A green patch/minor PR whose `mergeable_state` is `blocked`, `behind`, `unstable`, `draft` or `unknown` gets `pr.pending` reason `blocked` every run until GitHub reports it `clean`/`has_hooks` (e.g. after required reviews or an "Update branch"). Major bumps still reach the approval queue, but **Approve** on a blocked PR answers 409 `blocked by branch protection` and leaves the approval open: give the required review (or update the branch) on GitHub, then approve again.
- **Scanner output is read into memory unbounded.** trivy/gitleaks/osv-scanner stdout is buffered whole before parsing. A huge monorepo could push the agent container past its 3Gi memory limit (OOMKilled, run `aborted`). Exclude such repos with `repos.exclude`.
- **Dependabot commit identity is assumed.** A PR counts as untouched only when every commit's author is `dependabot[bot]` (by GitHub login, or by Dependabot's name and noreply email when no login is linked) and its committer is `dependabot[bot]` or GitHub itself (`web-flow`, as on signed Dependabot commits). Commits from the fix console and from the removed AI fixer (`gh-maintainer@users.noreply.github.com`) are foreign too. Git identities can be forged by anyone with push access; this check protects against casual edits, not against a malicious collaborator. If GitHub changes how it records Dependabot commits, those PRs go to the approval queue as `manual-fix` instead of auto-merging (safe, but noisy).
- Private-CA TLS: every client must trust the CA (§8) or skip verification (`curl -k`).
- A rate-limited run stops the whole run, not just the current repo. Repos are picked up in the next run.
