---
title: Troubleshooting
description: "Fix common gh-maintainer problems: unset owner, Traefik basic auth, 404 and 503 errors, untrusted private CA, scanner errors, stuck dry run and rate limits."
---

Each entry lists the symptom, the cause, how to confirm it and the fix. Replace `gh-maintainer.example.com` with your host and `<user>` with your basic-auth user.

## Ingress and widget

### The widget opens without a password on Traefik

**Cause:** Traefik ignores the `nginx.ingress.kubernetes.io/auth-*` annotations in the base. On Traefik, basic auth comes only from the `basic-auth` Middleware in the component `deploy/components/traefik`. If your overlay doesn't include the component, the Middleware is missing and the Ingress does not reference it, so the widget is open to anyone who can reach the ingress.

**Confirm:** a request without credentials must answer `401`:

```sh
curl -sk -o /dev/null -w '%{http_code}\n' https://gh-maintainer.example.com/state
kubectl -n gh-maintainer get middleware basic-auth
kubectl -n gh-maintainer get ingress status-server \
  -o jsonpath='{.metadata.annotations.traefik\.ingress\.kubernetes\.io/router\.middlewares}'; echo
```

**Fix:** add the `deploy/components/traefik` component to your overlay (`components: [../../components/traefik]`, as in `deploy/overlays/example`), apply the overlay and create the Traefik secret, see [Traefik basic auth](/gh-maintainer/guides/installation/#traefik). The annotation must read `gh-maintainer-basic-auth@kubernetescrd`.

### Traefik answers 404, or logs "must be single element exactly"

**Cause:** the Middleware from the `deploy/components/traefik` component cannot load its secret. `gh-maintainer-traefik-auth` must exist and hold **exactly one key, `users`**. Traefik rejects a secret with more keys, and it does not use the nginx secret `gh-maintainer-auth` (key `auth`).

**Confirm:**

```sh
kubectl -n gh-maintainer get secret gh-maintainer-traefik-auth \
  -o go-template='{{range $k, $v := .data}}{{$k}}{{"\n"}}{{end}}'    # must print only: users
kubectl -n ingress logs -l app.kubernetes.io/name=traefik --tail=200 | grep -i gh-maintainer
```

The Traefik label and namespace can differ on your cluster; `kubectl -n ingress get pods` shows the pod names.

**Fix:** recreate the secret with a single key:

```sh
kubectl -n gh-maintainer delete secret gh-maintainer-traefik-auth
kubectl -n gh-maintainer create secret generic gh-maintainer-traefik-auth \
  --from-file=users=deploy/auth.htpasswd
```

### The widget shows 503, or the tray turns grey, during a rollout

**Cause:** the status server uses the `Recreate` strategy, because SQLite on a `ReadWriteOnce` volume must never be opened by two pods. The old pod stops before the new one is ready, so there are a few seconds without a backend.

**Confirm:**

```sh
kubectl -n gh-maintainer rollout status deployment/status-server
kubectl -n gh-maintainer get pods -l app=status-server
```

**Fix:** wait. The widget and the tray reconnect on their own once the new pod is ready. If the pod does not become ready, see the next entry.

### The status server crash-loops or the job fails with "OWNER/owner must be your GitHub user or organization name"

**Cause:** the GitHub owner is still the placeholder `CHANGE_ME` from the base (or another invalid name). This happens when you apply `deploy/overlays/ghcr`, a release manifest or an unedited copy of `deploy/overlays/example`. Both components refuse to start on purpose, so they never act on someone else's account:

- The status server exits at start and goes into `CrashLoopBackOff` with `status-server: OWNER must be your GitHub user or organization name (got "CHANGE_ME")`.
- Every agent job ends with `gh-maintainer: startup failed: ...` and a message that contains `owner must be your GitHub user or organization name`.

**Confirm:**

```sh
kubectl -n gh-maintainer logs deployment/status-server --previous | tail -5
kubectl -n gh-maintainer get configmap gh-maintainer-config -o jsonpath='{.data.config\.yaml}' | grep owner
kubectl -n gh-maintainer get deployment status-server \
  -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="OWNER")].value}'; echo
```

**Fix:** set your GitHub user or organization name in **both** places of your overlay: `owner:` in `config.yaml` and the `OWNER` value in the status-server patch of `kustomization.yaml`. Then apply the overlay:

```sh
kubectl kustomize deploy/overlays/mine | grep -E 'owner:|OWNER' -A1   # no CHANGE_ME left
kubectl apply -k deploy/overlays/mine
```

See [Use your own overlay](/gh-maintainer/guides/installation/#use-your-own-overlay-recommended) and [Set the owner in both places](/gh-maintainer/reference/configuration/#set-the-owner-in-both-places).

### The status server crash-loops

**Cause:** if the log names `OWNER`, see the previous entry. Otherwise, usually the data volume is not writable by uid 10001. Hostpath provisioners ignore `fsGroup`, so the server fails to open `/data/state.db`. A missing `EVENT_TOKEN` or `GITHUB_TOKEN` also stops it at start.

**Confirm:**

```sh
kubectl -n gh-maintainer logs deployment/status-server --previous | tail -20
```

**Fix:** for a permission error, change the owner of the volume directory on the node:

```sh
PV=$(kubectl -n gh-maintainer get pvc status-server-data -o jsonpath='{.spec.volumeName}')
DIR=$(kubectl get pv "$PV" -o jsonpath='{.spec.hostPath.path}')
sudo chown 10001:10001 "$DIR"
kubectl -n gh-maintainer rollout restart deployment/status-server
```

For `EVENT_TOKEN and GITHUB_TOKEN must be set`, check the keys of the Secret `gh-maintainer`, see [Apply the app secret](/gh-maintainer/guides/installation/#apply-the-app-secret).

### The widget answers 502 or 504

**Cause:** the NetworkPolicy `status-server-ingress` only admits traffic from agent pods and from the namespaces `ingress`, `ingress-nginx`, `traefik` and `kube-system` (or the one your overlay sets). If your ingress controller runs in another namespace, its requests are dropped.

**Confirm:**

```sh
kubectl get pods -A | grep -Ei 'traefik|ingress'
kubectl -n gh-maintainer get networkpolicy status-server-ingress -o yaml | grep -A6 namespaceSelector
```

**Fix:** patch the namespace selector in your overlay, see [Adapt to your cluster](/gh-maintainer/guides/installation/#adapt-to-your-cluster).

### The browser warns about the certificate

**Cause:** with the `deploy/components/private-ca` component, the TLS certificate is issued by gh-maintainer's private CA, which your client does not trust yet.

**Fix:** [trust the private CA](/gh-maintainer/guides/installation/#trust-the-private-ca) once per client, or remove the component from your overlay and bring a publicly trusted certificate, see [TLS and the private CA](/gh-maintainer/guides/installation/#tls-and-the-private-ca).

## Agent runs

### The job fails with "startup failed"

**Cause:** a secret file under `/secrets` is missing, empty or unreadable, or the config is invalid (including `owner: CHANGE_ME`, see [the owner entry](#the-status-server-crash-loops-or-the-job-fails-with-ownerowner-must-be-your-github-user-or-organization-name)). The pod exits with code 1.

**Confirm:**

```sh
kubectl -n gh-maintainer logs job/<job-name> -c agent | grep -E 'startup failed|run failed'
```

**Fix:** for a secret, check the three keys of the Secret `gh-maintainer` and that the pod runs as uid 10001 with `fsGroup: 10001`. For a config error, the message names the invalid key; compare it with the [configuration reference](/gh-maintainer/reference/configuration/). A `401` from GitHub also exits 1: check that the token is valid and not expired.

### The widget still shows DRY-RUN

**Cause:** the latest run ran with `dryRun: true`. The base ConfigMap in `deploy/base/configmap.yaml` and the template `deploy/overlays/example` keep `dryRun: true` as the safe default. Applying the base, `deploy/overlays/ghcr` or a release manifest restores it.

**Confirm:**

```sh
kubectl -n gh-maintainer get configmap gh-maintainer-config -o jsonpath='{.data.config\.yaml}' | grep dryRun
curl -s -u <user> https://gh-maintainer.example.com/state | jq .dryRun
```

**Fix:** set `dryRun: false` in your own overlay's ConfigMap patch and apply the overlay, see [Switch from dry run to live](/gh-maintainer/guides/installation/#switch-from-dry-run-to-live). The badge disappears after the next run starts.

### Every repository has a gitleaks `scanner-error` finding

**Cause:** older agent images ran gitleaks with its report on `/dev/stdout`. In the container, stdout is a pipe that gitleaks cannot open, so every gitleaks run failed. Newer images write the report to a temporary file.

**Confirm:** every repository has a `scanner-error` finding with source `gitleaks`:

```sh
curl -s -u <user> https://gh-maintainer.example.com/state \
  | jq '.findings[] | select(.rule=="scanner-error") | {repo, source, title}'
```

**Fix:** upgrade to a current image, see [Upgrade](/gh-maintainer/guides/operations/#upgrade). The `scanner-error` findings resolve after the next successful local scan of each repository (at most once per `security.localScanIntervalHours`).

### A branch deletion fails with "Reference does not exist"

**Cause:** GitHub already deleted the branch, typically because the repository has "Automatically delete head branches" enabled and the PR was just merged. Older agent images reported this as `repo.error`.

**Confirm:** the repository tile is red and the `repo.error` message contains `Reference does not exist`.

**Fix:** upgrade to a current image. Newer images treat an already-deleted branch as done.

### Approvals stay open for PRs that were already merged or closed

**Cause:** someone merged or closed the PR directly on GitHub. The widget only learns about it when the status server checks.

**Confirm:** open the PR link from the approval.

**Fix:** nothing, usually. The status server closes such approvals after every agent run and when it starts. To clear one right away, click **Approve**: the server sees that the PR is merged or closed, answers `pr already merged` or `pr closed`, and closes the approval. Or restart the server:

```sh
kubectl -n gh-maintainer rollout restart deployment/status-server
```

### Approve answers "blocked by branch protection"

**Cause:** GitHub would refuse the merge: a required review is missing, the branch is behind its base, or the PR is a draft. The approval stays open.

**Fix:** give the required review or click **Update branch** on GitHub, wait for CI, then approve again. Note that an "Update branch" merge is a foreign commit, so a Dependabot PR updated that way always needs an approval from then on.

### Runs end with `run.rate_limited`

**Cause:** the token's remaining REST quota (5,000 requests per hour) dropped below 100, or GitHub answered with a rate-limit error. The agent stops starting new repositories, marks the interrupted one `pending` and finishes the run.

**Confirm:**

```sh
curl -s -u <user> https://gh-maintainer.example.com/state \
  | jq '.recentEvents[] | select(.type=="run.rate_limited") | {ts, data}'
```

**Fix:** nothing. The next run continues, and the repository order rotates every run. An occasional rate limit on a first run across many repositories is normal. If it happens on every run, narrow the scope with `repos.include` or `repos.exclude`, or check whether other tools use the same token.

### A Dependabot PR is not merged and nothing fixes it

**Cause:** gh-maintainer only merges green patch and minor bumps, and it has no automatic fixer (earlier versions did; it was removed). Look at the `pr.pending` reason for the PR:

| Reason | Cause | Fix |
|---|---|---|
| `checks` | CI has not finished, or the PR has no CI at all | Wait, or add CI to the repository |
| `checks-failed` | CI failed | Fix it yourself, or wait for Dependabot to update the PR |
| `blocked` | GitHub does not allow the merge (branch protection, required review, draft) | Resolve it on GitHub |
| `conflict state unavailable` | The agent could not reach the status server | See the status server logs |

A PR that is `dirty` or `behind` follows the ladder in [Stuck pull requests](/gh-maintainer/guides/manual/#stuck-pull-requests) and ends as **needs manual fix**.

**Confirm:**

```sh
curl -s -u <user> https://gh-maintainer.example.com/state \
  | jq '.recentEvents[] | select(.type=="pr.pending") | {repo, pr: .data.pr, reason: .data.reason}'
```

### A Dependabot PR stays pending with reason `checks`

**Cause:** the repository has no CI. Without check runs or commit statuses, the checks state stays `pending`, so the PR is never merged or fixed.

**Fix:** merge such PRs by hand, or add a CI workflow.

### Duplicate events in the feed

**Cause:** the agent retries a POST whose response was lost (for example a timeout), and the server has no idempotency key. The same events are stored twice.

**Fix:** none needed; it is cosmetic. Fix-attempt bookkeeping may also count twice, which can only lengthen a cooldown.

### The agent pod is OOMKilled and the run is `aborted`

**Cause:** scanner output is read into memory in full. A very large repository can push the agent container past its 3 Gi memory limit.

**Confirm:**

```sh
kubectl -n gh-maintainer get pods -l app=gh-maintainer-agent
kubectl -n gh-maintainer describe pod <pod-name> | grep -i oomkilled
```

**Fix:** add the repository to `repos.exclude`, or raise the memory limit in your overlay.

## Fix console

### The status server is stuck in `CreateContainerConfigError`

**Cause:** the fix console component reads `TERMINAL_TOKEN` and `GITHUB_APP_ID` from the Secret `gh-maintainer`, and one of the keys is missing. This happens when the manifests are applied before the Secret keys exist.

**Confirm:**

```sh
kubectl -n gh-maintainer describe pod -l app=status-server | grep -A2 -i "couldn't find key"
kubectl -n gh-maintainer get secret gh-maintainer \
  -o go-template='{{range $k, $v := .data}}{{$k}}{{"\n"}}{{end}}'
```

**Fix:** add `TERMINAL_TOKEN`, `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` to the Secret, see [Manual fix console](/gh-maintainer/guides/installation/#manual-fix-console-optional). The pod starts by itself once the keys exist.

### The status server exits with "the fix terminal needs ..."

**Cause:** only some of `TERMINAL_TOKEN`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_FILE` and `FIX_SHELL_IMAGE` are set. The log names the missing ones. Set all four (use the component) or none.

### Fix manually answers "terminal disabled"

**Cause:** the status server runs without the console (503 `terminal disabled`). Enable the `fix-console` component and the Secret keys.

### The session pod does not start (`ImagePullBackOff`)

**Cause:** the image `gh-maintainer-fix-shell` does not exist at the tag in `FIX_SHELL_IMAGE`, or its GHCR package is private. The pods set no `imagePullSecrets`.

**Confirm:**

```sh
kubectl -n gh-maintainer get pods -l app=fix-shell
kubectl -n gh-maintainer describe pod -l app=fix-shell | tail -15
```

**Fix:** pin `FIX_SHELL_IMAGE` to a published release, and make the package public or add `imagePullSecrets` to the `default` ServiceAccount.

### The console shows an error instead of a terminal

| Message or symptom | Cause | Fix |
|---|---|---|
| The token form comes back | Wrong terminal token | Enter the `TERMINAL_TOKEN` of the Secret |
| "branch refs unknown" (409) | The PR reached step 3 before an agent with this version saw it | Wait for the next agent run |
| "github app not installed on this repo" (409) | The App is not installed on that repository | Add the repository to the App's installation |
| "this PR no longer needs a manual fix" | The PR is mergeable again, or was closed | Nothing to do |
| The terminal does not connect (403 `forbidden origin`) | The `Origin` and `Host` headers differ (a proxy that rewrites `Host`) | Make the proxy pass the original `Host` |
| The terminal does not connect behind nginx | A short proxy timeout | Check that the component's `proxy-send-timeout` annotation is applied |
| The pod stays in `Pending` or the clone fails | The NetworkPolicy blocks it, or `github.com:443` is unreachable from the node | Check `kubectl -n gh-maintainer logs <pod>` |

## Desktop app

### The app cannot connect over HTTPS (grey tray icon)

**Cause:** the app uses the system trust store. If your installation uses the private CA and the CA is not installed system-wide, every request fails the TLS check. A wrong URL or wrong credentials also keep the icon grey.

**Confirm:** from the same machine, this must print `401`, not a certificate error:

```sh
curl -s -o /dev/null -w '%{http_code}\n' https://gh-maintainer.example.com/state
```

**Fix:** install the CA system-wide as described in [Trust the private CA](/gh-maintainer/guides/installation/#trust-the-private-ca), then restart the app. If `curl -u <user>` works but the app does not, check the URL with **Change server…** and percent-encode special characters in the password.

### apt prints a notice about `_apt` and permissions

**Cause:** `apt` downloads local packages as the unprivileged `_apt` user, which cannot read your home directory. The notice is harmless; the package still installs.

**Fix:** copy the `.deb` to `/tmp` first:

```sh
cp gh-maintainer_<version>_amd64.deb /tmp/
sudo apt install /tmp/gh-maintainer_<version>_amd64.deb
```

### macOS says "gh-maintainer is damaged and can't be opened"

**Cause:** the app is not code-signed, so Gatekeeper blocks it.

**Fix:**

```sh
xattr -dr com.apple.quarantine /Applications/gh-maintainer.app
```

### Windows SmartScreen blocks the installer

**Cause:** the installer is not code-signed.

**Fix:** choose **More info**, then **Run anyway**.

### Clicking the tray icon on Linux does not open the window

**Cause:** with AppIndicator, a click only opens the menu.

**Fix:** choose **Show** in the tray menu.

## Still stuck?

Collect the agent log of the failing job, the status-server log and the output of `/state`, remove any tokens, and open an issue on [GitHub](https://github.com/pierrejochem/gh-maintainer/issues).
