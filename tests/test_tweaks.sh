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

# ---------------------------------------------------------------------------
# 5. Cross-tab config preservation & validation in save_mountfix_config
# ---------------------------------------------------------------------------
echo "Test 5: save_mountfix_config preserves tweak keys when omitted and rejects invalid cpuGovernor..."
ISO_VOL1="$TMP_DIR/iso_vol1"
ISO_ETC="$TMP_DIR/iso_etc"
mkdir -p "$ISO_VOL1/.@plugins/AppCentral/demoapp" "$ISO_ETC"
printf '{"targetVolume":"/volume2","selectedApps":[{"name":"demoapp"}],"enableSysctlTuning":true,"cpuGovernor":"schedutil"}\n' > "$ISO_ETC/mountfix.conf"

# Saving from App Relocation (omitting enableSysctlTuning and cpuGovernor) must preserve both
(
    export DIR_VOL1="$ISO_VOL1"
    export CONFIG_FILE="$ISO_ETC/mountfix.conf"
    export MF_CONFIG_DIR="$ISO_ETC"
    . "$REPO_ROOT/webman/scripts/common.sh"
    save_mountfix_config '{"targetVolume":"/volume2","selectedApps":[]}'
) || fail "save_mountfix_config failed when tweak keys omitted"

jq -e '.enableSysctlTuning == true and .cpuGovernor == "schedutil" and (.selectedApps | length == 0)' "$ISO_ETC/mountfix.conf" >/dev/null \
    || fail "save_mountfix_config clobbered tweak keys: $(cat "$ISO_ETC/mountfix.conf")"

# Invalid cpuGovernor must be rejected without modifying mountfix.conf
for bad_payload in \
    '{"targetVolume":"/volume2","selectedApps":[],"cpuGovernor":"powersave"}' \
    '{"targetVolume":"/volume2","selectedApps":[],"cpuGovernor":123}'; do
    if (
        export DIR_VOL1="$ISO_VOL1"
        export CONFIG_FILE="$ISO_ETC/mountfix.conf"
        export MF_CONFIG_DIR="$ISO_ETC"
        . "$REPO_ROOT/webman/scripts/common.sh"
        save_mountfix_config "$bad_payload" 2>/dev/null
    ); then
        fail "save_mountfix_config accepted invalid payload: $bad_payload"
    fi
done

# ---------------------------------------------------------------------------
# 6. webman/tweaks.cgi: auth, POST enforcement, GET status, POST apply
# ---------------------------------------------------------------------------
echo "Test 6: tweaks.cgi auth, GET status (supported & unsupported), and POST apply..."
MOCK_ADM_AUTH="$TMP_DIR/mock_admin.cgi"
cat > "$MOCK_ADM_AUTH" <<'EOF'
#!/bin/sh
case "${QUERY_STRING:-}" in
    *"sid=valid_admin_sid"*) printf 'Content-Type: application/json\r\n\r\n{"success": true}\n' ;;
    *) printf 'Content-Type: application/json\r\n\r\n{"success": false}\n' ;;
esac
EOF
chmod +x "$MOCK_ADM_AUTH"

CGI_CPU="$TMP_DIR/cgi_cpu"
mkdir -p "$CGI_CPU/cpu0/cpufreq" "$CGI_CPU/cpu1/cpufreq"
printf 'performance schedutil\n' > "$CGI_CPU/cpu0/cpufreq/scaling_available_governors"
printf 'performance\n' > "$CGI_CPU/cpu0/cpufreq/scaling_governor"
printf 'performance\n' > "$CGI_CPU/cpu1/cpufreq/scaling_governor"
printf '1630000\n' > "$CGI_CPU/cpu0/cpufreq/scaling_cur_freq"
printf '1720000\n' > "$CGI_CPU/cpu1/cpufreq/scaling_cur_freq"

MOCK_SWAPPINESS="$TMP_DIR/swappiness"
printf '60\n' > "$MOCK_SWAPPINESS"
MOCK_SWAPS="$TMP_DIR/swaps"
cat > "$MOCK_SWAPS" <<'EOF'
Filename				Type		Size	Used	Priority
/dev/md126                              partition	2097148	1024	-2
EOF

