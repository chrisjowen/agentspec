#!/usr/bin/env bash
# Prepare the k3s node for crewcompose deploys, from a machine whose SSH key the node's root
# already accepts. Rerun it whenever site/deploy/node/crewcompose-deploy or
# site/deploy/node/deploy-key.pub changes; it is idempotent.
#
# It installs site/deploy/node/crewcompose-deploy as /usr/local/bin/crewcompose-deploy and
# authorizes site/deploy/node/deploy-key.pub (the public half of the NODE_SSH_KEY secret of the
# production environment on GitHub) for root as
#
#   restrict,command="/usr/local/bin/crewcompose-deploy" ssh-ed25519 ... crewcompose-deploy
#
# restrict turns off forwarding and the pty; command= pins the key to the gate's verbs.
#
#   NODE_SSH  ssh target of the k3s node (default root@72.62.255.106)
set -euo pipefail

site=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
node_ssh=${NODE_SSH:-root@72.62.255.106}

[[ -f $site/deploy/node/deploy-key.pub ]] || {
  echo "install-deploy-gate: site/deploy/node/deploy-key.pub is missing; see site/README.md" >&2
  exit 1
}
pubkey=$(cat "$site/deploy/node/deploy-key.pub")
[[ $pubkey =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+\ crewcompose-deploy$ ]] || {
  echo "install-deploy-gate: site/deploy/node/deploy-key.pub is not an ed25519 key commented crewcompose-deploy" >&2
  exit 1
}

echo "install-deploy-gate: /usr/local/bin/crewcompose-deploy on $node_ssh"
ssh "$node_ssh" 'cat >/usr/local/bin/crewcompose-deploy.new &&
  chmod 0755 /usr/local/bin/crewcompose-deploy.new &&
  mv -f /usr/local/bin/crewcompose-deploy.new /usr/local/bin/crewcompose-deploy' <"$site/deploy/node/crewcompose-deploy"

echo "install-deploy-gate: authorizing the deploy key for root on $node_ssh"
# Replaces only the line commented crewcompose-deploy; every other key stays.
entry=$(printf '%q' "restrict,command=\"/usr/local/bin/crewcompose-deploy\" $pubkey")
# shellcheck disable=SC2016,SC2029 # the entry is quoted for, and the script expanded on, the node
ssh "$node_ssh" "bash -s -- $entry" <<'REMOTE'
set -euo pipefail
keys=/root/.ssh/authorized_keys
install -d -m 0700 /root/.ssh
touch "$keys"
{ grep -v ' crewcompose-deploy$' "$keys" || true; printf '%s\n' "$1"; } >"$keys.new"
chmod 0600 "$keys.new"
mv -f "$keys.new" "$keys"
REMOTE

echo "install-deploy-gate: done; crewcompose-deploy $(ssh "$node_ssh" crewcompose-deploy version)"
