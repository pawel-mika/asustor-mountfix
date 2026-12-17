#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

# 1. Syntax check lifecycle hooks
sh -n "$REPO_ROOT/CONTROL/pre-install.sh"
sh -n "$REPO_ROOT/CONTROL/pre-uninstall.sh"
sh -n "$REPO_ROOT/CONTROL/post-install.sh"

# 2. Default etc/mountfix.conf has no pre-selected apps or target volume and sysctl tuning off (F10, F11)
echo "Test 1: Default etc/mountfix.conf is clean..."
jq -e '.targetVolume == "" and (.selectedApps | type == "array" and length == 0) and .enableSysctlTuning == false' "$REPO_ROOT/etc/mountfix.conf" >/dev/null \
    || fail "etc/mountfix.conf must ship with empty targetVolume, empty selectedApps, and enableSysctlTuning=false"

# 3. pre-install.sh adds Entware bin dir to PATH and checks jq/bash/rsync independently (F15)
echo "Test 2: pre-install.sh finds opkg in ENTWARE_BIN_DIRS and installs only missing tools..."
MOCK_SYS="$TMP_DIR/sysbin"
MOCK_ENTWARE="$TMP_DIR/entware/opt/bin"
OPKG_LOG="$TMP_DIR/opkg.log"
mkdir -p "$MOCK_SYS" "$MOCK_ENTWARE"

# Provide jq in MOCK_SYS, but omit bash and rsync -> both bash and rsync must be installed
cat > "$MOCK_SYS/jq" <<'EOF'
#!/bin/sh
exit 0
EOF
chmod +x "$MOCK_SYS/jq"

cat > "$MOCK_ENTWARE/opkg" <<EOF
#!/bin/sh
echo "\$*" >> "$OPKG_LOG"
exit 0
EOF
chmod +x "$MOCK_ENTWARE/opkg"

PATH="$MOCK_SYS" ENTWARE_BIN_DIRS="$MOCK_ENTWARE" APKG_PKG_STATUS=install \
    /bin/sh "$REPO_ROOT/CONTROL/pre-install.sh"

EXPECTED_OPKG=$'update\ninstall bash\ninstall rsync'
ACTUAL_OPKG="$(cat "$OPKG_LOG")"
[ "$ACTUAL_OPKG" = "$EXPECTED_OPKG" ] || fail "Unexpected opkg calls: got '$ACTUAL_OPKG', expected '$EXPECTED_OPKG'"

# 4. pre-install.sh skips opkg entirely when jq, bash, and rsync all exist
echo "Test 3: pre-install.sh skips opkg when all required tools exist..."
: > "$OPKG_LOG"
for t in bash rsync; do
    printf '#!/bin/sh\nexit 0\n' > "$MOCK_ENTWARE/$t"
    chmod +x "$MOCK_ENTWARE/$t"
done
PATH="$MOCK_SYS" ENTWARE_BIN_DIRS="$MOCK_ENTWARE" APKG_PKG_STATUS=install \
    /bin/sh "$REPO_ROOT/CONTROL/pre-install.sh"
[ ! -s "$OPKG_LOG" ] || fail "opkg should not run when jq, bash, and rsync are already available"

# 5. pre-install.sh fails cleanly if tools are missing and opkg is unavailable
echo "Test 4: pre-install.sh fails cleanly when tools and opkg are missing..."
EMPTY_BIN="$TMP_DIR/emptybin"
mkdir -p "$EMPTY_BIN"
if PATH="$EMPTY_BIN" ENTWARE_BIN_DIRS="$EMPTY_BIN" APKG_PKG_STATUS=install \
    /bin/sh "$REPO_ROOT/CONTROL/pre-install.sh" >/dev/null 2>&1; then
    fail "pre-install.sh should exit non-zero when required tools and opkg are missing"
fi

