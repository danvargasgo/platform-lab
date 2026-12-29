#!/bin/sh
# Checks a running API end to end: probes answer, a job can be created, and a worker finishes it.
# Usage: scripts/smoke-test.sh [base_url]   (defaults to http://localhost:8080)
set -eu
BASE=${1:-http://localhost:8080}

curl -fsS --max-time 5 "$BASE/health" > /dev/null
curl -fsS --max-time 5 "$BASE/ready" > /dev/null

created=$(curl -fsS --max-time 5 -X POST "$BASE/jobs" -H 'content-type: application/json' -d '{"task":"smoke"}')
if ! ID=$(printf '%s' "$created" | jq -ser '
  select(length == 1) | .[0].id | numbers | select(. > 0 and . <= 2147483647 and . == floor)
'); then
  echo "POST /jobs did not return a valid job ID" >&2
  exit 1
fi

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