CGI_VOL1="$TMP_DIR/cgi_vol1"
CGI_ETC="$TMP_DIR/cgi_etc"
mkdir -p "$CGI_VOL1/.@plugins/AppCentral/docker-ce" "$CGI_ETC"
# Legacy config without cpuGovernor
printf '{"targetVolume":"/volume2","selectedApps":[{"name":"docker-ce"}],"enableSysctlTuning":false}\n' > "$CGI_ETC/mountfix.conf"

MOCK_CGI_SYSCTL_OK="$TMP_DIR/mock_cgi_sysctl_ok"
printf '#!/bin/sh\nexit 0\n' > "$MOCK_CGI_SYSCTL_OK"
chmod +x "$MOCK_CGI_SYSCTL_OK"

run_tweaks_cgi() {
    local method="$1"
    local qs="$2"
    local body="${3:-}"
    local cpu_dir="${4:-$CGI_CPU}"
    printf '%s' "$body" | \
        REQUEST_METHOD="$method" \
        QUERY_STRING="$qs" \
        ADM_AUTH_CGI="$MOCK_ADM_AUTH" \
        MOUNTFIX_WEBMAN_COMMON_SH="$REPO_ROOT/webman/scripts/common.sh" \
        MOUNTFIX_LIB_SH="$REPO_ROOT/CONTROL/lib.sh" \
        DIR_VOL1="$CGI_VOL1" \
        CONFIG_FILE="$CGI_ETC/mountfix.conf" \
        MF_CONFIG_DIR="$CGI_ETC" \
        CPU_SYS_DIR="$cpu_dir" \
        PROC_SWAPPINESS_FILE="$MOCK_SWAPPINESS" \
        PROC_SWAPS_FILE="$MOCK_SWAPS" \
        CGROUP_MEM_DIR="$TMP_DIR/no_cgroup_t6" \
        SYSCTL_BIN="$MOCK_CGI_SYSCTL_OK" \
        sh "$REPO_ROOT/webman/tweaks.cgi" | sed '1,/^\r*$/d'
}

# Auth fail-closed
OUT=$(run_tweaks_cgi GET "act=get&sid=bad_sid")
jq -e '.success == false and (.error | test("Unauthorized"))' >/dev/null <<<"$OUT" \
    || fail "tweaks.cgi must reject invalid sid: $OUT"

# POST required on apply
OUT=$(run_tweaks_cgi GET "act=apply&sid=valid_admin_sid")
jq -e '.success == false and (.error | test("POST required"))' >/dev/null <<<"$OUT" \
    || fail "tweaks.cgi?act=apply must require POST: $OUT"

# Invalid action
OUT=$(run_tweaks_cgi GET "act=bogus&sid=valid_admin_sid")
jq -e '.success == false and .error == "Invalid action"' >/dev/null <<<"$OUT" \
    || fail "tweaks.cgi must reject unknown action: $OUT"

# GET status on supported host (legacy config defaults cpuGovernor -> performance)
OUT=$(run_tweaks_cgi GET "act=get&sid=valid_admin_sid")
jq -e '
    .success == true and
    .config.cpuGovernor == "performance" and
    .config.enableSysctlTuning == false and
    .runtime.cpuFreqSupported == true and
    .runtime.activeGovernor == "performance" and
    .runtime.availableGovernors == ["performance", "schedutil"] and
    .runtime.allowedGovernors == ["performance", "schedutil", "conservative"] and
    .runtime.coreFreqsMhz == [1630, 1720] and
    .runtime.swappiness == "60" and
    .runtime.swapUsedKB == 1024 and
    .runtime.swapTotalKB == 2097148
' >/dev/null <<<"$OUT" || fail "tweaks.cgi?act=get response mismatch: $OUT"

# GET status when cpufreq is absent
OUT=$(run_tweaks_cgi GET "act=get&sid=valid_admin_sid" "" "$TMP_DIR/no_cpufreq")
jq -e '.success == true and .runtime.cpuFreqSupported == false and (.runtime.availableGovernors | length == 0) and (.runtime.coreFreqsMhz | length == 0)' >/dev/null <<<"$OUT" \
    || fail "tweaks.cgi?act=get unsupported host mismatch: $OUT"