# 6. pre-uninstall.sh blocks uninstall when AppCentral bind mounts are active (F10)
echo "Test 5: pre-uninstall.sh blocks uninstall while bind mounts are active..."
FAKE_MOUNTS="$TMP_DIR/mounts_active"
cat > "$FAKE_MOUNTS" <<'EOF'
/dev/md1 /volume1 ext4 rw,relatime 0 0
/dev/md2 /volume1/.@plugins/AppCentral/docker-ce ext4 rw,relatime 0 0
/dev/md2 /volume1/.@plugins/AppCentral/entware ext4 rw,relatime 0 0
/dev/md2 /volume1/.@plugins/AppCentral/docker-ce/docker_lib ext4 rw,relatime 0 0
EOF

OUT_ERR="$TMP_DIR/uninstall.err"
if MOUNTFIX_LIB_SH="$REPO_ROOT/CONTROL/lib.sh" PROC_MOUNTS="$FAKE_MOUNTS" ADM_SYSLOG_BIN=/nonexistent APKG_PKG_STATUS=uninstall \
    /bin/sh "$REPO_ROOT/CONTROL/pre-uninstall.sh" 2>"$OUT_ERR"; then
    fail "pre-uninstall.sh must fail on uninstall when AppCentral bind mounts are active"
fi
grep -q "docker-ce" "$OUT_ERR" || fail "pre-uninstall.sh error must list docker-ce"
grep -q "entware" "$OUT_ERR" || fail "pre-uninstall.sh error must list entware"

# 6b. pre-uninstall.sh MUST allow upgrades (APKG_PKG_STATUS=upgrade) even while bind mounts are active
echo "Test 5b: pre-uninstall.sh allows upgrade while bind mounts are active..."
MOUNTFIX_LIB_SH="$REPO_ROOT/CONTROL/lib.sh" PROC_MOUNTS="$FAKE_MOUNTS" ADM_SYSLOG_BIN=/nonexistent APKG_PKG_STATUS=upgrade \
    /bin/sh "$REPO_ROOT/CONTROL/pre-uninstall.sh" || fail "pre-uninstall.sh must NOT block package upgrades"

# 7. pre-uninstall.sh succeeds when no AppCentral bind mounts are active
echo "Test 6: pre-uninstall.sh allows uninstall when no bind mounts are active..."
FAKE_MOUNTS_CLEAN="$TMP_DIR/mounts_clean"
cat > "$FAKE_MOUNTS_CLEAN" <<'EOF'
/dev/md1 /volume1 ext4 rw,relatime 0 0
/dev/md2 /volume2 ext4 rw,relatime 0 0
EOF

MOUNTFIX_LIB_SH="$REPO_ROOT/CONTROL/lib.sh" PROC_MOUNTS="$FAKE_MOUNTS_CLEAN" ADM_SYSLOG_BIN=/nonexistent \
    /bin/sh "$REPO_ROOT/CONTROL/pre-uninstall.sh"

# 8. F11: sysctl tuning is opt-in (off by default, runs + logs previous values when enabled, jq-free)
echo "Test 7: start-stop.sh applies sysctl tuning only when enableSysctlTuning=true..."
SYSCTL_LOG="$TMP_DIR/sysctl.log"
MOCK_SYSCTL="$TMP_DIR/mock_sysctl"
cat > "$MOCK_SYSCTL" <<EOF
#!/bin/sh
if [ "\$1" = "-n" ]; then
    echo "60"
    exit 0
fi
echo "\$*" >> "$SYSCTL_LOG"
exit 0
EOF
chmod +x "$MOCK_SYSCTL"

CFG_DIR="$TMP_DIR/cfg"
mkdir -p "$CFG_DIR"
: > "$CFG_DIR/mounts.list"
cat > "$CFG_DIR/mountfix.conf" <<'EOF'
{"targetVolume": "", "selectedApps": [], "enableSysctlTuning": false}
EOF

START_LOG="$TMP_DIR/start.log"
MOUNTFIX_LIB_SH="$REPO_ROOT/CONTROL/lib.sh" \
CONFIG_FILE="$CFG_DIR/mountfix.conf" \
MOUNTS_LIST_FILE="$CFG_DIR/mounts.list" \
MOUNTFIX_LOG_FILE="$START_LOG" \
ADM_SYSLOG_BIN=/nonexistent \
SYSCTL_BIN="$MOCK_SYSCTL" \
    /bin/sh "$REPO_ROOT/CONTROL/start-stop.sh" start >/dev/null

