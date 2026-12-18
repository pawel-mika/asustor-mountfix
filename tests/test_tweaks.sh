#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

echo "=== Running tweaks & CPU governor tests ==="

# ---------------------------------------------------------------------------
# 1. validate_cpu_governor whitelist
# ---------------------------------------------------------------------------
echo "Test 1: validate_cpu_governor accepts only performance, schedutil, conservative..."
/bin/sh -c '
    . "$1/CONTROL/lib.sh"
    for ok in performance schedutil conservative; do
        validate_cpu_governor "$ok" || { echo "Expected valid: $ok" >&2; exit 1; }
    done
    for bad in "" powersave ondemand userspace "schedutil;id" "performance
schedutil" "schedutil " "SCHEDUTIL"; do
        if validate_cpu_governor "$bad"; then
            echo "Expected invalid: $bad" >&2
            exit 1
        fi
    done
' _ "$REPO_ROOT"

# ---------------------------------------------------------------------------
# 2. get_configured_cpu_governor (jq-free, legacy default, invalid fallback)
# ---------------------------------------------------------------------------
echo "Test 2: get_configured_cpu_governor reads config jq-free and defaults to performance..."
CFG_VALID="$TMP_DIR/valid.conf"
CFG_LEGACY="$TMP_DIR/legacy.conf"
CFG_INVALID="$TMP_DIR/invalid.conf"
printf '{"targetVolume":"/volume2","selectedApps":[],"enableSysctlTuning":false,"cpuGovernor":"schedutil"}\n' > "$CFG_VALID"
printf '{"targetVolume":"/volume2","selectedApps":[],"enableSysctlTuning":true}\n' > "$CFG_LEGACY"
printf '{"targetVolume":"/volume2","selectedApps":[],"cpuGovernor":"powersave"}\n' > "$CFG_INVALID"

# Minimal PATH without jq
MIN_PATH="/bin:/usr/bin"
if command -v jq >/dev/null 2>&1; then
    NO_JQ_BIN="$TMP_DIR/no_jq_bin"
    mkdir -p "$NO_JQ_BIN"
    for cmd in sh grep sed awk tr cat ls head tail wc cut dirname basename mkdir rm mv cp stat date; do
        p=$(command -v "$cmd" 2>/dev/null || true)
        [ -n "$p" ] && ln -sf "$p" "$NO_JQ_BIN/$cmd"
    done
    MIN_PATH="$NO_JQ_BIN"
fi

GOT=$(PATH="$MIN_PATH" /bin/sh -c '. "$1/CONTROL/lib.sh" && get_configured_cpu_governor "$2"' _ "$REPO_ROOT" "$CFG_VALID")
[ "$GOT" = "schedutil" ] || fail "Expected schedutil, got '$GOT'"

GOT=$(PATH="$MIN_PATH" /bin/sh -c '. "$1/CONTROL/lib.sh" && get_configured_cpu_governor "$2"' _ "$REPO_ROOT" "$CFG_LEGACY")
[ "$GOT" = "performance" ] || fail "Legacy config without cpuGovernor must default to performance, got '$GOT'"

GOT=$(PATH="$MIN_PATH" /bin/sh -c '. "$1/CONTROL/lib.sh" && get_configured_cpu_governor "$2"' _ "$REPO_ROOT" "$TMP_DIR/missing.conf")
[ "$GOT" = "performance" ] || fail "Missing config must default to performance, got '$GOT'"

GOT=$(PATH="$MIN_PATH" /bin/sh -c '. "$1/CONTROL/lib.sh" && get_configured_cpu_governor "$2"' _ "$REPO_ROOT" "$CFG_INVALID")
[ "$GOT" = "performance" ] || fail "Invalid cpuGovernor in config must fall back to performance, got '$GOT'"

# ---------------------------------------------------------------------------
# 3. is_cpu_governor_available & apply_cpu_governor_value
# ---------------------------------------------------------------------------
echo "Test 3: is_cpu_governor_available and apply_cpu_governor_value against mock sysfs..."
MOCK_CPU="$TMP_DIR/sys_cpu"
mkdir -p "$MOCK_CPU/cpu0/cpufreq" "$MOCK_CPU/cpu1/cpufreq"
printf 'performance schedutil\n' > "$MOCK_CPU/cpu0/cpufreq/scaling_available_governors"
printf 'performance\n' > "$MOCK_CPU/cpu0/cpufreq/scaling_governor"
printf 'performance\n' > "$MOCK_CPU/cpu1/cpufreq/scaling_governor"

CPU_SYS_DIR="$MOCK_CPU" /bin/sh -c '
    . "$1/CONTROL/lib.sh"
    is_cpu_governor_available schedutil || exit 1
    is_cpu_governor_available performance || exit 1
    if is_cpu_governor_available conservative; then exit 1; fi
    apply_cpu_governor_value schedutil || exit 1
' _ "$REPO_ROOT"

[ "$(cat "$MOCK_CPU/cpu0/cpufreq/scaling_governor")" = "schedutil" ] || fail "cpu0 governor not updated to schedutil"
[ "$(cat "$MOCK_CPU/cpu1/cpufreq/scaling_governor")" = "schedutil" ] || fail "cpu1 governor not updated to schedutil"