# POST apply valid governor + sysctl: persists tweaks, preserves targetVolume & selectedApps, updates sysfs
OUT=$(run_tweaks_cgi POST "act=apply&sid=valid_admin_sid" '{"cpuGovernor":"schedutil","enableSysctlTuning":true}')
jq -e '.success == true and .config.cpuGovernor == "schedutil" and .config.enableSysctlTuning == true and .runtime.activeGovernor == "schedutil"' >/dev/null <<<"$OUT" \
    || fail "tweaks.cgi?act=apply failed: $OUT"

[ "$(cat "$CGI_CPU/cpu0/cpufreq/scaling_governor")" = "schedutil" ] || fail "tweaks.cgi apply did not write cpu0 governor"
[ "$(cat "$CGI_CPU/cpu1/cpufreq/scaling_governor")" = "schedutil" ] || fail "tweaks.cgi apply did not write cpu1 governor"
jq -e '.targetVolume == "/volume2" and .selectedApps == [{"name":"docker-ce"}] and .enableSysctlTuning == true and .cpuGovernor == "schedutil"' "$CGI_ETC/mountfix.conf" >/dev/null \
    || fail "tweaks.cgi apply clobbered App Relocation config: $(cat "$CGI_ETC/mountfix.conf")"

# POST apply unavailable governor (conservative not in scaling_available_governors) -> fails without mutating config or sysfs
OUT=$(run_tweaks_cgi POST "act=apply&sid=valid_admin_sid" '{"cpuGovernor":"conservative","enableSysctlTuning":false}')
jq -e '.success == false and (.error | test("not available"))' >/dev/null <<<"$OUT" \
    || fail "tweaks.cgi apply must reject unavailable governor: $OUT"
jq -e '.cpuGovernor == "schedutil" and .enableSysctlTuning == true' "$CGI_ETC/mountfix.conf" >/dev/null \
    || fail "Rejected tweaks.cgi apply mutated mountfix.conf"

# POST apply disallowed governor (powersave) -> fails
OUT=$(run_tweaks_cgi POST "act=apply&sid=valid_admin_sid" '{"cpuGovernor":"powersave","enableSysctlTuning":false}')
jq -e '.success == false' >/dev/null <<<"$OUT" \
    || fail "tweaks.cgi apply must reject powersave: $OUT"

# ---------------------------------------------------------------------------
# 7. validate_swappiness_mode & get_configured_swappiness_mode (jq-free)
# ---------------------------------------------------------------------------
echo "Test 7: validate_swappiness_mode and jq-free get_configured_swappiness_mode..."
/bin/sh -c '
    . "$1/CONTROL/lib.sh"
    for ok in default low_swap emergency; do
        validate_swappiness_mode "$ok" || { echo "Expected valid: $ok" >&2; exit 1; }
    done
    for bad in "" off zero EMERGENCY "emergency;id" "default
low_swap" "low_swap "; do
        if validate_swappiness_mode "$bad"; then
            echo "Expected invalid: $bad" >&2
            exit 1
        fi
    done
' _ "$REPO_ROOT"

CFG_SW_EMERG="$TMP_DIR/sw_emerg.conf"
CFG_SW_LOW="$TMP_DIR/sw_low.conf"
CFG_SW_DEF="$TMP_DIR/sw_def.conf"
CFG_SW_LEGACY_TRUE="$TMP_DIR/sw_legacy_true.conf"
CFG_SW_LEGACY_FALSE="$TMP_DIR/sw_legacy_false.conf"
CFG_SW_BAD="$TMP_DIR/sw_bad.conf"
printf '{"targetVolume":"","selectedApps":[],"enableSysctlTuning":true,"swappinessMode":"emergency"}\n' > "$CFG_SW_EMERG"
printf '{"targetVolume":"","selectedApps":[],"enableSysctlTuning":true,"swappinessMode":"low_swap"}\n' > "$CFG_SW_LOW"
printf '{"targetVolume":"","selectedApps":[],"enableSysctlTuning":false,"swappinessMode":"default"}\n' > "$CFG_SW_DEF"
printf '{"targetVolume":"","selectedApps":[],"enableSysctlTuning":true}\n' > "$CFG_SW_LEGACY_TRUE"
printf '{"targetVolume":"","selectedApps":[],"enableSysctlTuning":false}\n' > "$CFG_SW_LEGACY_FALSE"
printf '{"targetVolume":"","selectedApps":[],"enableSysctlTuning":true,"swappinessMode":"bogus"}\n' > "$CFG_SW_BAD"

