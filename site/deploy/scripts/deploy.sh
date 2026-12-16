#!/usr/bin/env bash
# Build the site, package dist/ into an nginx image for linux/amd64, import it into the k3s
# node's containerd over SSH (the cluster has no registry; the pod uses imagePullPolicy: Never),
# then apply site/deploy/k8s/site.yaml with that tag and wait for the rollout.
#   NODE_SSH     ssh target of the k3s node (default root@72.62.255.106)
#   KUBECONFIG   default ~/.kube/hostinger-k3s.yaml
# DNS for agentspec.chrisjowen.net: site/deploy/scripts/dns.sh (once).
set -euo pipefail
site=$(cd "$(dirname "$0")/../.." && pwd)
repo=$(cd "$site/.." && pwd)
node_ssh=${NODE_SSH:-root@72.62.255.106}
: "${KUBECONFIG:=$HOME/.kube/hostinger-k3s.yaml}"
export KUBECONFIG
name=agentspec-site

tag="$(date -u +%Y%m%d%H%M%S)-$(git -C "$repo" rev-parse --short=12 HEAD)"
[ -z "$(git -C "$repo" status --porcelain)" ] || tag="$tag-dirty"

echo "deploy: building the site"
rm -rf "$site/dist"
(cd "$repo" && npx moon run site:build)
# The site is public; the repository is not. Refuse to ship source maps.
if find "$site/dist" -name '*.map' | grep -q . || grep -rlq 'sourceMappingURL' "$site/dist"; then
  echo "deploy: dist/ contains source maps; refusing to publish" >&2
  exit 1
fi

echo "deploy: building $name:$tag"
docker buildx build --platform linux/amd64 -f "$site/deploy/Dockerfile" -t "$name:$tag" --load "$site"
echo "deploy: importing $name:$tag into $node_ssh"
docker save "$name:$tag" | ssh "$node_ssh" k3s ctr images import -

sed "s|image: IMAGE|image: $name:$tag|" "$site/deploy/k8s/site.yaml" | kubectl apply -f -
kubectl -n "$name" rollout status deploy/web --timeout=180s

# Keep the three newest site images on the node, plus whatever is running.
# shellcheck disable=SC2029 # $name and $tag are meant to expand here
ssh "$node_ssh" "in_use=\$(kubectl get pods -A -o jsonpath='{..image}' | tr ' ' '\n' | sed 's|^$name:|docker.io/library/$name:|'); k3s ctr images ls -q | grep '^docker.io/library/$name:' | grep -vx 'docker.io/library/$name:$tag' | grep -vxF \"\$in_use\" | sort | head -n -3 | xargs -r k3s ctr images rm >/dev/null" || true
docker image rm "$name:$tag" >/dev/null 2>&1 || true
echo "deploy: $name:$tag is live at https://agentspec.chrisjowen.net"