[ ! -s "$SYSCTL_LOG" ] || fail "sysctl must NOT be invoked when enableSysctlTuning is false"
grep -q "Sysctl tuning disabled" "$START_LOG" || fail "start log should note sysctl tuning disabled"

cat > "$CFG_DIR/mountfix.conf" <<'EOF'
{"targetVolume": "", "selectedApps": [], "enableSysctlTuning": true}
EOF
: > "$SYSCTL_LOG"
: > "$START_LOG"

MOUNTFIX_LIB_SH="$REPO_ROOT/CONTROL/lib.sh" \
CONFIG_FILE="$CFG_DIR/mountfix.conf" \
MOUNTS_LIST_FILE="$CFG_DIR/mounts.list" \
MOUNTFIX_LOG_FILE="$START_LOG" \
ADM_SYSLOG_BIN=/nonexistent \
SYSCTL_BIN="$MOCK_SYSCTL" \
    /bin/sh "$REPO_ROOT/CONTROL/start-stop.sh" start >/dev/null

grep -q -- "-w vm.swappiness=1" "$SYSCTL_LOG" || fail "sysctl must apply vm.swappiness=1 when enabled"
grep -q -- "-w vm.dirty_writeback_centisecs=6000" "$SYSCTL_LOG" || fail "sysctl must apply dirty_writeback_centisecs when enabled"
grep -q "previous: swappiness=60" "$START_LOG" || fail "start log must record previous sysctl values"

# 9. F11: save_mountfix_config validates/persists enableSysctlTuning and update_mountfix_app_config preserves it
echo "Test 8: save_mountfix_config persists enableSysctlTuning and rejects non-boolean..."
VOL1_FAKE="$TMP_DIR/vol1"
mkdir -p "$VOL1_FAKE/.@plugins/AppCentral/demoapp"

DIR_VOL1="$VOL1_FAKE" MF_CONFIG_DIR="$CFG_DIR" CONFIG_FILE="$CFG_DIR/mountfix.conf" \
    /bin/sh -c '. "$1/webman/scripts/common.sh" && save_mountfix_config "{\"targetVolume\":\"/volume2\",\"selectedApps\":[{\"name\":\"demoapp\"}],\"enableSysctlTuning\":true}"' _ "$REPO_ROOT"
jq -e '.enableSysctlTuning == true' "$CFG_DIR/mountfix.conf" >/dev/null || fail "enableSysctlTuning=true not persisted"

if DIR_VOL1="$VOL1_FAKE" MF_CONFIG_DIR="$CFG_DIR" CONFIG_FILE="$CFG_DIR/mountfix.conf" \
    /bin/sh -c '. "$1/webman/scripts/common.sh" && save_mountfix_config "{\"targetVolume\":\"/volume2\",\"selectedApps\":[],\"enableSysctlTuning\":\"yes\"}"' _ "$REPO_ROOT" 2>/dev/null; then
    fail "save_mountfix_config must reject non-boolean enableSysctlTuning"
fi

DIR_VOL1="$VOL1_FAKE" MF_CONFIG_DIR="$CFG_DIR" CONFIG_FILE="$CFG_DIR/mountfix.conf" \
    /bin/sh -c '. "$1/webman/scripts/common.sh" && update_mountfix_app_config "/volume2" "demoapp" "remove"' _ "$REPO_ROOT"
jq -e '.enableSysctlTuning == true and (.selectedApps | length == 0)' "$CFG_DIR/mountfix.conf" >/dev/null \
    || fail "update_mountfix_app_config must preserve enableSysctlTuning"