GOT=$(PATH="$MIN_PATH" /bin/sh -c '. "$1/CONTROL/lib.sh" && get_configured_swappiness_mode "$2"' _ "$REPO_ROOT" "$CFG_SW_EMERG")
[ "$GOT" = "emergency" ] || fail "Expected emergency, got '$GOT'"

GOT=$(PATH="$MIN_PATH" /bin/sh -c '. "$1/CONTROL/lib.sh" && get_configured_swappiness_mode "$2"' _ "$REPO_ROOT" "$CFG_SW_LOW")
[ "$GOT" = "low_swap" ] || fail "Expected low_swap, got '$GOT'"

GOT=$(PATH="$MIN_PATH" /bin/sh -c '. "$1/CONTROL/lib.sh" && get_configured_swappiness_mode "$2"' _ "$REPO_ROOT" "$CFG_SW_DEF")
[ "$GOT" = "default" ] || fail "Expected default, got '$GOT'"

GOT=$(PATH="$MIN_PATH" /bin/sh -c '. "$1/CONTROL/lib.sh" && get_configured_swappiness_mode "$2"' _ "$REPO_ROOT" "$CFG_SW_LEGACY_TRUE")
[ "$GOT" = "low_swap" ] || fail "Legacy enableSysctlTuning=true must map to low_swap, got '$GOT'"

GOT=$(PATH="$MIN_PATH" /bin/sh -c '. "$1/CONTROL/lib.sh" && get_configured_swappiness_mode "$2"' _ "$REPO_ROOT" "$CFG_SW_LEGACY_FALSE")
[ "$GOT" = "default" ] || fail "Legacy enableSysctlTuning=false must map to default, got '$GOT'"

GOT=$(PATH="$MIN_PATH" /bin/sh -c '. "$1/CONTROL/lib.sh" && get_configured_swappiness_mode "$2"' _ "$REPO_ROOT" "$TMP_DIR/nonexistent_sw.conf")
[ "$GOT" = "default" ] || fail "Missing config must map to default, got '$GOT'"

GOT=$(PATH="$MIN_PATH" /bin/sh -c '. "$1/CONTROL/lib.sh" && get_configured_swappiness_mode "$2"' _ "$REPO_ROOT" "$CFG_SW_BAD")
[ "$GOT" = "low_swap" ] || fail "Invalid swappinessMode with enableSysctlTuning=true must fall back to low_swap, got '$GOT'"

# ---------------------------------------------------------------------------
# 8. apply_swappiness_mode_value & apply_docker_cgroup_swappiness
# ---------------------------------------------------------------------------
echo "Test 8: apply_swappiness_mode_value applies sysctl and Docker cgroup v1 swappiness..."
SW_SYSCTL_LOG="$TMP_DIR/sw_sysctl.log"
MOCK_SW_SYSCTL="$TMP_DIR/mock_sw_sysctl"
cat > "$MOCK_SW_SYSCTL" <<EOF
#!/bin/sh
echo "\$*" >> "$SW_SYSCTL_LOG"
exit 0
EOF
chmod +x "$MOCK_SW_SYSCTL"

MOCK_CGROUP="$TMP_DIR/cgroup_mem"
mkdir -p "$MOCK_CGROUP/docker/cid1" "$MOCK_CGROUP/docker/cid2"
printf '1\n' > "$MOCK_CGROUP/docker/memory.swappiness"
printf '1\n' > "$MOCK_CGROUP/docker/cid1/memory.swappiness"
printf '1\n' > "$MOCK_CGROUP/docker/cid2/memory.swappiness"

# low_swap
: > "$SW_SYSCTL_LOG"
SYSCTL_BIN="$MOCK_SW_SYSCTL" CGROUP_MEM_DIR="$MOCK_CGROUP" \
    /bin/sh -c '. "$1/CONTROL/lib.sh" && apply_swappiness_mode_value low_swap 0' _ "$REPO_ROOT"
