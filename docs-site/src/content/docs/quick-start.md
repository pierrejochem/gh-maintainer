---
title: Quick start
description: "Deploy gh-maintainer on Kubernetes in about 15 minutes. Create a GitHub token and secrets, copy the example overlay, trigger a dry run and open the widget."
---

This page takes you from zero to a running gh-maintainer instance in **dry-run mode**: it reads your repositories and reports what it would do, but changes nothing on GitHub. Each step links to the [installation guide](/gh-maintainer/guides/installation/) for the details.

## Before you start

You need:

- A Kubernetes cluster with an ingress controller (Traefik or ingress-nginx) and cert-manager for the default private-CA certificate. The base uses the cluster's default IngressClass and StorageClass; if your cluster has none, set them in your overlay. On [microk8s](https://microk8s.io/), for example: `microk8s enable dns ingress cert-manager hostpath-storage`. See [Installation](/gh-maintainer/guides/installation/#prerequisites).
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

Create the basic-auth secret that protects the widget, for the ingress controller you run (creating both does no harm):

```sh
htpasswd -cB deploy/auth.htpasswd <user>
kubectl -n gh-maintainer create secret generic gh-maintainer-auth \
  --from-file=auth=deploy/auth.htpasswd            # ingress-nginx
kubectl -n gh-maintainer create secret generic gh-maintainer-traefik-auth \
  --from-file=users=deploy/auth.htpasswd           # Traefik
```

## 3. Create your overlay

The base manifests contain only placeholders. Copy the template overlay so that you never edit the base:

```sh
cp -r deploy/overlays/example deploy/overlays/mine
```

Then edit two files and replace every `CHANGE_ME` and `gh-maintainer.example.com`:

- `deploy/overlays/mine/config.yaml`: set `owner:` to your GitHub user or organization name. Leave `dryRun: true`.
- `deploy/overlays/mine/kustomization.yaml`: set the **same** owner in the status-server patch (`value: CHANGE_ME`), and your hostname in the Ingress and Certificate patches.

Under `components:`, keep `../../components/traefik` for Traefik or remove it for ingress-nginx. Keep `../../components/private-ca` unless you bring your own certificate. If your cluster has no default IngressClass or StorageClass, uncomment the matching patch. The [installation guide](/gh-maintainer/guides/installation/#use-your-own-overlay-recommended) explains each value.

:::caution
If you skip the owner, nothing runs: the agent rejects `owner: CHANGE_ME`, and the status server exits with `OWNER must be your GitHub user or organization name`.
:::

## 4. Deploy

Review the render, then apply:

```sh
kubectl kustomize deploy/overlays/mine | grep -E 'host:|owner:|OWNER' -A1   # no CHANGE_ME left
kubectl apply -k deploy/overlays/mine
kubectl -n gh-maintainer rollout status deployment/status-server
```

The overlay builds on `deploy/overlays/ghcr` and pins the release images `ghcr.io/pierrejochem/gh-maintainer-agent:1.1.0` and `ghcr.io/pierrejochem/gh-maintainer-status-server:1.1.0`. To use a newer release later, change both `newTag:` values; see [Deploy from GHCR](/gh-maintainer/guides/installation/#deploy-from-ghcr) and the [releases](https://github.com/pierrejochem/gh-maintainer/releases).

## 5. Trigger the first run

The CronJob runs every two hours. Start a run now instead:

```sh
kubectl -n gh-maintainer create job --from=cronjob/gh-maintainer-agent first-run
kubectl -n gh-maintainer logs -f job/first-run -c agent
```

A healthy run ends with `gh-maintainer: run <runId> finished {...}`.

## 6. Open the widget

Point your hostname at your ingress, then open `https://<your-host>/` and log in with the htpasswd user. With the private CA component, the certificate comes from a private CA, so your browser warns until you [trust the CA](/gh-maintainer/guides/installation/#trust-the-private-ca).

You see a **DRY-RUN** badge, your repositories, open security findings and the activity feed of the run.

## Next steps

- Watch the dry run for about a week, then [switch to live mode](/gh-maintainer/guides/installation/#switch-from-dry-run-to-live).
- Install the [desktop tray app](/gh-maintainer/guides/desktop-app/).
- Read the [user manual](/gh-maintainer/guides/manual/) to learn what each event and widget section means.
