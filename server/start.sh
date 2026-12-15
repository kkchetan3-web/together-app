#!/data/data/com.termux/files/usr/bin/bash
# Together local-first starter. The website on localhost:3000 stays up even
# if cloudflared is missing or the public tunnel cannot be created.
set -u
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$APP_DIR"
PORT="${PORT:-3000}"

command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock || true

stop_pid_file() {
  if [ -f "$1" ]; then
    kill "$(cat "$1")" 2>/dev/null || true
    rm -f "$1"
  fi
}
stop_pid_file server.pid
stop_pid_file tunnel.pid
# Fallback for older starts that did not write PID files.
pkill -f "node server.js" 2>/dev/null || true
pkill -f "cloudflared tunnel" 2>/dev/null || true
sleep 1
rm -f link.txt tunnel.log

NODE_PID=""
TUNNEL_PID=""
MONITOR_PID=""
cleanup() {
  [ -n "$MONITOR_PID" ] && kill "$MONITOR_PID" 2>/dev/null || true
  stop_pid_file tunnel.pid
  rm -f link.txt
  [ -n "$NODE_PID" ] && kill "$NODE_PID" 2>/dev/null || true
  rm -f server.pid tunnel.pid
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

health_ok() {
  node -e "fetch('http://127.0.0.1:${PORT}/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1
}

echo "Starting Together website on port ${PORT}..."
node server.js > server.log 2>&1 &
NODE_PID=$!
echo "$NODE_PID" > server.pid

READY=0
for i in $(seq 1 20); do
  if health_ok; then READY=1; break; fi
  if ! kill -0 "$NODE_PID" 2>/dev/null; then break; fi
  sleep 1
done

if [ "$READY" -ne 1 ]; then
  echo "ERROR: Together website did not start. Last server log:"
  cat server.log 2>/dev/null || true
  exit 1
fi

echo ""
echo "==========================================="
echo " LOCAL WEBSITE READY:"
echo "   http://localhost:${PORT}"
echo "   http://127.0.0.1:${PORT}"
echo "==========================================="

if command -v cloudflared >/dev/null 2>&1; then
  # Keep watching after startup too: quick tunnels can start late or exit later.
  # A newly created quick tunnel gets a NEW address; old invitations expire.
  (
    CHILD=""
    trap '[ -n "$CHILD" ] && kill "$CHILD" 2>/dev/null; rm -f link.txt tunnel.pid; exit 0' TERM INT EXIT
    while :; do
      rm -f link.txt
      : > tunnel.log
      cloudflared tunnel --protocol http2 --edge-ip-version 4 --no-autoupdate --url "http://localhost:${PORT}" >> tunnel.log 2>&1 &
      CHILD=$!
      echo "$CHILD" > tunnel.pid
      echo "Starting public tunnel, please wait..."
      LINK=""
      FAILS=0
      WARNED=0
      while kill -0 "$CHILD" 2>/dev/null; do
        CANDIDATE=$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' tunnel.log 2>/dev/null | head -1)
        if [ -n "$CANDIDATE" ] && grep -qi 'Registered tunnel connection' tunnel.log; then
          # Check the actual public HTTPS route, not just cloudflared's registration.
          if node "$APP_DIR/lib/tunnel-check.js" "$CANDIDATE" > /dev/null 2> tunnel-check.log && kill -0 "$CHILD" 2>/dev/null; then
            FAILS=0
            WARNED=0
            if [ -z "$LINK" ]; then
              LINK="$CANDIDATE"
              printf '%s\n' "$LINK" > link.txt.tmp && mv link.txt.tmp link.txt
              echo "PUBLIC LINK (verified from this phone): $LINK"
              echo "Use a fresh Invite link; links from earlier tunnels no longer work."
            fi
          else
            FAILS=$((FAILS + 1))
            if [ -z "$LINK" ] && [ "$WARNED" -eq 0 ]; then
              echo "WARNING: Tunnel registered but public DNS/HTTPS is not ready. Retrying; see tunnel-check.log."
              WARNED=1
            fi
            if [ -n "$LINK" ] && [ "$FAILS" -ge 3 ]; then
              rm -f link.txt
              LINK=""
              echo "WARNING: Public link failed repeated checks and was withdrawn. Retrying; see tunnel-check.log."
            fi
          fi
          sleep 5
        else
          sleep 2
        fi
      done
      wait "$CHILD" 2>/dev/null || true
      CHILD=""
      rm -f link.txt tunnel.pid
      echo "WARNING: Public tunnel stopped. Retrying in 5 seconds; previous invite links no longer work."
      sleep 5
    done
  ) &
  MONITOR_PID=$!
else
  echo "WARNING: cloudflared is not installed. The local website above still works."
fi

echo ""
echo "Keep this Termux session open."
echo "To stop: press CTRL + C"
echo "==========================================="
wait "$NODE_PID"