grep -q -- "-w vm.swappiness=1" "$SW_SYSCTL_LOG" || fail "low_swap must set vm.swappiness=1"
grep -q -- "-w vm.vfs_cache_pressure=10" "$SW_SYSCTL_LOG" || fail "low_swap must set vm.vfs_cache_pressure=10"
grep -q -- "-w vm.dirty_writeback_centisecs=6000" "$SW_SYSCTL_LOG" || fail "low_swap must set dirty_writeback_centisecs=6000"
grep -q -- "-w vm.dirty_expire_centisecs=6000" "$SW_SYSCTL_LOG" || fail "low_swap must set dirty_expire_centisecs=6000"

# emergency with Docker cgroup v1
: > "$SW_SYSCTL_LOG"
SYSCTL_BIN="$MOCK_SW_SYSCTL" CGROUP_MEM_DIR="$MOCK_CGROUP" \
    /bin/sh -c '. "$1/CONTROL/lib.sh" && apply_swappiness_mode_value emergency 0' _ "$REPO_ROOT"
grep -q -- "-w vm.swappiness=0" "$SW_SYSCTL_LOG" || fail "emergency must set vm.swappiness=0"
grep -q -- "-w vm.vfs_cache_pressure=100" "$SW_SYSCTL_LOG" || fail "emergency must set vm.vfs_cache_pressure=100"
grep -q -- "-w vm.dirty_writeback_centisecs=6000" "$SW_SYSCTL_LOG" || fail "emergency must set dirty_writeback_centisecs=6000"
grep -q -- "-w vm.dirty_expire_centisecs=6000" "$SW_SYSCTL_LOG" || fail "emergency must set dirty_expire_centisecs=6000"
[ "$(cat "$MOCK_CGROUP/docker/memory.swappiness")" = "0" ] || fail "docker root cgroup swappiness not set to 0"
[ "$(cat "$MOCK_CGROUP/docker/cid1/memory.swappiness")" = "0" ] || fail "docker cid1 cgroup swappiness not set to 0"
[ "$(cat "$MOCK_CGROUP/docker/cid2/memory.swappiness")" = "0" ] || fail "docker cid2 cgroup swappiness not set to 0"

# emergency when Docker cgroup dir is absent must still succeed
: > "$SW_SYSCTL_LOG"
SYSCTL_BIN="$MOCK_SW_SYSCTL" CGROUP_MEM_DIR="$TMP_DIR/no_cgroup" \
    /bin/sh -c '. "$1/CONTROL/lib.sh" && apply_swappiness_mode_value emergency 0' _ "$REPO_ROOT" \
    || fail "emergency must succeed when Docker cgroup v1 dir is absent"

# default with restore=0 is a no-op
: > "$SW_SYSCTL_LOG"
SYSCTL_BIN="$MOCK_SW_SYSCTL" CGROUP_MEM_DIR="$MOCK_CGROUP" \
    /bin/sh -c '. "$1/CONTROL/lib.sh" && apply_swappiness_mode_value default 0' _ "$REPO_ROOT"
[ ! -s "$SW_SYSCTL_LOG" ] || fail "default with restore=0 must not invoke sysctl"

# default with restore=1 restores ADM defaults (60/100/500/3000 + docker cgroup 60)
: > "$SW_SYSCTL_LOG"
SYSCTL_BIN="$MOCK_SW_SYSCTL" CGROUP_MEM_DIR="$MOCK_CGROUP" \
    /bin/sh -c '. "$1/CONTROL/lib.sh" && apply_swappiness_mode_value default 1' _ "$REPO_ROOT"
grep -q -- "-w vm.swappiness=60" "$SW_SYSCTL_LOG" || fail "default restore must set vm.swappiness=60"
grep -q -- "-w vm.vfs_cache_pressure=100" "$SW_SYSCTL_LOG" || fail "default restore must set vm.vfs_cache_pressure=100"
grep -q -- "-w vm.dirty_writeback_centisecs=500" "$SW_SYSCTL_LOG" || fail "default restore must set dirty_writeback_centisecs=500"
grep -q -- "-w vm.dirty_expire_centisecs=3000" "$SW_SYSCTL_LOG" || fail "default restore must set dirty_expire_centisecs=3000"
[ "$(cat "$MOCK_CGROUP/docker/memory.swappiness")" = "60" ] || fail "default restore must set docker cgroup swappiness to 60"
[ "$(cat "$MOCK_CGROUP/docker/cid1/memory.swappiness")" = "60" ] || fail "default restore must set docker cid1 swappiness to 60"

