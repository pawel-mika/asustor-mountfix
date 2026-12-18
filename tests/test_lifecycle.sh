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

# 2. Default etc/mountfix.conf has no pre-selected apps or target volume, sysctl off, swappinessMode=default, and cpuGovernor=performance (F10, F11)
echo "Test 1: Default etc/mountfix.conf is clean..."
jq -e '.targetVolume == "" and (.selectedApps | type == "array" and length == 0) and .enableSysctlTuning == false and .swappinessMode == "default" and .cpuGovernor == "performance"' "$REPO_ROOT/etc/mountfix.conf" >/dev/null \
    || fail "etc/mountfix.conf must ship with empty targetVolume, empty selectedApps, enableSysctlTuning=false, swappinessMode=default, and cpuGovernor=performance"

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

# Emergency mode: swappiness=0, vfs_cache_pressure=100, dirty_writeback=6000 + Docker cgroup v1 sync
MOCK_BOOT_CGROUP="$TMP_DIR/boot_cgroup"
mkdir -p "$MOCK_BOOT_CGROUP/docker/cont1"
printf '1\n' > "$MOCK_BOOT_CGROUP/docker/memory.swappiness"
printf '1\n' > "$MOCK_BOOT_CGROUP/docker/cont1/memory.swappiness"

cat > "$CFG_DIR/mountfix.conf" <<'EOF'
{"targetVolume": "", "selectedApps": [], "enableSysctlTuning": true, "swappinessMode": "emergency"}
EOF
: > "$SYSCTL_LOG"
: > "$START_LOG"

MOUNTFIX_LIB_SH="$REPO_ROOT/CONTROL/lib.sh" \
CONFIG_FILE="$CFG_DIR/mountfix.conf" \
MOUNTS_LIST_FILE="$CFG_DIR/mounts.list" \
MOUNTFIX_LOG_FILE="$START_LOG" \
ADM_SYSLOG_BIN=/nonexistent \
SYSCTL_BIN="$MOCK_SYSCTL" \
CGROUP_MEM_DIR="$MOCK_BOOT_CGROUP" \
    /bin/sh "$REPO_ROOT/CONTROL/start-stop.sh" start >/dev/null

grep -q -- "-w vm.swappiness=0" "$SYSCTL_LOG" || fail "emergency mode must apply vm.swappiness=0 on boot"
grep -q -- "-w vm.vfs_cache_pressure=100" "$SYSCTL_LOG" || fail "emergency mode must apply vm.vfs_cache_pressure=100 on boot"
grep -q -- "-w vm.dirty_writeback_centisecs=6000" "$SYSCTL_LOG" || fail "emergency mode must apply dirty_writeback_centisecs=6000 on boot"
[ "$(cat "$MOCK_BOOT_CGROUP/docker/memory.swappiness")" = "0" ] || fail "emergency mode must sync docker root cgroup on boot"
[ "$(cat "$MOCK_BOOT_CGROUP/docker/cont1/memory.swappiness")" = "0" ] || fail "emergency mode must sync docker container cgroup on boot"
grep -q "mode=emergency" "$START_LOG" || fail "start log must record swappiness mode: $(cat "$START_LOG")"

# Stop must NOT invoke sysctl
: > "$SYSCTL_LOG"
MOUNTFIX_LIB_SH="$REPO_ROOT/CONTROL/lib.sh" \
CONFIG_FILE="$CFG_DIR/mountfix.conf" \
MOUNTS_LIST_FILE="$CFG_DIR/mounts.list" \
MOUNTFIX_LOG_FILE="$START_LOG" \
ADM_SYSLOG_BIN=/nonexistent \
SYSCTL_BIN="$MOCK_SYSCTL" \
CGROUP_MEM_DIR="$MOCK_BOOT_CGROUP" \
    /bin/sh "$REPO_ROOT/CONTROL/start-stop.sh" stop >/dev/null
[ ! -s "$SYSCTL_LOG" ] || fail "start-stop.sh stop must not invoke sysctl"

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

echo "PASS: Lifecycle hook tests passed."
