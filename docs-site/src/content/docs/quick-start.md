---
title: Quick start
description: "Deploy gh-maintainer on Kubernetes in about 15 minutes. Create a GitHub token and secrets, apply the kustomize overlay, trigger a dry run and open the widget."
---

This page takes you from zero to a running gh-maintainer instance in **dry-run mode**: it reads your repositories and reports what it would do, but changes nothing on GitHub. Each step links to the [installation guide](/gh-maintainer/guides/installation/) for the details.

## Before you start

You need:

- A Kubernetes cluster with an ingress controller (Traefik or ingress-nginx), cert-manager and a default storage class. The manifests are written for [microk8s](https://microk8s.io/) (`microk8s enable dns ingress cert-manager hostpath-storage`). Other clusters need a few extra patches, see [Installation](/gh-maintainer/guides/installation/#adapt-to-your-cluster).
- A linux/amd64 node. The images are built for amd64 only.
- `kubectl`, `git`, `openssl`, `htpasswd` (Debian/Ubuntu: `apache2-utils`) and the `claude` CLI on your workstation.
- A Claude subscription. The fixer runs Claude Code with your subscription's OAuth token.

## 1. Create the GitHub token

Create a **fine-grained personal access token** at GitHub → Settings → Developer settings → Fine-grained tokens. Set the resource owner to the user or organization you want to maintain, select **All repositories**, and grant these repository permissions:

| Permission | Access |
|---|---|
| Contents | Read and write |
| Pull requests | Read and write |
| Administration | Read-only |
| Actions | Read-only |
| Dependabot alerts | Read-only |
| Code scanning alerts | Read-only |
| Secret scanning alerts | Read-only |
| Metadata | Read-only |

:::caution
Do not grant **Workflows**. The missing permission is a deliberate second line of defence: GitHub then rejects any push that touches `.github/workflows`.
:::

## 2. Create the secrets

Clone the repository and create the namespace:

```sh
git clone https://github.com/pierrejochem/gh-maintainer.git
cd gh-maintainer
kubectl apply -f deploy/base/namespace.yaml
```

Create the app secret with the three tokens:

```sh
claude setup-token                 # prints a long-lived Claude OAuth token
openssl rand -hex 32               # generates the EVENT_TOKEN

cp deploy/secret.example.yaml deploy/secret.yaml
chmod 600 deploy/secret.yaml
$EDITOR deploy/secret.yaml         # replace the three REPLACE_ME_* values
kubectl apply -f deploy/secret.yaml
rm -f deploy/secret.yaml
```

Create the basic-auth secrets that protect the widget. Create both, so either ingress controller works:

```sh
htpasswd -cB deploy/auth.htpasswd <user>
kubectl -n gh-maintainer create secret generic gh-maintainer-auth \
  --from-file=auth=deploy/auth.htpasswd            # ingress-nginx
kubectl -n gh-maintainer create secret generic gh-maintainer-traefik-auth \
  --from-file=users=deploy/auth.htpasswd           # Traefik
```

## 3. Create your overlay

The base manifests use the project owner's account name and a placeholder hostname. Create your own overlay so that you never edit the base:

```sh
mkdir -p deploy/overlays/my-cluster
```

`deploy/overlays/my-cluster/kustomization.yaml` (replace `acme` and the hostname):

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ../ghcr
patches:
  - path: config.yaml
  - target: { group: apps, version: v1, kind: Deployment, name: status-server }
    patch: |-
      - op: replace
        path: /spec/template/spec/containers/0/env/1
        value: { name: OWNER, value: acme }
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

`deploy/overlays/my-cluster/config.yaml`:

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
    fixer: { timeoutMinutes: 15, maxTurns: 40, cooldownHours: 24, enabled: true }
    security: { localScanIntervalHours: 24 }
```

## 4. Deploy

```sh
kubectl kustomize deploy/overlays/my-cluster | less    # optional: review
kubectl apply -k deploy/overlays/my-cluster
kubectl -n gh-maintainer rollout status deployment/status-server
```

The overlay builds on `deploy/overlays/ghcr`, which pulls the `main` images from `ghcr.io/pierrejochem/gh-maintainer-agent` and `ghcr.io/pierrejochem/gh-maintainer-status-server`. To pin a version, see [Deploy from GHCR](/gh-maintainer/guides/installation/#deploy-from-ghcr).

## 5. Trigger the first run

The CronJob runs every two hours. Start a run now instead:

```sh
kubectl -n gh-maintainer create job --from=cronjob/gh-maintainer-agent first-run
kubectl -n gh-maintainer logs -f job/first-run -c agent
```

A healthy run ends with `gh-maintainer: run <runId> finished {...}`.

## 6. Open the widget

Point `gh-maintainer.example.com` at your ingress, then open `https://gh-maintainer.example.com/` and log in with the htpasswd user. The certificate comes from a private CA, so your browser warns until you [trust the CA](/gh-maintainer/guides/installation/#trust-the-private-ca).

You see a **DRY-RUN** badge, your repositories, open security findings and the activity feed of the run.

## Next steps

- Watch the dry run for about a week, then [switch to live mode](/gh-maintainer/guides/installation/#switch-from-dry-run-to-live).
- Install the [desktop tray app](/gh-maintainer/guides/desktop-app/).
- Read the [user manual](/gh-maintainer/guides/manual/) to learn what each event and widget section means.