# ---------------------------------------------------------------------------
# 9. save_mountfix_config & tweaks.cgi swappinessMode persistence, live apply, telemetry
# ---------------------------------------------------------------------------
echo "Test 9: save_mountfix_config and tweaks.cgi swappinessMode persistence, live apply, and telemetry..."
SW_ISO_VOL1="$TMP_DIR/sw_iso_vol1"
SW_ISO_ETC="$TMP_DIR/sw_iso_etc"
mkdir -p "$SW_ISO_VOL1/.@plugins/AppCentral/demoapp" "$SW_ISO_ETC"
printf '{"targetVolume":"/volume2","selectedApps":[{"name":"demoapp"}],"enableSysctlTuning":true,"swappinessMode":"emergency","cpuGovernor":"schedutil"}\n' > "$SW_ISO_ETC/mountfix.conf"

# Saving from App Relocation (omitting swappinessMode) must preserve it
(
    export DIR_VOL1="$SW_ISO_VOL1"
    export CONFIG_FILE="$SW_ISO_ETC/mountfix.conf"
    export MF_CONFIG_DIR="$SW_ISO_ETC"
    . "$REPO_ROOT/webman/scripts/common.sh"
    save_mountfix_config '{"targetVolume":"/volume2","selectedApps":[]}'
) || fail "save_mountfix_config failed when swappinessMode omitted"

jq -e '.swappinessMode == "emergency" and .enableSysctlTuning == true and .cpuGovernor == "schedutil"' "$SW_ISO_ETC/mountfix.conf" >/dev/null \
    || fail "save_mountfix_config clobbered swappinessMode: $(cat "$SW_ISO_ETC/mountfix.conf")"

# Invalid swappinessMode must be rejected without modifying mountfix.conf
for bad_sw_payload in \
    '{"targetVolume":"/volume2","selectedApps":[],"swappinessMode":"zero"}' \
    '{"targetVolume":"/volume2","selectedApps":[],"swappinessMode":123}'; do
    if (
        export DIR_VOL1="$SW_ISO_VOL1"
        export CONFIG_FILE="$SW_ISO_ETC/mountfix.conf"
        export MF_CONFIG_DIR="$SW_ISO_ETC"
        . "$REPO_ROOT/webman/scripts/common.sh"
        save_mountfix_config "$bad_sw_payload" 2>/dev/null
    ); then
        fail "save_mountfix_config accepted invalid swappinessMode: $bad_sw_payload"
    fi
done

MOCK_VFS_PRESSURE="$TMP_DIR/vfs_cache_pressure"
printf '100\n' > "$MOCK_VFS_PRESSURE"
CGI_CGROUP="$TMP_DIR/cgi_cgroup"
mkdir -p "$CGI_CGROUP/docker/c1" "$CGI_CGROUP/docker/c2"
printf '0\n' > "$CGI_CGROUP/docker/memory.swappiness"
printf '0\n' > "$CGI_CGROUP/docker/c1/memory.swappiness"
printf '1\n' > "$CGI_CGROUP/docker/c2/memory.swappiness"

CGI_SYSCTL_LOG="$TMP_DIR/cgi_sysctl.log"
MOCK_CGI_SYSCTL="$TMP_DIR/mock_cgi_sysctl"
cat > "$MOCK_CGI_SYSCTL" <<EOF
#!/bin/sh
echo "\$*" >> "$CGI_SYSCTL_LOG"
exit 0
EOF
chmod +x "$MOCK_CGI_SYSCTL"

SW_CGI_ETC="$TMP_DIR/sw_cgi_etc"
mkdir -p "$SW_CGI_ETC"
# Legacy config with enableSysctlTuning=true and no swappinessMode
printf '{"targetVolume":"/volume2","selectedApps":[{"name":"docker-ce"}],"enableSysctlTuning":true,"cpuGovernor":"performance"}\n' > "$SW_CGI_ETC/mountfix.conf"

