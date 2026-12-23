---
title: Installation
description: "Install gh-maintainer on Kubernetes step by step: GitHub token permissions, secrets, the example overlay, Traefik or nginx auth, TLS, GHCR images and live mode."
---

This guide covers a complete installation of gh-maintainer on Kubernetes: prerequisites, the secrets, basic auth for Traefik and ingress-nginx, TLS with a private CA, deployment from GitHub Container Registry with your own copy of the example kustomize overlay, the switch from dry run to live, and the checks to run after the first job.

If you want the shortest path, start with the [quick start](/gh-maintainer/quick-start/) and come back here for details.

## Prerequisites

### Cluster

The manifests in `deploy/base` are install-neutral. They work on any conformant cluster and expect:

| Requirement | What the base uses |
|---|---|
| Ingress controller | The cluster's default IngressClass, or set one in your overlay. Traefik and ingress-nginx are supported. The NetworkPolicy admits controllers in the namespaces `ingress`, `ingress-nginx`, `traefik` and `kube-system`. |
| Storage | The cluster's default StorageClass, or set one in your overlay. 1 Gi `ReadWriteOnce` for the status server's SQLite database. |
| cert-manager | Optional. Only the [private CA component](#tls-and-the-private-ca) needs it. |
| NetworkPolicy enforcement | A CNI that enforces NetworkPolicy, such as Calico (the microk8s default) |
| Architecture | linux/amd64 nodes (the scanner binaries are amd64 only) |

Check which classes your cluster marks as default:

```sh
kubectl get ingressclass   # look for ingressclass.kubernetes.io/is-default-class
kubectl get storageclass   # look for "(default)"
```

As an example, on [microk8s](https://microk8s.io/) enable the addons. microk8s names the IngressClass `public` and the StorageClass `microk8s-hostpath`; if `kubectl get` doesn't show them as default, set them in your overlay:

```sh
microk8s enable dns ingress cert-manager hostpath-storage
microk8s status --wait-ready
kubectl get ingressclass,storageclass
kubectl -n cert-manager get pods
```

Check that NetworkPolicy is enforced. With Calico, this lists running pods:

```sh
kubectl -n kube-system get pods -l k8s-app=calico-node
```

:::caution
Flannel silently ignores NetworkPolicy. Without enforcement, any pod in the cluster can reach the status server and POST `/events` if it has a stolen event token.
:::

You set the install-specific values (your GitHub owner, host, and optionally classes, TLS and Traefik auth) in your own overlay, see [Use your own overlay](#use-your-own-overlay-recommended) and [Adapt to your cluster](#adapt-to-your-cluster).

### Workstation tools

- `kubectl` (with built-in kustomize)
- `htpasswd` (Debian/Ubuntu: `apache2-utils`) for the basic-auth file
- `openssl` for the event token
- `jq`, only for the optional [fix console](#manual-fix-console-optional) secret commands
- `docker`, only if you build the images yourself

## Create the secrets

gh-maintainer needs two tokens in the Secret `gh-maintainer`, plus a basic-auth secret for the ingress.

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
| Contents | Read and write | Reading branches and deleting stale ones |
| Pull requests | Read and write | Listing, merging and commenting on pull requests |
| Administration | Read-only | Reading branch protection for the hygiene check and the Housekeeping protection audit |
| Actions | Read-only | Reading old workflow runs (Housekeeping) |
| Issues | Read-only | Reading stale issues (Housekeeping) |
| Dependabot alerts | Read-only | Security findings |
| Code scanning alerts | Read-only | Security findings |
| Secret scanning alerts | Read-only | Security findings |
| Metadata | Read-only | Mandatory for every fine-grained token |

The Actions and Issues permissions are new with the Housekeeping page. If you installed an earlier version, add both to your existing token. Without them the matching Housekeeping sections show "not available" instead of data. Housekeeping only reads: it never deletes runs or closes anything.

**Do not grant Workflows.** The agent never pushes code, and without the Workflows permission GitHub would reject a push that changes `.github/workflows` anyway.

The status server uses the same token for **Approve** (merge) and **Reject** (comment).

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
$EDITOR deploy/secret.yaml           # replace the two REPLACE_ME_* values
kubectl apply -f deploy/secret.yaml
shred -u deploy/secret.yaml 2>/dev/null || rm -f deploy/secret.yaml
```

Check the keys without printing the values:

```sh
kubectl -n gh-maintainer get secret gh-maintainer \
  -o go-template='{{range $k, $v := .data}}{{$k}}{{"\n"}}{{end}}'
# expected: EVENT_TOKEN, GITHUB_TOKEN
```

The agent reads the tokens as files under `/secrets` (a secret volume with mode 0400), never from environment variables. The status server receives `EVENT_TOKEN` and `GITHUB_TOKEN` as environment variables.

## Protect the widget with basic auth

The widget and the approve/reject routes sit behind HTTP basic auth at the ingress. Create an htpasswd file with bcrypt hashes:

```sh
htpasswd -cB deploy/auth.htpasswd <user>
```

The base Ingress carries the ingress-nginx annotations. Traefik needs the `deploy/components/traefik` component in your overlay. Create the secret for the controller you run.

### ingress-nginx

ingress-nginx reads the `nginx.ingress.kubernetes.io/auth-*` annotations in the base and the Secret `gh-maintainer-auth` with the key `auth`. Remove the Traefik component from your overlay.

```sh
kubectl -n gh-maintainer create secret generic gh-maintainer-auth \
  --from-file=auth=deploy/auth.htpasswd
```

### Traefik

Traefik (for example k3s, or the `ingress` addon on current microk8s) ignores the nginx annotations. Keep the component `deploy/components/traefik` in your overlay. It adds the `basic-auth` Middleware and patches the Ingress with these annotations:

- `traefik.ingress.kubernetes.io/router.middlewares: gh-maintainer-basic-auth@kubernetescrd`
- `traefik.ingress.kubernetes.io/router.entrypoints: websecure`
- `traefik.ingress.kubernetes.io/router.tls: "true"`

The Middleware reads the Secret `gh-maintainer-traefik-auth`, which must contain **exactly one key, `users`**:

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
| `<version>`, `<major>.<minor>` | A tagged release, such as `1.6.0` and `1.6`. Recommended for production. |

The overlay `deploy/overlays/ghcr` reuses `deploy/base` with these images and `imagePullPolicy: IfNotPresent`. Like the base, it contains placeholders (`owner: CHANGE_ME`, `OWNER=CHANGE_ME`, host `gh-maintainer.example.com`), so don't apply it directly. Build your own overlay on top of it.

:::caution
Until you set your GitHub owner, the installation fails fast on purpose: the agent's config validation rejects `owner: CHANGE_ME`, and the status server exits at start with `status-server: OWNER must be your GitHub user or organization name (got "CHANGE_ME")`. An unedited copy never acts on someone else's account.
:::

### Use your own overlay (recommended)

An overlay keeps your settings out of the shared base, pins the image tag and patches the config. The repository ships a template in `deploy/overlays/example`. Copy it, replace the placeholders, review the render and apply:

```sh
cp -r deploy/overlays/example deploy/overlays/mine
$EDITOR deploy/overlays/mine/kustomization.yaml deploy/overlays/mine/config.yaml
kubectl kustomize deploy/overlays/mine | grep -E 'image:|host:|owner:|OWNER' -A1   # review
kubectl apply -k deploy/overlays/mine
```

Create the [secrets](#create-the-secrets) before the first apply.

#### Placeholders to replace

| Where | Placeholder | Set it to |
|---|---|---|
| `config.yaml` | `owner: CHANGE_ME` | Your GitHub user or organization name. See [`owner`](/gh-maintainer/reference/configuration/#top-level). |
| `kustomization.yaml`, status-server patch | `value: CHANGE_ME` | The **same** name. The status server uses it to merge and comment on approvals. |
| `kustomization.yaml`, Ingress patch | `gh-maintainer.example.com` (twice) | Your hostname. DNS must point at the ingress controller. |
| `kustomization.yaml`, Certificate patch | `gh-maintainer.example.com` (twice) | The same hostname. Delete this patch if you remove the private CA component. |
| `kustomization.yaml`, `images:` | `newTag: "1.6.0"` | The release you want (see [releases](https://github.com/pierrejochem/gh-maintainer/releases)), or a build tag such as `sha-0893c6b`. Avoid `main` in production: with `IfNotPresent`, a node keeps the image it already has. |

`config.yaml` replaces the whole `config.yaml` value of the base ConfigMap, so it must contain every setting you want, not only the changed ones. It starts with `dryRun: true`. All configuration keys are described in the [configuration reference](/gh-maintainer/reference/configuration/).

The status-server patch starts with a JSON patch `test` operation:

```yaml
- op: test
  path: /spec/template/spec/containers/0/env/1/name
  value: OWNER
- op: replace
  path: /spec/template/spec/containers/0/env/1/value
  value: CHANGE_ME          # your GitHub user or organization
```

The `test` makes the render fail if a future base moves `OWNER` away from the second environment variable, instead of silently overwriting another variable.

#### Components: keep or remove

The template enables two optional [kustomize components](https://kubectl.docs.kubernetes.io/guides/config_management/components/) from `deploy/components`. Delete the line of each one you don't need under `components:`:

| Component | Keep it when | Remove it when |
|---|---|---|
| `../../components/traefik` | Your ingress controller is Traefik (k3s, the microk8s `ingress` addon). It adds the basic-auth Middleware and the Traefik router annotations, see [Traefik](#traefik). | You run ingress-nginx. The base already carries the nginx auth annotations. |
| `../../components/private-ca` | You want cert-manager to issue the TLS certificate from a small private CA, see [TLS and the private CA](#tls-and-the-private-ca). | You bring your own certificate in the Secret `gh-maintainer-tls`, or use your own issuer or ACME. Also delete the Certificate patch. |

For a real-world example, see `deploy/overlays/pjo-vpn`, the maintainer's own overlay for a microk8s cluster with Traefik and the private CA. Don't copy it as a template: it contains that installation's owner, host and classes.

### Adapt to your cluster

The template contains commented patches for the parts that differ between clusters. Uncomment the ones you need:

- **IngressClass:** if your cluster has no default IngressClass, add `/spec/ingressClassName` in the Ingress patch, such as `traefik`, `nginx` or `public` on microk8s.
- **StorageClass:** if your cluster has no default StorageClass, add `/spec/storageClassName` to the `status-server-data` PersistentVolumeClaim, such as `local-path` or `microk8s-hostpath`.
- **NetworkPolicy:** the base admits the ingress namespaces `ingress`, `ingress-nginx`, `traefik` and `kube-system`. To allow only your controller's namespace, replace the `namespaceSelector` of `status-server-ingress`.

```yaml
  - target: { group: networking.k8s.io, version: v1, kind: NetworkPolicy, name: status-server-ingress }
    patch: |-
      - op: replace
        path: /spec/ingress/0/from/0/namespaceSelector
        value:
          matchLabels:
            kubernetes.io/metadata.name: ingress-nginx
```

The NetworkPolicy matters: the status server only accepts traffic from the ingress controller's namespace and from agent pods. If your controller runs in another namespace, the widget gets 502 or 504 errors until you patch it.

### Use a release manifest

Every `vX.Y.Z` GitHub release carries the rendered manifests for that version, built from `deploy/overlays/ghcr`:

```sh
gh release download v1.6.0 -R pierrejochem/gh-maintainer -p 'gh-maintainer-1.6.0.yaml'
```

The release manifest contains the same placeholders as the base: `CHANGE_ME` for the owner (twice), `gh-maintainer.example.com` for the host, `dryRun: true`, and neither the Traefik nor the private CA component. Edit those values in the file before `kubectl apply -f gh-maintainer-1.6.0.yaml`, or, better, use an overlay and pin `newTag: 1.2.3`.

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

To build locally instead, run `scripts/build-images.sh --import` from a clean, committed tree. It builds both images with docker, tags them with the git short SHA, rewrites `newTag:` in `deploy/kustomization.yaml` and imports the images into microk8s containerd. Then deploy the local root with `kubectl apply -k deploy` (it uses `imagePullPolicy: Never`). The local root is meant for development: it has the same `CHANGE_ME` and `gh-maintainer.example.com` placeholders as the base and no components, so the status server won't start until the owner is set. For a real installation, use the GHCR images through [your own overlay](#use-your-own-overlay-recommended).

## TLS and the private CA

The component `deploy/components/private-ca` sets up a small private CA with cert-manager, so clients trust the CA once and keep trusting renewed certificates. It needs cert-manager in the cluster. The example overlay enables it and patches the Certificate's `commonName` and `dnsNames` to your host:

1. ClusterIssuer `gh-maintainer-selfsigned` bootstraps the CA.
2. Certificate `gh-maintainer-ca` (namespace `cert-manager`, valid 10 years) is the CA.
3. ClusterIssuer `gh-maintainer-ca` signs with it.
4. Certificate `gh-maintainer-tls` is the leaf for the Ingress. cert-manager renews it automatically.

Check both certificates:

```sh
kubectl -n cert-manager get certificate gh-maintainer-ca     # READY=True
kubectl -n gh-maintainer get certificate gh-maintainer-tls   # READY=True
```

Without the component, the Ingress still expects its certificate in the Secret `gh-maintainer-tls`. Remove `../../components/private-ca` and the Certificate patch from your overlay, then create that Secret yourself (`kubectl -n gh-maintainer create secret tls gh-maintainer-tls --cert=... --key=...`) or let your own issuer or ACME fill it. With a publicly trusted certificate you skip the CA trust step.

Overlays that use this component must not set a top-level `namespace:`: the CA Certificate lives in the namespace `cert-manager`.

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

## Manual fix console (optional)

The console lets you resolve a stuck Dependabot PR in a terminal in the browser (see [Fix manually](/gh-maintainer/guides/manual/#fix-manually)). It is off by default and **needs extra setup**. It is remote code execution in your cluster namespace behind two secrets; read the [security model](/gh-maintainer/reference/security-model/#the-fix-console) first.

### 1. Create a GitHub App

At GitHub → Settings → Developer settings → GitHub Apps → New GitHub App:

- **Repository permissions:** Contents **Read and write**, Metadata **Read-only**. Nothing else; in particular no Workflows.
- **Webhook:** off. No user authorization or callback URL is needed.
- **Where can this app be installed:** only on your account.

Then install the App on the owner's repositories (all of them, or the ones you want to fix from the console), generate a private key (a `.pem` download) and note the App ID. The status server mints a token from it for one repository per session.

### 2. Add the keys to the Secret first

Add three keys to the existing Secret `gh-maintainer` in the namespace `gh-maintainer` (see the commented lines in `deploy/secret.example.yaml`):

| Key | Value |
|---|---|
| `TERMINAL_TOKEN` | A bearer token for the terminal API: `openssl rand -hex 32` |
| `GITHUB_APP_ID` | The App ID |
| `GITHUB_APP_PRIVATE_KEY` | The PEM of the private key |

Do not re-apply a file that holds only the new keys: `kubectl apply` would drop `GITHUB_TOKEN` and `EVENT_TOKEN`. Patch the Secret instead, with values read from shell variables so they stay out of the history and the screen:

```sh
TERMINAL_TOKEN=$(openssl rand -hex 32)               # never printed
read -r GITHUB_APP_ID                                # the App ID is not secret
kubectl -n gh-maintainer patch secret gh-maintainer --type merge \
  -p "$(jq -n --arg t "$TERMINAL_TOKEN" --arg i "$GITHUB_APP_ID" '{stringData:{TERMINAL_TOKEN:$t,GITHUB_APP_ID:$i}}')"
# the multi-line PEM, from the downloaded key file:
kubectl -n gh-maintainer patch secret gh-maintainer --type merge \
  -p "$(jq -n --rawfile k ./app-private-key.pem '{stringData:{GITHUB_APP_PRIVATE_KEY:$k}}')"
unset TERMINAL_TOKEN GITHUB_APP_ID
shred -u ./app-private-key.pem        # the cluster has it now; keep a copy in your password manager
```

The values appear briefly in the `kubectl` and `jq` process arguments, which local users can see with `ps`, so run this on a workstation you trust.

Keep the `TERMINAL_TOKEN` value somewhere safe: you enter it in the widget the first time.

**Do this before you apply the manifests.** The status server reads `TERMINAL_TOKEN` and `GITHUB_APP_ID` through required `secretKeyRef`s, so while the keys are missing the pod stays in `CreateContainerConfigError`.

### 3. Enable the component in your overlay

Add the component to your overlay's `kustomization.yaml` and pin the session image to the release you run (an env value is not rewritten by `images:`):

```yaml
components:
  - ../../components/fix-console
patches:
  - target: { group: apps, version: v1, kind: Deployment, name: status-server }
    patch: |-
      apiVersion: apps/v1
      kind: Deployment
      metadata: { name: status-server }
      spec:
        template:
          spec:
            containers:
              - name: status-server
                env:
                  - name: FIX_SHELL_IMAGE
                    value: ghcr.io/pierrejochem/gh-maintainer-fix-shell:<release>
```

Keep this patch after any JSON patch that addresses the env by index (such as the `OWNER` patch in the example overlay), and bump the tag together with the other two image tags on every release. The component adds:

- a ServiceAccount, Role and RoleBinding that let the status server create, list and delete pods and their Secrets, and exec into pods, in its own namespace;
- the env vars `POD_NAMESPACE`, `FIX_SHELL_IMAGE`, `GITHUB_APP_PRIVATE_KEY_FILE` (`/secrets/app.pem`, mounted from the Secret), `TERMINAL_TOKEN` and `GITHUB_APP_ID`;
- the `/fix-sessions` path on the Ingress, and for ingress-nginx a one-hour proxy send timeout (Traefik needs nothing extra);
- the NetworkPolicy `fix-shell-egress` for the session pods.

The status server reads these variables. With **none** of `TERMINAL_TOKEN`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_FILE` and `FIX_SHELL_IMAGE` set, the terminal is disabled and its routes answer `503 terminal disabled`. With only **some** of them set, the status server refuses to start and names the missing ones. `POD_NAMESPACE` defaults to `gh-maintainer`.

:::caution
The session pods only stay inside the egress policy if your CNI enforces NetworkPolicy. Check [Cluster prerequisites](#cluster) first.
:::

### 4. The session image must be pullable

The session pods use the image `ghcr.io/pierrejochem/gh-maintainer-fix-shell`, published by the Release workflow together with the other images. The pods set no `imagePullSecrets`, so the GHCR package must be **public**. If you keep it private, add `imagePullSecrets` to the namespace's `default` ServiceAccount, which the session pods run as (see [Registry access](#registry-access)).

### 5. Check it

```sh
kubectl -n gh-maintainer rollout status deployment/status-server
kubectl -n gh-maintainer logs deploy/status-server | grep -i terminal   # no "fix terminal disabled"
```

Then open a stuck PR from the Conflicts panel. While a session runs, `kubectl -n gh-maintainer get pods,secrets -l app=fix-shell` shows its pod and token Secret; closing the session removes both.

## Run now (optional)

The **Run now** button on the widget's dashboard starts an agent run without waiting for the schedule. It is off by default: the button is hidden and `POST /run-now` answers `503`.

Add the component to your overlay's `kustomization.yaml`:

```yaml
components:
  - ../../components/run-now
```

The component adds:

- a Role and RoleBinding that let the status server `create` and `list` Jobs and `get` CronJobs in its own namespace;
- the env vars `RUN_NOW_NAMESPACE` (the pod's namespace) and `RUN_NOW_CRONJOB` (`gh-maintainer-agent`);
- the `/run-now` path on the Ingress;
- `automountServiceAccountToken: true` on the status server, because it now talks to the Kubernetes API.

Notes:

- **Privilege.** Job `create` cannot be limited to one Job name, so the status server's ServiceAccount can create any Job in the namespace. This is the same class of privilege as the [fix console](#manual-fix-console-optional); keep ingress basic auth on. The route itself only creates copies of the CronJob's template, never starting a second run while another agent Job is active (`409`; manual clicks are serialised). A scheduled run that fires while a manual run is still going can overlap it; the earlier run is then marked aborted.
- **Renamed CronJob.** `RUN_NOW_CRONJOB` is a plain env value: Kustomize's `namePrefix` and `nameSuffix` rename the CronJob but do not touch it. If your overlay renames the CronJob, set the value with a patch that comes after the component.
- **Pod restart.** Applying the new manifests restarts the status server pod once, also for installs without the fix console: the `status-server` ServiceAccount moved into the base manifests in this release.
- **Roll back.** Remove the component line and apply again. The button disappears and the route answers `503` again. Jobs that already exist stay until Kubernetes cleans them up.

Check it: `kubectl -n gh-maintainer auth can-i create jobs --as=system:serviceaccount:gh-maintainer:status-server` answers `yes`, and **Run now** on the dashboard shows `Run started: job gh-maintainer-agent-manual-…`.

## Switch from dry run to live

The base ConfigMap ships with `dryRun: true`, and stays that way: it is the safe default for every new installation. Run in dry run for about a week and review the feed every day (see [Dry-run mode](/gh-maintainer/guides/manual/#dry-run-mode)).

To go live, set `dryRun: false` in **your overlay's** `config.yaml` and apply:

```sh
$EDITOR deploy/overlays/mine/config.yaml     # dryRun: true -> dryRun: false
kubectl apply -k deploy/overlays/mine
kubectl -n gh-maintainer get configmap gh-maintainer-config \
  -o jsonpath='{.data.config\.yaml}' | grep dryRun
```

The next job reads the new config; no restart is needed. **From then on the agent really merges pull requests, posts comments and deletes branches.** To go back, set `dryRun: true` and apply again.

:::note
Don't edit `deploy/base/configmap.yaml`: the base holds only placeholders, the next update resets it, and CI rejects install-specific values in the shared base. An overlay patch survives upgrades.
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
   kubectl get pods -A | grep -Ei 'traefik|ingress'   # the controller's namespace
   kubectl get networkpolicy -n gh-maintainer status-server-ingress -o yaml | grep -A6 namespaceSelector
   kubectl -n gh-maintainer run np-test --rm -it --restart=Never --image=busybox:1.36 -- \
     wget -qO- -T 3 http://status-server:8080/healthz     # expect a timeout
   ```

4. **The widget connects.** The page loads, shows the last run, and the feed updates while a job runs:

   ```sh
   curl -sk -u <user> https://gh-maintainer.example.com/state | head -c 300; echo
   curl -sk -o /dev/null -w '%{http_code}\n' https://gh-maintainer.example.com/state   # 401 without auth
   ```

Delete manual jobs when you are done: `kubectl -n gh-maintainer delete job e2e-1`. Each manual job needs a new name.

Only these paths are routed by the Ingress: `/`, `/state`, `/info`, `/stream`, `/approve/*`, `/reject/*` and `/assets/*`. Agent routes such as `/events` and `/healthz` are not reachable from outside.

## Next steps

- [Desktop app](/gh-maintainer/guides/desktop-app/): the tray app for Linux, macOS and Windows.
- [Operations](/gh-maintainer/guides/operations/): upgrades, backups, token rotation and pausing.
- [Troubleshooting](/gh-maintainer/guides/troubleshooting/): common problems and fixes.
