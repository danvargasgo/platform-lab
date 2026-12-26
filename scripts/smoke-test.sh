#!/bin/sh
# Checks a running API end to end: probes answer, a job can be created, and a worker finishes it.
# Usage: scripts/smoke-test.sh [base_url]   (defaults to http://localhost:8080)
set -eu
BASE=${1:-http://localhost:8080}

curl -fsS "$BASE/health" > /dev/null
curl -fsS "$BASE/ready" > /dev/null

created=$(curl -fsS -X POST "$BASE/jobs" -H 'content-type: application/json' -d '{"task":"smoke"}')
ID=$(printf '%s' "$created" | jq -er '.id | numbers | select(. > 0 and . == floor)')
[ -n "$ID" ] || { echo "job was not created"; exit 1; }

for _ in $(seq 1 30); do
  if curl -fsS "$BASE/jobs/$ID" | jq -e --argjson id "$ID" '.id == $id and .status == "done"' >/dev/null; then
    echo "job $ID done"
    exit 0
  fi
  sleep 1
done
echo "job $ID was not finished by a worker in 30 seconds"
exit 1
