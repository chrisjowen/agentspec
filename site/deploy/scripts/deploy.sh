#!/usr/bin/env bash
# Deploy the crewcompose site and the playground runner to the k3s node: build each image for
# linux/amd64, stream it to the node over SSH (the cluster has no registry; pods use
# imagePullPolicy: Never) and apply its manifest with that tag, both through the node's deploy
# gate (/usr/local/bin/crewcompose-deploy, site/deploy/node/crewcompose-deploy), which also waits
# for the rollout. The same script runs from a laptop with root SSH and from the Deploy
# workflow with the gated deploy key.
#
#   site/deploy/scripts/deploy.sh [all|site|playground]     default: all
#
#   NODE_SSH     ssh target of the k3s node (default root@72.62.255.106)
# Once per node: site/deploy/scripts/install-deploy-gate.sh. Once per key rotation:
# playground/deploy/scripts/secrets-from-vault.sh. DNS: site/deploy/scripts/dns.sh (once).
set -euo pipefail
site=$(cd "$(dirname "$0")/../.." && pwd)
repo=$(cd "$site/.." && pwd)
node_ssh=${NODE_SSH:-root@72.62.255.106}
what=${1:-all}
case $what in all | site | playground) ;; *) echo "usage: deploy.sh [all|site|playground]" >&2; exit 2 ;; esac

tag="$(date -u +%Y%m%d%H%M%S)-$(git -C "$repo" rev-parse --short=12 HEAD)"
[ -z "$(git -C "$repo" status --porcelain)" ] || tag="$tag-dirty"

ship() { # ship <app> <image> <manifest>
  echo "deploy: importing $2:$tag into $node_ssh"
  docker save "$2:$tag" | ssh "$node_ssh" crewcompose-deploy import
  # shellcheck disable=SC2029 # $1 and $tag are meant to expand here
  ssh "$node_ssh" crewcompose-deploy apply "$1" "$tag" <"$3"
  docker image rm "$2:$tag" >/dev/null 2>&1 || true
}

if [[ $what == all || $what == playground ]]; then
  echo "deploy: building crewcompose-playground:$tag"
  docker buildx build --platform linux/amd64 -f "$repo/playground/deploy/Dockerfile" -t "crewcompose-playground:$tag" --load "$repo"
  ship playground crewcompose-playground "$repo/playground/deploy/k8s/playground.yaml"
fi

if [[ $what == all || $what == site ]]; then
  echo "deploy: building the site"
  rm -rf "$site/dist"
  (cd "$repo" && npx moon run site:build)
  # The site is public; the repository is not. Refuse to ship source maps.
  if find "$site/dist" -name '*.map' | grep -q . || grep -rlq 'sourceMappingURL' "$site/dist"; then
    echo "deploy: dist/ contains source maps; refusing to publish" >&2
    exit 1
  fi
  echo "deploy: building crewcompose-site:$tag"
  docker buildx build --platform linux/amd64 -f "$site/deploy/Dockerfile" -t "crewcompose-site:$tag" --load "$site"
  ship site crewcompose-site "$site/deploy/k8s/site.yaml"
fi

echo "deploy: $what $tag is live at https://crewcompose.chrisjowen.net"
