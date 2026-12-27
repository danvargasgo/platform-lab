#!/bin/sh
# Checks a running API end to end: probes answer, a job can be created, and a worker finishes it.
# Usage: scripts/smoke-test.sh [base_url]   (defaults to http://localhost:8080)
set -eu
BASE=${1:-http://localhost:8080}

curl -fsS --max-time 5 "$BASE/health" > /dev/null
curl -fsS --max-time 5 "$BASE/ready" > /dev/null

created=$(curl -fsS --max-time 5 -X POST "$BASE/jobs" -H 'content-type: application/json' -d '{"task":"smoke"}')
ID=$(printf '%s' "$created" | jq -er '.id | numbers | select(. > 0 and . == floor)')
[ -n "$ID" ] || { echo "job was not created"; exit 1; }

deadline=$(( $(date +%s) + 30 ))
while true; do
  remaining=$(( deadline - $(date +%s) ))
  [ "$remaining" -gt 0 ] || break
  if curl -fsS --max-time "$remaining" "$BASE/jobs/$ID" | jq -e --argjson id "$ID" '.id == $id and .status == "done"' >/dev/null; then
    echo "job $ID done"
    exit 0
  fi
  [ "$(date +%s)" -lt "$deadline" ] || break
  sleep 1
done
echo "job $ID was not finished by a worker in 30 seconds"
exit 1
