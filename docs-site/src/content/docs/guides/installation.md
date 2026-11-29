---
title: Installation
description: "Install gh-maintainer on Kubernetes step by step: GitHub token permissions, secrets, Traefik or nginx basic auth, TLS, GHCR images, overlays and live mode."
---

This guide covers a complete installation of gh-maintainer on Kubernetes: prerequisites, the three secrets, basic auth for Traefik and ingress-nginx, TLS with a private CA, deployment from GitHub Container Registry with your own kustomize overlay, the switch from dry run to live, and the checks to run after the first job.

If you want the shortest path, start with the [quick start](/gh-maintainer/quick-start/) and come back here for details.

## Prerequisites

### Cluster

The manifests in `deploy/base` are written for [microk8s](https://microk8s.io/) and expect:

| Requirement | What the base uses |
|---|---|
| Ingress controller | IngressClass `public`, controller pods in the namespace `ingress` (Traefik on current microk8s, ingress-nginx on older releases) |
| cert-manager | Issues the private CA and the TLS certificate |
| Storage | StorageClass `microk8s-hostpath`, 1 Gi `ReadWriteOnce` for the status server's SQLite database |
| NetworkPolicy enforcement | A CNI that enforces NetworkPolicy, such as Calico (the microk8s default) |
| Architecture | linux/amd64 nodes (the scanner binaries are amd64 only) |

On microk8s, enable the addons:

```sh
microk8s enable dns ingress cert-manager hostpath-storage
microk8s status --wait-ready
kubectl get ingressclass public
kubectl get storageclass microk8s-hostpath
kubectl -n cert-manager get pods
```

Check that NetworkPolicy is enforced. With Calico, this lists running pods:

```sh
kubectl -n kube-system get pods -l k8s-app=calico-node
```

:::caution
Flannel silently ignores NetworkPolicy. Without enforcement, any pod in the cluster can reach the status server and POST `/events` if it has a stolen event token.
:::

On another distribution, keep the base and patch the differences in your overlay, see [Adapt to your cluster](#adapt-to-your-cluster).

### Workstation tools

- `kubectl` (with built-in kustomize)
- `htpasswd` (Debian/Ubuntu: `apache2-utils`) for the basic-auth file
- `openssl` for the event token
- the `claude` CLI, for `claude setup-token`
- `docker`, only if you build the images yourself

## Create the secrets

gh-maintainer needs three tokens in the Secret `gh-maintainer`, plus a basic-auth secret for the ingress.

:::danger
Never commit real values. The repository's `.gitignore` covers `deploy/secret.yaml` and `deploy/auth.htpasswd`. Don't paste tokens into the widget, issues or logs.
:::

### GitHub fine-grained token (`GITHUB_TOKEN`)

Create the token at GitHub → Settings → Developer settings → Fine-grained tokens:

- **Resource owner:** the user or organization gh-maintainer maintains (the `owner` in the [configuration](/gh-maintainer/reference/configuration/)).
- **Repository access:** All repositories.
- **Repository permissions:**

| Permission | Access | Used for |
|---|---|---|
| Contents | Read and write | Cloning, pushing fixes to Dependabot branches, deleting branches |
| Pull requests | Read and write | Listing, merging and commenting on pull requests |
| Administration | Read-only | Reading branch protection for the hygiene check |
| Actions | Read-only | Reading failed CI job logs for the fixer |
| Dependabot alerts | Read-only | Security findings |
| Code scanning alerts | Read-only | Security findings |
| Secret scanning alerts | Read-only | Security findings |
| Metadata | Read-only | Mandatory for every fine-grained token |

**Do not grant Workflows.** The fixer refuses to push any change under `.github/`, because a push from the bot token could add or modify a workflow that then runs with the repository's secrets before a human approves it. Without the Workflows permission, GitHub also rejects such a push server-side.

The status server uses the same token for **Approve** (merge) and **Reject** (comment).

### Claude OAuth token (`CLAUDE_CODE_OAUTH_TOKEN`)

The fixer runs Claude Code with your Claude subscription:

```sh
claude setup-token        # prints a long-lived OAuth token for your subscription
```

### Event token (`EVENT_TOKEN`)

The agent uses this bearer token to POST events to the status server:

```sh
openssl rand -hex 32
```

### Apply the app secret

The namespace must exist first:

```sh
kubectl apply -f deploy/base/namespace.yaml

cp deploy/secret.example.yaml deploy/secret.yaml
chmod 600 deploy/secret.yaml         # before any real value goes in
$EDITOR deploy/secret.yaml           # replace the three REPLACE_ME_* values
kubectl apply -f deploy/secret.yaml
shred -u deploy/secret.yaml 2>/dev/null || rm -f deploy/secret.yaml
```

Check the keys without printing the values:

```sh
kubectl -n gh-maintainer get secret gh-maintainer \
  -o go-template='{{range $k, $v := .data}}{{$k}}{{"\n"}}{{end}}'
# expected: CLAUDE_CODE_OAUTH_TOKEN, EVENT_TOKEN, GITHUB_TOKEN
```

The agent reads the tokens as files under `/secrets` (a secret volume with mode 0400), never from environment variables. The status server receives `EVENT_TOKEN` and `GITHUB_TOKEN` as environment variables.

## Protect the widget with basic auth

The widget and the approve/reject routes sit behind HTTP basic auth at the ingress. Create an htpasswd file with bcrypt hashes:

```sh
htpasswd -cB deploy/auth.htpasswd <user>
```

The Ingress carries annotations for both controllers. Create the secret for the one you run, or both.

### ingress-nginx

ingress-nginx reads the `nginx.ingress.kubernetes.io/auth-*` annotations and the Secret `gh-maintainer-auth` with the key `auth`:

```sh
kubectl -n gh-maintainer create secret generic gh-maintainer-auth \
  --from-file=auth=deploy/auth.htpasswd
```

### Traefik

Traefik ignores the nginx annotations. It uses the `basic-auth` Middleware from `deploy/base/middleware.yaml`, which the Ingress references with `traefik.ingress.kubernetes.io/router.middlewares: gh-maintainer-basic-auth@kubernetescrd`. The Middleware reads the Secret `gh-maintainer-traefik-auth`, which must contain **exactly one key, `users`**:

```sh
kubectl -n gh-maintainer create secret generic gh-maintainer-traefik-auth \
  --from-file=users=deploy/auth.htpasswd
```

:::caution
Traefik rejects a secret with more than one key. Don't reuse `gh-maintainer-auth` for Traefik.
:::

After deploying, check that auth is enforced. Without credentials you must get `401`:

```sh
curl -sk -o /dev/null -w '%{http_code}\n' https://gh-maintainer.example.com/state
```

Use a dedicated htpasswd user for the [desktop app](/gh-maintainer/guides/desktop-app/), because the app stores its password in plain text.

## Deploy from GHCR

The [Release workflow](https://github.com/pierrejochem/gh-maintainer/actions/workflows/release.yml) pushes two linux/amd64 images:

- `ghcr.io/pierrejochem/gh-maintainer-agent`
- `ghcr.io/pierrejochem/gh-maintainer-status-server`

| Tag | Points to |
|---|---|
| `main` | The latest build of the main branch |
| `sha-<short>` | One specific commit, such as `sha-0893c6b` |
| `<version>`, `<major>.<minor>` | A tagged release, such as `1.2.3` and `1.2` |

The overlay `deploy/overlays/ghcr` reuses `deploy/base` with these images and `imagePullPolicy: IfNotPresent`. You have three ways to deploy.

### Follow main

```sh
kubectl apply -k deploy/overlays/ghcr
```

With the tag `main` and `IfNotPresent`, a node keeps the image it already has. Pin a version or `sha-<short>` tag to roll forward reliably.

### Use a release manifest

Every `vX.Y.Z` GitHub release carries the rendered manifests for that version:

```sh
gh release download v1.2.3 -R pierrejochem/gh-maintainer -p 'gh-maintainer-1.2.3.yaml'
kubectl apply -f gh-maintainer-1.2.3.yaml
```

A release manifest contains the base unchanged, so it still has the base owner, hostname and `dryRun: true`. For your own installation, use an overlay.

### Use your own overlay (recommended)

An overlay keeps your settings out of the shared base, pins the image tag and patches the config. The repository ships `deploy/overlays/pjo-vpn` as an example: it builds on `../ghcr`, pins both images to a `sha-<short>` tag and replaces the ConfigMap with a live config.

Create `deploy/overlays/my-cluster/kustomization.yaml`:

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ../ghcr
images:
  - name: ghcr.io/pierrejochem/gh-maintainer-agent
    newTag: sha-0893c6b          # pin a tag the Release workflow pushed
  - name: ghcr.io/pierrejochem/gh-maintainer-status-server
    newTag: sha-0893c6b
patches:
  # Agent config: owner, dry run and everything else.
  - path: config.yaml
  # The status server merges and comments for the same owner.
  - target: { group: apps, version: v1, kind: Deployment, name: status-server }
    patch: |-
      - op: replace
        path: /spec/template/spec/containers/0/env/1
        value: { name: OWNER, value: acme }
  # Your hostname on the Ingress and the TLS certificate.
  - target: { group: networking.k8s.io, version: v1, kind: Ingress, name: status-server }
    patch: |-
      - op: replace
        path: /spec/rules/0/host
        value: gh-maintainer.example.com
      - op: replace
        path: /spec/tls/0/hosts/0
        value: gh-maintainer.example.com
  - target: { group: cert-manager.io, version: v1, kind: Certificate, name: gh-maintainer-tls }
    patch: |-
      - op: replace
        path: /spec/commonName
        value: gh-maintainer.example.com
      - op: replace
        path: /spec/dnsNames/0
        value: gh-maintainer.example.com
```

Create `deploy/overlays/my-cluster/config.yaml`. It replaces the whole `config.yaml` value, so it must contain every setting you want, not only the changed ones:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: gh-maintainer-config
  namespace: gh-maintainer
data:
  config.yaml: |
    owner: acme
    dryRun: true
    repos: { include: [], exclude: [] }
    dependabot: { autoMergeTypes: [patch, minor], mergeMethod: squash }
    branches: { staleDays: 90, keep: [main, master, develop, "release/*"] }
    # A fixer push runs the PR's CI with your Actions secrets.
    # Prefer an allow-list of repos without Actions secrets: add `repos: [name, ...]`.
    fixer: { timeoutMinutes: 15, maxTurns: 40, cooldownHours: 24, enabled: true }
    security: { localScanIntervalHours: 24 }
```

The `OWNER` patch replaces the second environment variable of the status-server container (index 1 in `deploy/base/status-server.yaml`). Render and check before applying:

```sh
kubectl kustomize deploy/overlays/my-cluster | grep -E 'image:|host:|OWNER' -A1
kubectl apply -k deploy/overlays/my-cluster
```

All configuration keys are described in the [configuration reference](/gh-maintainer/reference/configuration/).

### Adapt to your cluster

If your cluster is not microk8s, add patches for the parts that differ. Append them to the `patches:` list of your overlay:

```yaml
  # Your IngressClass
  - target: { group: networking.k8s.io, version: v1, kind: Ingress, name: status-server }
    patch: |-
      - op: replace
        path: /spec/ingressClassName
        value: nginx
  # Your StorageClass
  - target: { version: v1, kind: PersistentVolumeClaim, name: status-server-data }
    patch: |-
      - op: replace
        path: /spec/storageClassName
        value: standard
  # The namespace your ingress controller runs in
  - target: { group: networking.k8s.io, version: v1, kind: NetworkPolicy, name: status-server-ingress }
    patch: |-
      - op: replace
        path: /spec/ingress/0/from/0/namespaceSelector/matchLabels
        value: { kubernetes.io/metadata.name: ingress-nginx }
```

The NetworkPolicy patch matters: the status server only accepts traffic from the ingress controller's namespace and from agent pods. If the label does not match, the widget gets 502 or 504 errors.

### Registry access

GHCR packages can be private. The kubelet pulls anonymously, so if a pull fails with an authorization error, give the cluster a pull secret. Create a classic personal access token with only `read:packages`, then:

```sh
read -rs GHCR_PAT    # paste the token; it stays out of shell history
kubectl -n gh-maintainer create secret docker-registry ghcr-pull \
  --docker-server=ghcr.io --docker-username=<your-github-user> --docker-password="$GHCR_PAT"
unset GHCR_PAT
# Both workloads run as the namespace's default ServiceAccount:
kubectl -n gh-maintainer patch serviceaccount default \
  -p '{"imagePullSecrets":[{"name":"ghcr-pull"}]}'
```

### Build the images yourself

To build locally instead, run `scripts/build-images.sh --import` from a clean, committed tree. It builds both images with docker, tags them with the git short SHA, rewrites `newTag:` in `deploy/kustomization.yaml` and imports the images into microk8s containerd. Then deploy the local root with `kubectl apply -k deploy` (it uses `imagePullPolicy: Never`).

## TLS and the private CA

`deploy/base/certificate.yaml` sets up a small private CA with cert-manager, so clients trust the CA once and keep trusting renewed certificates:

1. ClusterIssuer `gh-maintainer-selfsigned` bootstraps the CA.
2. Certificate `gh-maintainer-ca` (namespace `cert-manager`, valid 10 years) is the CA.
3. ClusterIssuer `gh-maintainer-ca` signs with it.
4. Certificate `gh-maintainer-tls` is the leaf for the Ingress. cert-manager renews it automatically.

Check both certificates:

```sh
kubectl -n cert-manager get certificate gh-maintainer-ca     # READY=True
kubectl -n gh-maintainer get certificate gh-maintainer-tls   # READY=True
```

If you have a public certificate issuer, you can patch the Certificate's `issuerRef` in your overlay instead and skip the CA trust step.

### Trust the private CA

Install the CA once on every client: browsers, `curl` and the desktop app. On Debian/Ubuntu:

```sh
kubectl -n cert-manager get secret gh-maintainer-ca -o jsonpath='{.data.ca\.crt}' \
  | base64 -d > /tmp/gh-maintainer-ca.crt
openssl x509 -in /tmp/gh-maintainer-ca.crt -noout -subject -enddate   # CN = gh-maintainer CA
sudo cp /tmp/gh-maintainer-ca.crt /usr/local/share/ca-certificates/gh-maintainer-ca.crt
sudo update-ca-certificates
curl -s -o /dev/null -w '%{http_code}\n' https://gh-maintainer.example.com/state   # 401, not a TLS error
rm /tmp/gh-maintainer-ca.crt
```

Browsers that keep their own store need an extra step:

- **Firefox:** Settings → Privacy & Security → Certificates → View Certificates → Authorities → Import, and tick "Trust this CA to identify websites". Or set `security.enterprise_roots.enabled`.
- **Chrome/Chromium on Linux:** `certutil -d sql:$HOME/.pki/nssdb -A -t "C,," -n gh-maintainer-ca -i <file>`.

To remove the CA later, delete the file and run `sudo update-ca-certificates --fresh`.

## Switch from dry run to live

The base ConfigMap ships with `dryRun: true`, and stays that way: it is the safe default for every new installation. Run in dry run for about a week and review the feed every day (see [Dry-run mode](/gh-maintainer/guides/manual/#dry-run-mode)).

To go live, set `dryRun: false` in **your overlay's** `config.yaml` and apply:

```sh
$EDITOR deploy/overlays/my-cluster/config.yaml     # dryRun: true -> dryRun: false
kubectl apply -k deploy/overlays/my-cluster
kubectl -n gh-maintainer get configmap gh-maintainer-config \
  -o jsonpath='{.data.config\.yaml}' | grep dryRun
```

The next job reads the new config; no restart is needed. **From then on the agent really merges pull requests, pushes fixes to Dependabot branches, posts comments and deletes branches.** To go back, set `dryRun: true` and apply again.

:::note
Editing `deploy/base/configmap.yaml` also works, but the next update of the base resets it. An overlay patch survives upgrades.
:::

## First-run checks

Trigger a run and follow it:

```sh
kubectl -n gh-maintainer get pods,svc,ingress,pvc,certificate,cronjob
kubectl -n gh-maintainer rollout status deployment/status-server
kubectl -n gh-maintainer create job --from=cronjob/gh-maintainer-agent e2e-1
kubectl -n gh-maintainer logs -f job/e2e-1 -c agent
```

A healthy job ends with `gh-maintainer: run <runId> finished {...}` and the status `Completed`. Then check:

1. **The agent can read its secrets.** A missing, empty or unreadable secret file, or a `401` from GitHub, ends the job with `startup failed` or `run failed` and exit code 1:

   ```sh
   kubectl -n gh-maintainer logs job/e2e-1 -c agent | grep -E 'startup failed|run failed' || echo "no startup errors"
   ```

2. **The data volume is writable by uid 10001.** Hostpath provisioners ignore `fsGroup`. If `/data` is not writable, the status server crash-loops on opening `/data/state.db`:

   ```sh
   kubectl -n gh-maintainer exec deploy/status-server -- \
     node -e "require('fs').accessSync('/data', require('fs').constants.W_OK); console.log('writable')"
   # If not writable, fix the ownership on the node:
   PV=$(kubectl -n gh-maintainer get pvc status-server-data -o jsonpath='{.spec.volumeName}')
   DIR=$(kubectl get pv "$PV" -o jsonpath='{.spec.hostPath.path}')
   sudo chown 10001:10001 "$DIR"
   kubectl -n gh-maintainer rollout restart deployment/status-server
   ```

3. **The NetworkPolicy matches your ingress namespace,** and other pods cannot reach the server:

   ```sh
   kubectl get ns ingress --show-labels     # must include kubernetes.io/metadata.name=ingress
   kubectl -n gh-maintainer run np-test --rm -it --restart=Never --image=busybox:1.36 -- \
     wget -qO- -T 3 http://status-server:8080/healthz     # expect a timeout
   ```

4. **The widget connects.** The page loads, shows the last run, and the feed updates while a job runs:

   ```sh
   curl -sk -u <user> https://gh-maintainer.example.com/state | head -c 300; echo
   curl -sk -o /dev/null -w '%{http_code}\n' https://gh-maintainer.example.com/state   # 401 without auth
   ```

Delete manual jobs when you are done: `kubectl -n gh-maintainer delete job e2e-1`. Each manual job needs a new name.

Only these paths are routed by the Ingress: `/`, `/state`, `/stream`, `/approve/*`, `/reject/*` and `/assets/*`. Agent routes such as `/events` and `/healthz` are not reachable from outside.

## Next steps

- [Desktop app](/gh-maintainer/guides/desktop-app/): the tray app for Linux, macOS and Windows.
- [Operations](/gh-maintainer/guides/operations/): upgrades, backups, token rotation and pausing.
- [Troubleshooting](/gh-maintainer/guides/troubleshooting/): common problems and fixes.