run_sw_tweaks_cgi() {
    local method="$1"
    local qs="$2"
    local body="${3:-}"
    printf '%s' "$body" | \
        REQUEST_METHOD="$method" \
        QUERY_STRING="$qs" \
        ADM_AUTH_CGI="$MOCK_ADM_AUTH" \
        MOUNTFIX_WEBMAN_COMMON_SH="$REPO_ROOT/webman/scripts/common.sh" \
        MOUNTFIX_LIB_SH="$REPO_ROOT/CONTROL/lib.sh" \
        DIR_VOL1="$CGI_VOL1" \
        CONFIG_FILE="$SW_CGI_ETC/mountfix.conf" \
        MF_CONFIG_DIR="$SW_CGI_ETC" \
        CPU_SYS_DIR="$CGI_CPU" \
        PROC_SWAPPINESS_FILE="$MOCK_SWAPPINESS" \
        PROC_VFS_CACHE_PRESSURE_FILE="$MOCK_VFS_PRESSURE" \
        PROC_SWAPS_FILE="$MOCK_SWAPS" \
        CGROUP_MEM_DIR="$CGI_CGROUP" \
        SYSCTL_BIN="$MOCK_CGI_SYSCTL" \
        sh "$REPO_ROOT/webman/tweaks.cgi" | sed '1,/^\r*$/d'
}

# GET resolves legacy enableSysctlTuning=true -> low_swap and returns vfsCachePressure + Docker cgroup counts
OUT=$(run_sw_tweaks_cgi GET "act=get&sid=valid_admin_sid")
jq -e '
    .success == true and
    .config.swappinessMode == "low_swap" and
    .config.enableSysctlTuning == true and
    .runtime.vfsCachePressure == "100" and
    .runtime.dockerCgroupCount == 3 and
    .runtime.dockerCgroupZeroCount == 2
' >/dev/null <<<"$OUT" || fail "tweaks.cgi?act=get swappiness/telemetry mismatch: $OUT"

# POST apply emergency: persists swappinessMode=emergency & enableSysctlTuning=true, applies sysctl + Docker cgroups=0
: > "$CGI_SYSCTL_LOG"
OUT=$(run_sw_tweaks_cgi POST "act=apply&sid=valid_admin_sid" '{"cpuGovernor":"schedutil","swappinessMode":"emergency"}')
jq -e '
    .success == true and
    .config.swappinessMode == "emergency" and
    .config.enableSysctlTuning == true and
    .runtime.dockerCgroupCount == 3 and
    .runtime.dockerCgroupZeroCount == 3
' >/dev/null <<<"$OUT" || fail "tweaks.cgi?act=apply emergency failed: $OUT"
grep -q -- "-w vm.swappiness=0" "$CGI_SYSCTL_LOG" || fail "apply emergency must set vm.swappiness=0"
grep -q -- "-w vm.vfs_cache_pressure=100" "$CGI_SYSCTL_LOG" || fail "apply emergency must set vm.vfs_cache_pressure=100"
[ "$(cat "$CGI_CGROUP/docker/c2/memory.swappiness")" = "0" ] || fail "apply emergency must sync docker c2 to 0"
jq -e '.targetVolume == "/volume2" and .selectedApps == [{"name":"docker-ce"}] and .swappinessMode == "emergency" and .enableSysctlTuning == true' "$SW_CGI_ETC/mountfix.conf" >/dev/null \
    || fail "apply emergency clobbered config: $(cat "$SW_CGI_ETC/mountfix.conf")"

# POST apply transitioning emergency -> default restores ADM defaults
: > "$CGI_SYSCTL_LOG"
OUT=$(run_sw_tweaks_cgi POST "act=apply&sid=valid_admin_sid" '{"cpuGovernor":"schedutil","swappinessMode":"default"}')
jq -e '.success == true and .config.swappinessMode == "default" and .config.enableSysctlTuning == false' >/dev/null <<<"$OUT" \
    || fail "tweaks.cgi?act=apply default transition failed: $OUT"
grep -q -- "-w vm.swappiness=60" "$CGI_SYSCTL_LOG" || fail "transition to default must restore vm.swappiness=60"
[ "$(cat "$CGI_CGROUP/docker/c2/memory.swappiness")" = "60" ] || fail "transition to default must restore docker c2 to 60"

