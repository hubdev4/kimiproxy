#!/usr/bin/env bash
# KimiProxy Watchdog - monitors health, memory, chromium orphans
# Reports status every 30s; detects hang within 60s
set -euo pipefail

PORT=46292
LOG_DIR="/root/.hermes/apps/kimiproxy/logs"
WATCHDOG_LOG="$LOG_DIR/watchdog.log"
HEALTH_URL="http://localhost:$PORT/health"
MODELS_URL="http://localhost:$PORT/v1/models"
CHECK_INTERVAL=30
CONSECUTIVE_FAILS=0
MAX_FAILS=3  # After 3 consecutive fails (90s), declare dead
TOTAL_RAM_MB=$(awk '/MemTotal/ {printf "%.0f", $2/1024}' /proc/meminfo)
PREV_CHROMIUM_COUNT=-1

mkdir -p "$LOG_DIR"

ts() { date -Iseconds; }

log() {
  echo "[$(ts)] $*" | tee -a "$WATCHDOG_LOG"
}

check_http() {
  # Returns 0 if healthy, 1 if degraded, 2 if dead
  local health_status
  health_status=$(curl -s -o /dev/null -w '%{http_code}' --connect-timeout 5 --max-time 10 "$HEALTH_URL" 2>/dev/null) || return 2
  
  if [[ "$health_status" == "200" ]]; then
    # Check actual health body for browser alive
    local body
    body=$(curl -s --connect-timeout 5 --max-time 10 "$HEALTH_URL" 2>/dev/null) || return 2
    if echo "$body" | grep -q '"alive"'; then
      return 0
    else
      return 1  # HTTP ok but browser recovering
    fi
  elif [[ "$health_status" == "000" ]]; then
    return 2  # Connection refused / timeout
  else
    return 1
  fi
}

check_process() {
  # Check if the main node process is still running
  pgrep -f "kimiproxy.*src/index.ts" > /dev/null 2>&1
}

get_memory_usage() {
  # KimiProxy main process RSS
  local pid
  pid=$(pgrep -f "kimiproxy.*src/index.ts" | head -1) || return
  if [[ -n "$pid" ]]; then
    ps -o rss= -p "$pid" 2>/dev/null | awk '{printf "%.0f MB", $1/1024}'
  fi
}

get_chromium_stats() {
  local count rss
  count=$(ps aux | grep '[c]hromium' | grep -c . 2>/dev/null || echo 0)
  rss=$(ps aux | grep '[c]hromium' | awk '{sum+=$6} END {printf "%.0f", sum/1024}' 2>/dev/null || echo 0)
  echo "$count processes, ${rss}MB"
}

get_node_count() {
  pgrep -c -f "kimiproxy" 2>/dev/null || echo 0
}

check_log_activity() {
  # Check if dev log has been written to recently (within 10 minutes)
  local log_file="$LOG_DIR/kimiproxy-dev.log"
  if [[ -f "$log_file" ]]; then
    local last_mod
    last_mod=$(stat --format='%Y' "$log_file" 2>/dev/null || echo 0)
    local now
    now=$(date +%s)
    local age=$(( now - last_mod ))
    echo "log_age=${age}s"
  else
    echo "log_age=none"
  fi
}

# --- Main loop ---
log "=== WATCHDOG STARTED === interval=${CHECK_INTERVAL}s max_fails=${MAX_FAILS} total_ram=${TOTAL_RAM_MB}MB"

while true; do
  TIMESTAMP=$(ts)
  
  # Process check
  if ! check_process; then
    log "CRITICAL: KimiProxy process NOT FOUND"
    CONSECUTIVE_FAILS=$((CONSECUTIVE_FAILS + 1))
  else
    # HTTP health check
    check_http
    HTTP_RC=$?
    
    MEM=$(get_memory_usage)
    CHROMIUM=$(get_chromium_stats)
    NODE_COUNT=$(get_node_count)
    LOG_AGE=$(check_log_activity)
    CHROM_COUNT=$(echo "$CHROMIUM" | grep -oP '\d+' | head -1)
    
    if [[ $HTTP_RC -eq 0 ]]; then
      if [[ $CONSECUTIVE_FAILS -gt 0 ]]; then
        log "RECOVERED after $CONSECUTIVE_FAILS consecutive issues"
      fi
      CONSECUTIVE_FAILS=0
      
      # Log periodic status (every check)
      log "OK | mem=$MEM | chromium=$CHROMIUM | nodes=$NODE_COUNT | $LOG_AGE"
      
      # Alert on chromium bloat even if healthy
      if [[ -n "$CHROM_COUNT" && "$CHROM_COUNT" -gt 8 ]]; then
        log "WARNING: Chromium process count high ($CHROM_COUNT) - possible leak"
      fi
      
    elif [[ $HTTP_RC -eq 1 ]]; then
      CONSECUTIVE_FAILS=$((CONSECUTIVE_FAILS + 1))
      log "DEGRADED ($CONSECUTIVE_FAILS/$MAX_FAILS) | mem=$MEM | chromium=$CHROMIUM | $LOG_AGE"
    else
      CONSECUTIVE_FAILS=$((CONSECUTIVE_FAILS + 1))
      log "DEAD/UNREACHABLE ($CONSECUTIVE_FAILS/$MAX_FAILS) | mem=$MEM | chromium=$CHROMIUM | $LOG_AGE"
    fi
  fi
  
  # Trigger death diagnosis
  if [[ $CONSECUTIVE_FAILS -ge $MAX_FAILS ]]; then
    log "=== PROXY DECLARED DEAD === $CONSECUTIVE_FAILS consecutive failures"
    log "--- Running full diagnosis ---"
    
    # Process state
    log "Process state:"
    ps aux | grep -E 'kimiproxy|chromium|tsx' | grep -v grep | grep -v watchdog >> "$WATCHDOG_LOG" 2>&1 || true
    
    # Memory
    log "Memory:"
    free -m >> "$WATCHDOG_LOG" 2>&1
    log "---" >> "$WATCHDOG_LOG"
    
    # Port state
    log "Port $PORT:"
    ss -tlnp | grep "$PORT" >> "$WATCHDOG_LOG" 2>&1 || echo "NOT LISTENING" >> "$WATCHDOG_LOG"
    log "---" >> "$WATCHDOG_LOG"
    
    # Recent errors from dev log
    log "Last 50 lines of dev log:"
    tail -50 "$LOG_DIR/kimiproxy-dev.log" >> "$WATCHDOG_LOG" 2>&1 || echo "NO DEV LOG" >> "$WATCHDOG_LOG"
    log "=== DIAGNOSIS COMPLETE ==="
    
    # Exit with error so the cron/background system notifies
    exit 1
  fi
  
  sleep $CHECK_INTERVAL
done
