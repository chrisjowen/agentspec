#!/usr/bin/env bash
# Create or update the Secret playground-secrets (crewcompose-site namespace) from the Wheelhouse
# vault. The key goes from the vault to kubectl's stdin as a generated manifest: never into
# argv, a file or the terminal. Rerun it after rotating OPENROUTER_API_KEY, then restart the
# runner: kubectl -n crewcompose-site rollout restart deploy/playground
#   KUBECONFIG   default ~/.kube/hostinger-k3s.yaml
set -euo pipefail
: "${KUBECONFIG:=$HOME/.kube/hostinger-k3s.yaml}"
export KUBECONFIG

# shellcheck disable=SC2016 # expanded by node, inside wh-vault's environment
wh-vault run --only OPENROUTER_API_KEY -- node -e '
const key = process.env.OPENROUTER_API_KEY;
if (!key) { console.error("secrets-from-vault: OPENROUTER_API_KEY is empty"); process.exit(1); }
process.stdout.write(JSON.stringify({
  apiVersion: "v1",
  kind: "Secret",
  metadata: { name: "playground-secrets", namespace: "crewcompose-site" },
  type: "Opaque",
  data: { OPENROUTER_API_KEY: Buffer.from(key).toString("base64") },
}));
' | kubectl apply -f -
echo "secrets-from-vault: playground-secrets has OPENROUTER_API_KEY"