# POST apply staying in default -> default (changing only cpuGovernor) must NOT invoke sysctl
: > "$CGI_SYSCTL_LOG"
OUT=$(run_sw_tweaks_cgi POST "act=apply&sid=valid_admin_sid" '{"cpuGovernor":"performance","swappinessMode":"default"}')
jq -e '.success == true and .config.cpuGovernor == "performance" and .config.swappinessMode == "default"' >/dev/null <<<"$OUT" \
    || fail "tweaks.cgi?act=apply default->default failed: $OUT"
[ ! -s "$CGI_SYSCTL_LOG" ] || fail "default->default apply must not invoke sysctl: $(cat "$CGI_SYSCTL_LOG")"

# POST apply invalid swappinessMode rejected without mutating config or calling sysctl
: > "$CGI_SYSCTL_LOG"
OUT=$(run_sw_tweaks_cgi POST "act=apply&sid=valid_admin_sid" '{"cpuGovernor":"performance","swappinessMode":"zero"}')
jq -e '.success == false' >/dev/null <<<"$OUT" || fail "invalid swappinessMode must be rejected: $OUT"
[ ! -s "$CGI_SYSCTL_LOG" ] || fail "rejected apply must not invoke sysctl"

# POST apply transitioning emergency -> low_swap updates Docker cgroups from 0 -> 1
OUT=$(run_sw_tweaks_cgi POST "act=apply&sid=valid_admin_sid" '{"cpuGovernor":"schedutil","swappinessMode":"emergency"}')
jq -e '.success == true and .runtime.dockerCgroupZeroCount == 3' >/dev/null <<<"$OUT" \
    || fail "re-applying emergency before low_swap transition failed: $OUT"
OUT=$(run_sw_tweaks_cgi POST "act=apply&sid=valid_admin_sid" '{"cpuGovernor":"schedutil","swappinessMode":"low_swap"}')
jq -e '.success == true and .config.swappinessMode == "low_swap" and .runtime.dockerCgroupZeroCount == 0' >/dev/null <<<"$OUT" \
    || fail "transition emergency->low_swap must sync docker cgroups to 1: $OUT"
[ "$(cat "$CGI_CGROUP/docker/c2/memory.swappiness")" = "1" ] || fail "transition emergency->low_swap must set docker c2 to 1"

# Failing sysctl binary must propagate error from apply_swappiness_mode_value and tweaks.cgi
FAIL_SYSCTL="$TMP_DIR/fail_sysctl"
printf '#!/bin/sh\nexit 1\n' > "$FAIL_SYSCTL"
chmod +x "$FAIL_SYSCTL"
if SYSCTL_BIN="$FAIL_SYSCTL" CGROUP_MEM_DIR="$CGI_CGROUP" \
    /bin/sh -c '. "$1/CONTROL/lib.sh" && apply_swappiness_mode_value emergency 0' _ "$REPO_ROOT" 2>/dev/null; then
    fail "apply_swappiness_mode_value must fail when sysctl exits non-zero"
fi
OUT=$(printf '%s' '{"cpuGovernor":"schedutil","swappinessMode":"emergency"}' | \
    REQUEST_METHOD=POST QUERY_STRING="act=apply&sid=valid_admin_sid" \
    ADM_AUTH_CGI="$MOCK_ADM_AUTH" \
    MOUNTFIX_WEBMAN_COMMON_SH="$REPO_ROOT/webman/scripts/common.sh" \
    MOUNTFIX_LIB_SH="$REPO_ROOT/CONTROL/lib.sh" \
    DIR_VOL1="$CGI_VOL1" CONFIG_FILE="$SW_CGI_ETC/mountfix.conf" MF_CONFIG_DIR="$SW_CGI_ETC" \
    CPU_SYS_DIR="$CGI_CPU" PROC_SWAPPINESS_FILE="$MOCK_SWAPPINESS" \
    PROC_VFS_CACHE_PRESSURE_FILE="$MOCK_VFS_PRESSURE" PROC_SWAPS_FILE="$MOCK_SWAPS" \
    CGROUP_MEM_DIR="$CGI_CGROUP" SYSCTL_BIN="$FAIL_SYSCTL" \
    sh "$REPO_ROOT/webman/tweaks.cgi" | sed '1,/^\r*$/d')
jq -e '.success == false and (.error | test("swappiness"))' >/dev/null <<<"$OUT" \
    || fail "tweaks.cgi apply must report error when sysctl fails: $OUT"

echo "ALL TWEAKS TESTS PASSED!"