# Unavailable governor must fail and leave files untouched
if CPU_SYS_DIR="$MOCK_CPU" /bin/sh -c '. "$1/CONTROL/lib.sh" && apply_cpu_governor_value conservative' _ "$REPO_ROOT" 2>/dev/null; then
    fail "apply_cpu_governor_value must reject governor missing from scaling_available_governors"
fi
[ "$(cat "$MOCK_CPU/cpu0/cpufreq/scaling_governor")" = "schedutil" ] || fail "cpu0 governor modified after rejected apply"

# Missing cpufreq dir must fail cleanly
if CPU_SYS_DIR="$TMP_DIR/no_cpufreq" /bin/sh -c '. "$1/CONTROL/lib.sh" && apply_cpu_governor_value schedutil' _ "$REPO_ROOT" 2>/dev/null; then
    fail "apply_cpu_governor_value must fail when cpufreq sysfs is absent"
fi

# ---------------------------------------------------------------------------
# 4. CONTROL/start-stop.sh start/stop CPU governor behavior (jq-free)
# ---------------------------------------------------------------------------
echo "Test 4: start-stop.sh applies configured governor on start (jq-free), skips on stop..."
BOOT_CPU="$TMP_DIR/boot_cpu"
mkdir -p "$BOOT_CPU/cpu0/cpufreq" "$BOOT_CPU/cpu1/cpufreq"
printf 'performance schedutil conservative\n' > "$BOOT_CPU/cpu0/cpufreq/scaling_available_governors"
printf 'performance\n' > "$BOOT_CPU/cpu0/cpufreq/scaling_governor"
printf 'performance\n' > "$BOOT_CPU/cpu1/cpufreq/scaling_governor"

BOOT_ETC="$TMP_DIR/boot_etc"
mkdir -p "$BOOT_ETC"
printf '{"targetVolume":"","selectedApps":[],"enableSysctlTuning":false,"cpuGovernor":"schedutil"}\n' > "$BOOT_ETC/mountfix.conf"
: > "$BOOT_ETC/mounts.list"
BOOT_LOG="$TMP_DIR/boot.log"

PATH="$MIN_PATH" \
MOUNTFIX_LIB_SH="$REPO_ROOT/CONTROL/lib.sh" \
CONFIG_FILE="$BOOT_ETC/mountfix.conf" \
MOUNTS_LIST_FILE="$BOOT_ETC/mounts.list" \
MOUNTFIX_LOG_FILE="$BOOT_LOG" \
ADM_SYSLOG_BIN="/nonexistent" \
PROC_MOUNTS="$TMP_DIR/empty_mounts" \
CPU_SYS_DIR="$BOOT_CPU" \
sh "$REPO_ROOT/CONTROL/start-stop.sh" start >/dev/null

[ "$(cat "$BOOT_CPU/cpu0/cpufreq/scaling_governor")" = "schedutil" ] || fail "start-stop.sh start did not apply schedutil to cpu0"
[ "$(cat "$BOOT_CPU/cpu1/cpufreq/scaling_governor")" = "schedutil" ] || fail "start-stop.sh start did not apply schedutil to cpu1"
grep -q "Applying CPU governor: performance -> schedutil" "$BOOT_LOG" || fail "start log must record previous -> target governor: $(cat "$BOOT_LOG")"

# Stop must NOT touch scaling_governor
PATH="$MIN_PATH" \
MOUNTFIX_LIB_SH="$REPO_ROOT/CONTROL/lib.sh" \
CONFIG_FILE="$BOOT_ETC/mountfix.conf" \
MOUNTS_LIST_FILE="$BOOT_ETC/mounts.list" \
MOUNTFIX_LOG_FILE="$BOOT_LOG" \
ADM_SYSLOG_BIN="/nonexistent" \
PROC_MOUNTS="$TMP_DIR/empty_mounts" \
CPU_SYS_DIR="$BOOT_CPU" \
sh "$REPO_ROOT/CONTROL/start-stop.sh" stop >/dev/null

[ "$(cat "$BOOT_CPU/cpu0/cpufreq/scaling_governor")" = "schedutil" ] || fail "start-stop.sh stop must not alter scaling_governor"

# Unsupported governor on host logs warning and still exits 0 (does not block boot)
printf 'performance\n' > "$BOOT_CPU/cpu0/cpufreq/scaling_available_governors"
printf 'performance\n' > "$BOOT_CPU/cpu0/cpufreq/scaling_governor"
BOOT_LOG2="$TMP_DIR/boot2.log"
PATH="$MIN_PATH" \
MOUNTFIX_LIB_SH="$REPO_ROOT/CONTROL/lib.sh" \
CONFIG_FILE="$BOOT_ETC/mountfix.conf" \
MOUNTS_LIST_FILE="$BOOT_ETC/mounts.list" \
MOUNTFIX_LOG_FILE="$BOOT_LOG2" \
ADM_SYSLOG_BIN="/nonexistent" \
PROC_MOUNTS="$TMP_DIR/empty_mounts" \
CPU_SYS_DIR="$BOOT_CPU" \
sh "$REPO_ROOT/CONTROL/start-stop.sh" start >/dev/null 2>&1

grep -q "not available" "$BOOT_LOG2" || fail "Expected warning when configured governor is unavailable: $(cat "$BOOT_LOG2")"

echo "ALL TWEAKS PART 1 TESTS PASSED!"