# 10. start-stop.sh stop and pre-install.sh upgrade stop an active diskwatch worker cleanly
echo "Test 9: start-stop.sh stop and pre-install.sh upgrade stop active diskwatch worker..."
for mode in stop upgrade; do
    DW_LOCK="$TMP_DIR/dw_${mode}.lock"
    DW_STATE="$TMP_DIR/dw_${mode}.state"
    DW_STATUS="$TMP_DIR/dw_${mode}.status.json"
    mkdir -p "$DW_LOCK" "$DW_STATE"
    sleep 30 &
    FAKE_WPID=$!
    printf '%s\n' "$FAKE_WPID" > "$DW_LOCK/pid"
    printf '{"state":"running","elapsed":10,"duration":60}\n' > "$DW_STATUS"

    if [ "$mode" = "stop" ]; then
        MOUNTFIX_LIB_SH="$REPO_ROOT/CONTROL/lib.sh" \
        MOUNTFIX_DISKWATCH_SH="$REPO_ROOT/webman/scripts/diskwatch.sh" \
        DISKWATCH_LOCK_DIR="$DW_LOCK" \
        DISKWATCH_STATE_DIR="$DW_STATE" \
        DISKWATCH_STATUS_FILE="$DW_STATUS" \
        CONFIG_FILE="$CFG_DIR/mountfix.conf" \
        MOUNTS_LIST_FILE="$CFG_DIR/mounts.list" \
        PROC_MOUNTS="$FAKE_MOUNTS_CLEAN" \
        MOUNTFIX_LOG_FILE="$START_LOG" \
        ADM_SYSLOG_BIN=/nonexistent \
            /bin/sh "$REPO_ROOT/CONTROL/start-stop.sh" stop >/dev/null
    else
        PKG_DIR="$TMP_DIR/pkg_${mode}"
        PKG_TMP="$TMP_DIR/pkgtmp_${mode}"
        mkdir -p "$PKG_DIR/etc" "$PKG_TMP"
        APKG_PKG_STATUS=upgrade \
        APKG_PKG_DIR="$PKG_DIR" \
        APKG_TEMP_DIR="$PKG_TMP" \
        MOUNTFIX_DISKWATCH_SH="$REPO_ROOT/webman/scripts/diskwatch.sh" \
        DISKWATCH_LOCK_DIR="$DW_LOCK" \
        DISKWATCH_STATE_DIR="$DW_STATE" \
        DISKWATCH_STATUS_FILE="$DW_STATUS" \
            /bin/sh "$REPO_ROOT/CONTROL/pre-install.sh" >/dev/null
    fi

    ! kill -0 "$FAKE_WPID" 2>/dev/null || fail "$mode must terminate active diskwatch worker"
    [ ! -d "$DW_LOCK" ] || fail "$mode must remove diskwatch lock dir"
    jq -e '.state == "stopped"' "$DW_STATUS" >/dev/null || fail "$mode must mark running diskwatch status as stopped"
done

# 11. ZRAM swap lifecycle on start, manual stop, and shutdown skip
echo "Test 10: start-stop.sh ZRAM start, unsupported warning, manual stop, and REBOOT skip..."
ZRAM_LC_DIR="$TMP_DIR/zram_lifecycle"
mkdir -p "$ZRAM_LC_DIR/bin" "$ZRAM_LC_DIR/sys_block" "$ZRAM_LC_DIR/modules" "$ZRAM_LC_DIR/etc"
touch "$ZRAM_LC_DIR/modules/zram.ko"
: > "$ZRAM_LC_DIR/etc/mounts.list"
ZRAM_LC_LOG="$ZRAM_LC_DIR/start-stop.log"
ZRAM_CALLS="$ZRAM_LC_DIR/calls.log"

cat > "$ZRAM_LC_DIR/bin/insmod" <<EOF
#!/bin/sh
echo "insmod \$*" >> "$ZRAM_CALLS"
mkdir -p "$ZRAM_LC_DIR/sys_block/zram0"
: > "$ZRAM_LC_DIR/sys_block/zram0/disksize"
: > "$ZRAM_LC_DIR/sys_block/zram0/reset"
exit 0
EOF
cat > "$ZRAM_LC_DIR/bin/mkswap" <<EOF
#!/bin/sh
echo "mkswap \$*" >> "$ZRAM_CALLS"
exit 0
EOF
cat > "$ZRAM_LC_DIR/bin/swapon" <<EOF
#!/bin/sh
echo "swapon \$*" >> "$ZRAM_CALLS"
exit 0
EOF
cat > "$ZRAM_LC_DIR/bin/swapoff" <<EOF
#!/bin/sh
echo "swapoff \$*" >> "$ZRAM_CALLS"
exit 0
EOF
chmod +x "$ZRAM_LC_DIR/bin/"*

