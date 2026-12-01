#!/usr/bin/env bash
# P10 wave 3: the hosted worker (server/served.py, mode served) end to end on a fresh LOCAL Supabase: the real Auth,
# PostgREST and Storage APIs, the real role reelbook_worker. Never the hosted project; no network call to a model or to
# a video host (the media part is tests/e2e-local/fake_media_job.py). Not run by CI. See README.md next to this file.
#
#   tests/e2e-local/p10-served.sh          # up, schema twice, every scenario, down (the stack is always removed)
#   RB_E2E_KEEP=1 tests/e2e-local/p10-served.sh   # same, the stack left running (then: tests/e2e-local/p10-served.sh down)
#   tests/e2e-local/p10-served.sh down     # stop the stack and drop its volumes
#
# Ports 54660-54669 (RB_E2E_PORTS=5466 by default: the API on <prefix>1, the database on <prefix>2). Other local stacks
# are never stopped. The stack's JWT secret and service key stay in this process's environment: never printed, never
# written to a tracked file; the worker's token is written mode 600 in the scratch folder, removed at the end.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HERE="$ROOT/tests/e2e-local"
ID="${RB_E2E_ID:-rb-p10e2e}"
P="${RB_E2E_PORTS:-5466}"
DIR="${RB_E2E_DIR:-${TMPDIR:-/tmp}/$ID-stack}"
DB="supabase_db_$ID"
PY="${RB_E2E_PYTHON:-python3}"

down() { [ -d "$DIR" ] && (cd "$DIR" && supabase stop --no-backup >/dev/null 2>&1 || true); rm -rf "$DIR/work"; }

up() {
  for port in "${P}1" "${P}2"; do
    if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then echo "port $port is taken: set RB_E2E_PORTS" >&2; exit 2; fi
  done
  mkdir -p "$DIR"; cd "$DIR"
  [ -f supabase/config.toml ] || supabase init --force >/dev/null
  "$PY" - supabase/config.toml "$ID" "$P" <<'PY'
import re, sys
p, pid, pre = sys.argv[1:4]
t = open(p).read()
t = re.sub(r'^project_id = ".*"', f'project_id = "{pid}"', t, flags=re.M)
for a, b in (("54321", "1"), ("54322", "2"), ("54320", "0"), ("54329", "9"), ("54323", "3"), ("54324", "4"),
             ("54327", "7"), ("8083", "8")):
    t = re.sub(rf'^(\w*port = ){a}$', rf'\g<1>{pre}{b}', t, flags=re.M)
open(p, "w").write(t)
PY
  rm -rf supabase/migrations supabase/functions supabase/seed.sql
  supabase start -x studio,imgproxy,realtime,postgres-meta,logflare,vector,supavisor,edge-runtime,mailpit >/dev/null
}

schema() {   # the whole file as the SQL editor runs it (role postgres); its output, warnings included, on stdout
  docker exec -i "$DB" psql -U postgres -d postgres -X -q -v ON_ERROR_STOP=1 < "$ROOT/supabase/schema.sql" 2>&1
}

run() {
  trap '[ -n "${RB_E2E_KEEP:-}" ] || down' EXIT
  echo "== stack $ID on ports ${P}0-${P}9 (scratch: the folder RB_E2E_DIR)"
  up
  for pass in 1 2; do
    out=$(schema) || { echo "FAIL schema.sql, run $pass:"; echo "$out"; exit 1; }
    warn=$(printf '%s\n' "$out" | grep -E 'reelbook:' || true)
    echo "== schema.sql, run $pass: ok$( [ -z "$warn" ] && echo ', no reelbook: line' || printf ', reelbook lines:\n%s' "$warn")"
    [ -z "$warn" ] || { echo "FAIL unexpected reelbook: line"; exit 1; }
  done
  # the stack's values, kept in this process (never echoed)
  eval "$(cd "$DIR" && supabase status -o env 2>/dev/null | grep -E '^(API_URL|ANON_KEY|SERVICE_ROLE_KEY|JWT_SECRET)=' | sed 's/^/export RB_E2E_/')"
  # the worker reads a Redo page's photos with Pillow (pipeline.retouch): the version of server/requirements.txt, in a
  # venv of the scratch folder when this Python has none
  if ! "$PY" -c 'import PIL' 2>/dev/null; then
    [ -x "$DIR/venv/bin/python" ] || { "$PY" -m venv "$DIR/venv" && "$DIR/venv/bin/pip" -q --disable-pip-version-check install "$(grep -E '^Pillow==' "$ROOT/server/requirements.txt")"; }
    PY="$DIR/venv/bin/python"
  fi
  export RB_E2E_DB="$DB" RB_E2E_WORK="$DIR/work"
  rm -rf "$RB_E2E_WORK"; mkdir -p "$RB_E2E_WORK"
  "$PY" -I "$HERE/p10_served_e2e.py"
}

case "${1:-run}" in
  run) run ;;
  up) up; echo "stack $ID up (no schema)" ;;    # for debugging only
  down) down; echo "stack $ID removed" ;;
  *) echo "usage: $0 [run|down]" >&2; exit 2 ;;
esac
