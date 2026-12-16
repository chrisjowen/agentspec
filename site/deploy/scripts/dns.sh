#!/usr/bin/env bash
# Point agentspec.chrisjowen.net at the k3s node: an A record in the chrisjowen.net Route 53 zone.
# Idempotent (UPSERT). Needs AWS credentials allowed to change that zone.
#   NODE_IP   default 72.62.255.106
set -euo pipefail
name=agentspec.chrisjowen.net
ip=${NODE_IP:-72.62.255.106}

zone=$(aws route53 list-hosted-zones-by-name --dns-name chrisjowen.net --max-items 1 \
  --query "HostedZones[?Name=='chrisjowen.net.'].Id | [0]" --output text)
[ -n "$zone" ] && [ "$zone" != None ] || { echo "dns: no chrisjowen.net hosted zone" >&2; exit 1; }

change=$(aws route53 change-resource-record-sets --hosted-zone-id "$zone" --change-batch "$(cat <<JSON
{"Comment":"agentspec site","Changes":[{"Action":"UPSERT","ResourceRecordSet":{"Name":"$name","Type":"A","TTL":300,"ResourceRecords":[{"Value":"$ip"}]}}]}
JSON
)" --query ChangeInfo.Id --output text)
aws route53 wait resource-record-sets-changed --id "$change"
echo "dns: $name -> $ip"