printf '{"targetVolume": "", "selectedApps": [], "enableSysctlTuning": false, "zramSwapSizeMb": 2048}\n' > "$ZRAM_LC_DIR/etc/mountfix.conf"
printf 'MemTotal:       16777216 kB\nMemAvailable:   8000000 kB\n' > "$ZRAM_LC_DIR/meminfo"
printf 'Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n' > "$ZRAM_LC_DIR/swaps"

# 10a. start with zramSwapSizeMb=2048 brings up zram0
: > "$ZRAM_CALLS"
: > "$ZRAM_LC_LOG"
MOUNTFIX_LIB_SH="$REPO_ROOT/CONTROL/lib.sh" \
CONFIG_FILE="$ZRAM_LC_DIR/etc/mountfix.conf" \
MOUNTS_LIST_FILE="$ZRAM_LC_DIR/etc/mounts.list" \
MOUNTFIX_LOG_FILE="$ZRAM_LC_LOG" \
ADM_SYSLOG_BIN=/nonexistent \
SYS_BLOCK_ROOT="$ZRAM_LC_DIR/sys_block" \
SYS_ZRAM_CONTROL="$ZRAM_LC_DIR/no_control" \
ZRAM_MODULE_PATH="$ZRAM_LC_DIR/modules/zram.ko" \
ZRAM_DEV="/dev/zram0" \
PROC_MEMINFO="$ZRAM_LC_DIR/meminfo" \
PROC_SWAPS="$ZRAM_LC_DIR/swaps" \
INSMOD_BIN="$ZRAM_LC_DIR/bin/insmod" \
MKSWAP_BIN="$ZRAM_LC_DIR/bin/mkswap" \
SWAPON_BIN="$ZRAM_LC_DIR/bin/swapon" \
SWAPOFF_BIN="$ZRAM_LC_DIR/bin/swapoff" \
    /bin/sh "$REPO_ROOT/CONTROL/start-stop.sh" start >/dev/null

grep -q '^swapon -p 100 /dev/zram0$' "$ZRAM_CALLS" || fail "start-stop.sh start must activate zram0 when configured"
[ "$(cat "$ZRAM_LC_DIR/sys_block/zram0/disksize")" = "2147483648" ] || fail "start-stop.sh start did not set 2048 MB disksize"

# 10b. start when ZRAM is unsupported logs a warning and still succeeds (exit 0)
: > "$ZRAM_CALLS"
: > "$ZRAM_LC_LOG"
MOUNTFIX_LIB_SH="$REPO_ROOT/CONTROL/lib.sh" \
CONFIG_FILE="$ZRAM_LC_DIR/etc/mountfix.conf" \
MOUNTS_LIST_FILE="$ZRAM_LC_DIR/etc/mounts.list" \
MOUNTFIX_LOG_FILE="$ZRAM_LC_LOG" \
ADM_SYSLOG_BIN=/nonexistent \
SYS_BLOCK_ROOT="$ZRAM_LC_DIR/no_sys_block" \
SYS_ZRAM_CONTROL="$ZRAM_LC_DIR/no_control" \
ZRAM_MODULE_PATH="$ZRAM_LC_DIR/modules/missing.ko" \
ZRAM_DEV="/dev/zram0" \
PROC_MEMINFO="$ZRAM_LC_DIR/meminfo" \
PROC_SWAPS="$ZRAM_LC_DIR/swaps" \
INSMOD_BIN="$ZRAM_LC_DIR/bin/insmod" \
MKSWAP_BIN="$ZRAM_LC_DIR/bin/mkswap" \
SWAPON_BIN="$ZRAM_LC_DIR/bin/swapon" \
SWAPOFF_BIN="$ZRAM_LC_DIR/bin/swapoff" \
    /bin/sh "$REPO_ROOT/CONTROL/start-stop.sh" start >/dev/null 2>&1 || \
    fail "start-stop.sh start must not fail when ZRAM is unsupported"
