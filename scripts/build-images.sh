#!/usr/bin/env bash
# Builds gh-maintainer/{agent,status-server}:<git short sha> and pins that tag in
# deploy/kustomization.yaml. With --import, also loads both images into
# microk8s containerd (the manifests use imagePullPolicy: Never).
#
# Usage: scripts/build-images.sh [--import]
set -euo pipefail

usage() { echo "usage: $0 [--import]" >&2; exit 2; }

import=false
for arg in "$@"; do
  case "$arg" in
    --import) import=true ;;
    -h | --help) usage ;;
    *) echo "unknown argument: $arg" >&2; usage ;;
  esac
done

root="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
cd "$root"

tag="$(git rev-parse --short HEAD)"
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  echo "warning: working tree has uncommitted changes; images are tagged $tag anyway" >&2
fi

images=(agent status-server)
for name in "${images[@]}"; do
  echo "==> building gh-maintainer/$name:$tag"
  docker build -f "docker/$name.Dockerfile" -t "gh-maintainer/$name:$tag" .
done

# kustomize is not installed (kubectl kustomize is), so rewrite the `newTag:`
# line that follows each `- name: gh-maintainer/<name>` entry in `images:`.
kustomization=deploy/kustomization.yaml
for name in "${images[@]}"; do
  grep -q "^  - name: gh-maintainer/$name\$" "$kustomization" \
    || { echo "no images entry for gh-maintainer/$name in $kustomization" >&2; exit 1; }
  sed -i "/^  - name: gh-maintainer\/$name\$/{n;s/^    newTag: .*/    newTag: \"$tag\"/;}" "$kustomization"
  grep -A1 "^  - name: gh-maintainer/$name\$" "$kustomization" | grep -q "newTag: \"$tag\"" \
    || { echo "failed to set tag for gh-maintainer/$name in $kustomization" >&2; exit 1; }
done
echo "==> $kustomization now pins tag $tag"

if [[ "$import" == true ]]; then
  for name in "${images[@]}"; do
    echo "==> importing gh-maintainer/$name:$tag into microk8s"
    docker save "gh-maintainer/$name:$tag" | microk8s ctr image import -
  done
else
  echo "==> skipped microk8s import (pass --import to load the images into the cluster)"
fi