grep -qi 'WARN:.*ZRAM' "$ZRAM_LC_LOG" || fail "start-stop.sh start must log warning when ZRAM is unsupported, got: $(cat "$ZRAM_LC_LOG")"

# 10c. manual stop (no HALT_ACTION_FILE) tears down active zram0
printf 'Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n/dev/zram0\t\tpartition\t2097148\t10240\t100\n' > "$ZRAM_LC_DIR/swaps"
: > "$ZRAM_CALLS"
: > "$ZRAM_LC_LOG"
MOUNTFIX_LIB_SH="$REPO_ROOT/CONTROL/lib.sh" \
CONFIG_FILE="$ZRAM_LC_DIR/etc/mountfix.conf" \
MOUNTS_LIST_FILE="$ZRAM_LC_DIR/etc/mounts.list" \
PROC_MOUNTS="$FAKE_MOUNTS_CLEAN" \
HALT_ACTION_FILE="$ZRAM_LC_DIR/no_halt_action" \
MOUNTFIX_LOG_FILE="$ZRAM_LC_LOG" \
ADM_SYSLOG_BIN=/nonexistent \
SYS_BLOCK_ROOT="$ZRAM_LC_DIR/sys_block" \
SYS_ZRAM_CONTROL="$ZRAM_LC_DIR/no_control" \
ZRAM_MODULE_PATH="$ZRAM_LC_DIR/modules/zram.ko" \
ZRAM_DEV="/dev/zram0" \
PROC_MEMINFO="$ZRAM_LC_DIR/meminfo" \
PROC_SWAPS="$ZRAM_LC_DIR/swaps" \
MKSWAP_BIN="$ZRAM_LC_DIR/bin/mkswap" \
SWAPON_BIN="$ZRAM_LC_DIR/bin/swapon" \
SWAPOFF_BIN="$ZRAM_LC_DIR/bin/swapoff" \
    /bin/sh "$REPO_ROOT/CONTROL/start-stop.sh" stop >/dev/null
grep -q '^swapoff /dev/zram0$' "$ZRAM_CALLS" || fail "Manual start-stop.sh stop must tear down active zram0"

# 10d. stop during REBOOT skips ZRAM teardown
printf 'REBOOT\n' > "$ZRAM_LC_DIR/halt-action"
: > "$ZRAM_CALLS"
: > "$ZRAM_LC_LOG"
MOUNTFIX_LIB_SH="$REPO_ROOT/CONTROL/lib.sh" \
CONFIG_FILE="$ZRAM_LC_DIR/etc/mountfix.conf" \
MOUNTS_LIST_FILE="$ZRAM_LC_DIR/etc/mounts.list" \
PROC_MOUNTS="$FAKE_MOUNTS_CLEAN" \
HALT_ACTION_FILE="$ZRAM_LC_DIR/halt-action" \
MOUNTFIX_LOG_FILE="$ZRAM_LC_LOG" \
ADM_SYSLOG_BIN=/nonexistent \
SYS_BLOCK_ROOT="$ZRAM_LC_DIR/sys_block" \
SYS_ZRAM_CONTROL="$ZRAM_LC_DIR/no_control" \
ZRAM_MODULE_PATH="$ZRAM_LC_DIR/modules/zram.ko" \
ZRAM_DEV="/dev/zram0" \
PROC_MEMINFO="$ZRAM_LC_DIR/meminfo" \
PROC_SWAPS="$ZRAM_LC_DIR/swaps" \
MKSWAP_BIN="$ZRAM_LC_DIR/bin/mkswap" \
SWAPON_BIN="$ZRAM_LC_DIR/bin/swapon" \
SWAPOFF_BIN="$ZRAM_LC_DIR/bin/swapoff" \
    /bin/sh "$REPO_ROOT/CONTROL/start-stop.sh" stop >/dev/null
if grep -q '^swapoff ' "$ZRAM_CALLS"; then
    fail "start-stop.sh stop during REBOOT must skip ZRAM teardown, got: $(cat "$ZRAM_CALLS")"
fi

echo "PASS: Lifecycle hook tests passed."
