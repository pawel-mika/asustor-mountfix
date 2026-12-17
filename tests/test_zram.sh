#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

assert_eq() {
    local actual="$1"
    local expected="$2"
    local msg="${3:-mismatch}"
    if [ "$actual" != "$expected" ]; then
        fail "$msg: expected [$expected], got [$actual]"
    fi
}

setup_mock_env() {
    local env_dir="$1"
    rm -rf "$env_dir"
    mkdir -p "$env_dir/bin" "$env_dir/sys_block" "$env_dir/modules"
    : > "$env_dir/calls.log"

    cat > "$env_dir/bin/insmod" <<EOF
#!/bin/sh
echo "insmod \$*" >> "$env_dir/calls.log"
mkdir -p "$env_dir/sys_block/zram0"
: > "$env_dir/sys_block/zram0/disksize"
: > "$env_dir/sys_block/zram0/reset"
exit 0
EOF

    cat > "$env_dir/bin/modprobe" <<EOF
#!/bin/sh
echo "modprobe \$*" >> "$env_dir/calls.log"
mkdir -p "$env_dir/sys_block/zram0"
: > "$env_dir/sys_block/zram0/disksize"
: > "$env_dir/sys_block/zram0/reset"
exit 0
EOF

    cat > "$env_dir/bin/mkswap" <<EOF
#!/bin/sh
echo "mkswap \$*" >> "$env_dir/calls.log"
exit 0
EOF

    cat > "$env_dir/bin/swapon" <<EOF
#!/bin/sh
echo "swapon \$*" >> "$env_dir/calls.log"
exit 0
EOF

    cat > "$env_dir/bin/swapoff" <<EOF
#!/bin/sh
echo "swapoff \$*" >> "$env_dir/calls.log"
exit 0
EOF

    chmod +x "$env_dir/bin/"*
    touch "$env_dir/modules/zram.ko"
}

write_meminfo() {
    local file="$1"
    local total_kb="$2"
    local avail_kb="$3"
    cat > "$file" <<EOF
MemTotal:       ${total_kb} kB
MemFree:        100000 kB
MemAvailable:   ${avail_kb} kB
EOF
}

write_swaps() {
    local file="$1"
    shift
    printf 'Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n' > "$file"
    for line in "$@"; do
        printf '%s\n' "$line" >> "$file"
    done
}

# ---------------------------------------------------------------------------
# Test 1: get_zram_swap_size_mb parsing & allowlist
# ---------------------------------------------------------------------------
echo "Test 1: get_zram_swap_size_mb parses valid sizes and rejects invalid/missing..."
for sz in 0 512 1024 2048 4096; do
    cfg="$TMP_DIR/cfg_${sz}.conf"
    printf '{\n  "targetVolume": "/volume2",\n  "zramSwapSizeMb": %s\n}\n' "$sz" > "$cfg"
    out=$(sh -c '. "$1/CONTROL/lib.sh"; get_zram_swap_size_mb "$2"' _ "$REPO_ROOT" "$cfg")
    assert_eq "$out" "$sz" "valid size $sz"
done

cfg_missing_key="$TMP_DIR/cfg_missing_key.conf"
printf '{"targetVolume": "/volume2"}\n' > "$cfg_missing_key"
out=$(sh -c '. "$1/CONTROL/lib.sh"; get_zram_swap_size_mb "$2"' _ "$REPO_ROOT" "$cfg_missing_key")
assert_eq "$out" "0" "missing key"

out=$(sh -c '. "$1/CONTROL/lib.sh"; get_zram_swap_size_mb "$2"' _ "$REPO_ROOT" "$TMP_DIR/does_not_exist.conf")
assert_eq "$out" "0" "missing file"

for bad in '"2048"' '3000' '-512'; do
    cfg_bad="$TMP_DIR/cfg_bad.conf"
    printf '{"targetVolume": "/volume2", "zramSwapSizeMb": %s}\n' "$bad" > "$cfg_bad"
    out=$(sh -c '. "$1/CONTROL/lib.sh"; get_zram_swap_size_mb "$2"' _ "$REPO_ROOT" "$cfg_bad")
    assert_eq "$out" "0" "invalid value $bad"
done

# ---------------------------------------------------------------------------
# Test 2: get_zram_max_allowed_mb
# ---------------------------------------------------------------------------
echo "Test 2: get_zram_max_allowed_mb respects MemTotal / 2..."
for pair in "16777216:4096" "4194304:2048" "2097152:1024" "1048576:512"; do
    mem_kb="${pair%%:*}"
    expected_mb="${pair#*:}"
    write_meminfo "$TMP_DIR/meminfo" "$mem_kb" "$mem_kb"
    out=$(PROC_MEMINFO="$TMP_DIR/meminfo" sh -c '. "$1/CONTROL/lib.sh"; get_zram_max_allowed_mb' _ "$REPO_ROOT")
    assert_eq "$out" "$expected_mb" "max allowed for ${mem_kb} kB"
done

# ---------------------------------------------------------------------------
# Test 3: detect_zram_support
# ---------------------------------------------------------------------------
echo "Test 3: detect_zram_support checks module/sysfs and required binaries..."
ENV3="$TMP_DIR/env3"
setup_mock_env "$ENV3"

# Supported via zram.ko
if ! SYS_BLOCK_ROOT="$ENV3/sys_block" \
     SYS_ZRAM_CONTROL="$ENV3/no_control" \
     ZRAM_MODULE_PATH="$ENV3/modules/zram.ko" \
     MKSWAP_BIN="$ENV3/bin/mkswap" \
     SWAPON_BIN="$ENV3/bin/swapon" \
     SWAPOFF_BIN="$ENV3/bin/swapoff" \
     sh -c '. "$1/CONTROL/lib.sh"; detect_zram_support' _ "$REPO_ROOT"; then
    fail "Expected detect_zram_support to succeed when zram.ko exists"
fi

# Supported via SYS_ZRAM_CONTROL (built-in) even without zram.ko
mkdir -p "$ENV3/zram-control"
if ! SYS_BLOCK_ROOT="$ENV3/sys_block" \
     SYS_ZRAM_CONTROL="$ENV3/zram-control" \
     ZRAM_MODULE_PATH="$ENV3/modules/missing.ko" \
     MKSWAP_BIN="$ENV3/bin/mkswap" \
     SWAPON_BIN="$ENV3/bin/swapon" \
     SWAPOFF_BIN="$ENV3/bin/swapoff" \
     sh -c '. "$1/CONTROL/lib.sh"; detect_zram_support' _ "$REPO_ROOT"; then
    fail "Expected detect_zram_support to succeed when SYS_ZRAM_CONTROL exists"
fi

# Unsupported when both module and sysfs control are missing
set +e
reason=$(SYS_BLOCK_ROOT="$ENV3/sys_block" \
     SYS_ZRAM_CONTROL="$ENV3/no_control" \
     ZRAM_MODULE_PATH="$ENV3/modules/missing.ko" \
     MKSWAP_BIN="$ENV3/bin/mkswap" \
     SWAPON_BIN="$ENV3/bin/swapon" \
     SWAPOFF_BIN="$ENV3/bin/swapoff" \
     sh -c '. "$1/CONTROL/lib.sh"; detect_zram_support' _ "$REPO_ROOT")
rc=$?
set -e
assert_eq "$rc" "1" "detect_zram_support exit code when unsupported"
[ -n "$reason" ] || fail "Expected non-empty reason when ZRAM is unsupported"

# ---------------------------------------------------------------------------
# Test 4: apply_zram_swap 2048 from inactive + HDD swap flush
# ---------------------------------------------------------------------------
echo "Test 4: apply_zram_swap 2048 activates zram0 and flushes /dev/md126..."
ENV4="$TMP_DIR/env4"
setup_mock_env "$ENV4"
write_meminfo "$ENV4/meminfo" 16777216 8000000
write_swaps "$ENV4/swaps" "/dev/md126                              partition       2095096 102400  -2"

SYS_BLOCK_ROOT="$ENV4/sys_block" \
SYS_ZRAM_CONTROL="$ENV4/no_control" \
ZRAM_MODULE_PATH="$ENV4/modules/zram.ko" \
ZRAM_DEV="/dev/zram0" \
PROC_MEMINFO="$ENV4/meminfo" \
PROC_SWAPS="$ENV4/swaps" \
INSMOD_BIN="$ENV4/bin/insmod" \
MODPROBE_BIN="$ENV4/bin/modprobe" \
MKSWAP_BIN="$ENV4/bin/mkswap" \
SWAPON_BIN="$ENV4/bin/swapon" \
SWAPOFF_BIN="$ENV4/bin/swapoff" \
sh -c '. "$1/CONTROL/lib.sh"; apply_zram_swap 2048' _ "$REPO_ROOT"

assert_eq "$(cat "$ENV4/sys_block/zram0/disksize")" "2147483648" "zram0/disksize for 2048 MB"
grep -q '^insmod ' "$ENV4/calls.log" || fail "Expected insmod call in $(cat "$ENV4/calls.log")"
grep -q '^mkswap /dev/zram0$' "$ENV4/calls.log" || fail "Expected mkswap /dev/zram0"
grep -q '^swapon -p 100 /dev/zram0$' "$ENV4/calls.log" || fail "Expected swapon -p 100 /dev/zram0"
grep -q '^swapoff /dev/md126$' "$ENV4/calls.log" || fail "Expected swapoff /dev/md126"
grep -q '^swapon /dev/md126$' "$ENV4/calls.log" || fail "Expected swapon /dev/md126"

# ---------------------------------------------------------------------------
# Test 5: apply_zram_swap 2048 no-op when already active at 2048 MB and md126 unused
# ---------------------------------------------------------------------------
echo "Test 5: apply_zram_swap 2048 is a no-op when already active at target size..."
ENV5="$TMP_DIR/env5"
setup_mock_env "$ENV5"
mkdir -p "$ENV5/sys_block/zram0"
echo "2147483648" > "$ENV5/sys_block/zram0/disksize"
: > "$ENV5/sys_block/zram0/reset"
write_meminfo "$ENV5/meminfo" 16777216 8000000
write_swaps "$ENV5/swaps" \
    "/dev/zram0                              partition       2097148 4096    100" \
    "/dev/md126                              partition       2095096 0       -2"

SYS_BLOCK_ROOT="$ENV5/sys_block" \
SYS_ZRAM_CONTROL="$ENV5/no_control" \
ZRAM_MODULE_PATH="$ENV5/modules/zram.ko" \
ZRAM_DEV="/dev/zram0" \
PROC_MEMINFO="$ENV5/meminfo" \
PROC_SWAPS="$ENV5/swaps" \
INSMOD_BIN="$ENV5/bin/insmod" \
MODPROBE_BIN="$ENV5/bin/modprobe" \
MKSWAP_BIN="$ENV5/bin/mkswap" \
SWAPON_BIN="$ENV5/bin/swapon" \
SWAPOFF_BIN="$ENV5/bin/swapoff" \
sh -c '. "$1/CONTROL/lib.sh"; apply_zram_swap 2048' _ "$REPO_ROOT"

if [ -s "$ENV5/calls.log" ]; then
    fail "Expected empty call log on no-op, got: $(cat "$ENV5/calls.log")"
fi

# ---------------------------------------------------------------------------
# Test 6: apply_zram_swap 1024 resize cycle from 512 MB
# ---------------------------------------------------------------------------
echo "Test 6: apply_zram_swap 1024 resizes active 512 MB zram0 cleanly..."
ENV6="$TMP_DIR/env6"
setup_mock_env "$ENV6"
mkdir -p "$ENV6/sys_block/zram0"
echo "536870912" > "$ENV6/sys_block/zram0/disksize"
: > "$ENV6/sys_block/zram0/reset"
write_meminfo "$ENV6/meminfo" 8388608 4000000
write_swaps "$ENV6/swaps" \
    "/dev/zram0                              partition       524284  50000   100" \
    "/dev/md126                              partition       2095096 0       -2"

SYS_BLOCK_ROOT="$ENV6/sys_block" \
SYS_ZRAM_CONTROL="$ENV6/no_control" \
ZRAM_MODULE_PATH="$ENV6/modules/zram.ko" \
ZRAM_DEV="/dev/zram0" \
PROC_MEMINFO="$ENV6/meminfo" \
PROC_SWAPS="$ENV6/swaps" \
INSMOD_BIN="$ENV6/bin/insmod" \
MODPROBE_BIN="$ENV6/bin/modprobe" \
MKSWAP_BIN="$ENV6/bin/mkswap" \
SWAPON_BIN="$ENV6/bin/swapon" \
SWAPOFF_BIN="$ENV6/bin/swapoff" \
sh -c '. "$1/CONTROL/lib.sh"; apply_zram_swap 1024' _ "$REPO_ROOT"

assert_eq "$(cat "$ENV6/sys_block/zram0/reset")" "1" "zram0/reset written"
assert_eq "$(cat "$ENV6/sys_block/zram0/disksize")" "1073741824" "zram0/disksize for 1024 MB"
expected_calls=$(printf 'swapoff /dev/zram0\nmkswap /dev/zram0\nswapon -p 100 /dev/zram0')
assert_eq "$(cat "$ENV6/calls.log")" "$expected_calls" "resize call sequence"

# ---------------------------------------------------------------------------
# Test 7: apply_zram_swap 0 aborts when MemAvailable < zram_used + 524288
# ---------------------------------------------------------------------------
echo "Test 7: apply_zram_swap 0 aborts safely on insufficient RAM..."
ENV7="$TMP_DIR/env7"
setup_mock_env "$ENV7"
mkdir -p "$ENV7/sys_block/zram0"
echo "2147483648" > "$ENV7/sys_block/zram0/disksize"
: > "$ENV7/sys_block/zram0/reset"
write_meminfo "$ENV7/meminfo" 8388608 600000
write_swaps "$ENV7/swaps" \
    "/dev/zram0                              partition       2097148 200000  100"

set +e
err_out=$(SYS_BLOCK_ROOT="$ENV7/sys_block" \
    SYS_ZRAM_CONTROL="$ENV7/no_control" \
    ZRAM_MODULE_PATH="$ENV7/modules/zram.ko" \
    ZRAM_DEV="/dev/zram0" \
    PROC_MEMINFO="$ENV7/meminfo" \
    PROC_SWAPS="$ENV7/swaps" \
    INSMOD_BIN="$ENV7/bin/insmod" \
    MODPROBE_BIN="$ENV7/bin/modprobe" \
    MKSWAP_BIN="$ENV7/bin/mkswap" \
    SWAPON_BIN="$ENV7/bin/swapon" \
    SWAPOFF_BIN="$ENV7/bin/swapoff" \
    sh -c '. "$1/CONTROL/lib.sh"; apply_zram_swap 0' _ "$REPO_ROOT" 2>&1)
rc=$?
set -e
[ "$rc" -ne 0 ] || fail "Expected non-zero exit when MemAvailable is too low"
if [ -s "$ENV7/calls.log" ]; then
    fail "Expected swapoff NOT to be called, got: $(cat "$ENV7/calls.log")"
fi
[ -n "$err_out" ] || fail "Expected error message on low-RAM abort"

# ---------------------------------------------------------------------------
# Test 8: apply_zram_swap 2048 skips /dev/md126 flush with warning on low RAM
# ---------------------------------------------------------------------------
echo "Test 8: apply_zram_swap 2048 skips HDD swap flush with warning when headroom is low..."
ENV8="$TMP_DIR/env8"
setup_mock_env "$ENV8"
write_meminfo "$ENV8/meminfo" 16777216 1600000
write_swaps "$ENV8/swaps" "/dev/md126                              partition       2095096 1500000 -2"

out8=$(SYS_BLOCK_ROOT="$ENV8/sys_block" \
    SYS_ZRAM_CONTROL="$ENV8/no_control" \
    ZRAM_MODULE_PATH="$ENV8/modules/zram.ko" \
    ZRAM_DEV="/dev/zram0" \
    PROC_MEMINFO="$ENV8/meminfo" \
    PROC_SWAPS="$ENV8/swaps" \
    INSMOD_BIN="$ENV8/bin/insmod" \
    MODPROBE_BIN="$ENV8/bin/modprobe" \
    MKSWAP_BIN="$ENV8/bin/mkswap" \
    SWAPON_BIN="$ENV8/bin/swapon" \
    SWAPOFF_BIN="$ENV8/bin/swapoff" \
    sh -c '. "$1/CONTROL/lib.sh"; apply_zram_swap 2048' _ "$REPO_ROOT" 2>&1)

grep -q '^swapon -p 100 /dev/zram0$' "$ENV8/calls.log" || fail "Expected zram0 to be brought up"
if grep -q 'swapoff /dev/md126' "$ENV8/calls.log"; then
    fail "Expected swapoff /dev/md126 to be skipped when MemAvailable is insufficient"
fi
echo "$out8" | grep -qi 'warning' || fail "Expected warning message when HDD flush is skipped, got: $out8"

# ---------------------------------------------------------------------------
# Test 9: get_zram_status_json output
# ---------------------------------------------------------------------------
echo "Test 9: get_zram_status_json returns valid JSON with live state..."
ENV9="$TMP_DIR/env9"
setup_mock_env "$ENV9"
mkdir -p "$ENV9/sys_block/zram0"
echo "2147483648" > "$ENV9/sys_block/zram0/disksize"
write_meminfo "$ENV9/meminfo" 8388608 4000000
write_swaps "$ENV9/swaps" \
    "/dev/zram0                              partition       2097148 3072    100"

json_active=$(SYS_BLOCK_ROOT="$ENV9/sys_block" \
    SYS_ZRAM_CONTROL="$ENV9/no_control" \
    ZRAM_MODULE_PATH="$ENV9/modules/zram.ko" \
    ZRAM_DEV="/dev/zram0" \
    PROC_MEMINFO="$ENV9/meminfo" \
    PROC_SWAPS="$ENV9/swaps" \
    MKSWAP_BIN="$ENV9/bin/mkswap" \
    SWAPON_BIN="$ENV9/bin/swapon" \
    SWAPOFF_BIN="$ENV9/bin/swapoff" \
    sh -c '. "$1/CONTROL/lib.sh"; get_zram_status_json' _ "$REPO_ROOT")

echo "$json_active" | jq -e '
    .supported == true and
    .active == true and
    .sizeMb == 2048 and
    .usedMb == 3 and
    .maxAllowedMb == 4096 and
    .reason == ""
' >/dev/null || fail "Unexpected active status JSON: $json_active"

json_unsup=$(SYS_BLOCK_ROOT="$ENV9/no_sys_block" \
    SYS_ZRAM_CONTROL="$ENV9/no_control" \
    ZRAM_MODULE_PATH="$ENV9/modules/missing.ko" \
    ZRAM_DEV="/dev/zram0" \
    PROC_MEMINFO="$ENV9/meminfo" \
    PROC_SWAPS="$ENV9/swaps" \
    MKSWAP_BIN="$ENV9/bin/mkswap" \
    SWAPON_BIN="$ENV9/bin/swapon" \
    SWAPOFF_BIN="$ENV9/bin/swapoff" \
    sh -c '. "$1/CONTROL/lib.sh"; get_zram_status_json' _ "$REPO_ROOT")

echo "$json_unsup" | jq -e '
    .supported == false and
    .active == false and
    .sizeMb == 0 and
    .usedMb == 0 and
    .maxAllowedMb == 4096 and
    (.reason | length > 0)
' >/dev/null || fail "Unexpected unsupported status JSON: $json_unsup"

# ---------------------------------------------------------------------------
# Test 10: inactive zram0 with stale non-zero disksize writes 1 to reset first
# ---------------------------------------------------------------------------
echo "Test 10: apply_zram_swap resets inactive zram0 when stale disksize > 0..."
ENV10="$TMP_DIR/env10"
setup_mock_env "$ENV10"
mkdir -p "$ENV10/sys_block/zram0"
echo "536870912" > "$ENV10/sys_block/zram0/disksize"
: > "$ENV10/sys_block/zram0/reset"
write_meminfo "$ENV10/meminfo" 8388608 4000000
write_swaps "$ENV10/swaps" "/dev/md126                              partition       2095096 0       -2"

SYS_BLOCK_ROOT="$ENV10/sys_block" \
SYS_ZRAM_CONTROL="$ENV10/no_control" \
ZRAM_MODULE_PATH="$ENV10/modules/zram.ko" \
ZRAM_DEV="/dev/zram0" \
PROC_MEMINFO="$ENV10/meminfo" \
PROC_SWAPS="$ENV10/swaps" \
INSMOD_BIN="$ENV10/bin/insmod" \
MODPROBE_BIN="$ENV10/bin/modprobe" \
MKSWAP_BIN="$ENV10/bin/mkswap" \
SWAPON_BIN="$ENV10/bin/swapon" \
SWAPOFF_BIN="$ENV10/bin/swapoff" \
sh -c '. "$1/CONTROL/lib.sh"; apply_zram_swap 1024' _ "$REPO_ROOT"

assert_eq "$(cat "$ENV10/sys_block/zram0/reset")" "1" "inactive stale zram0 must write 1 to reset before disksize"
assert_eq "$(cat "$ENV10/sys_block/zram0/disksize")" "1073741824" "zram0/disksize updated after reset"

# ---------------------------------------------------------------------------
# Test 11: bare ZRAM tool names resolve via ZRAM_SBIN_DIRS when PATH lacks /sbin
# ---------------------------------------------------------------------------
echo "Test 11: detect_zram_support resolves bare swap tools from sbin fallback dirs..."
ENV11="$TMP_DIR/env11"
setup_mock_env "$ENV11"
# Minimal PATH containing only basic shell utils (no ENV11/bin, no /sbin)
if ! PATH="/usr/bin:/bin" \
     ZRAM_SBIN_DIRS="$ENV11/bin" \
     SYS_BLOCK_ROOT="$ENV11/sys_block" \
     SYS_ZRAM_CONTROL="$ENV11/no_control" \
     ZRAM_MODULE_PATH="$ENV11/modules/zram.ko" \
     sh -c '. "$1/CONTROL/lib.sh"; detect_zram_support' _ "$REPO_ROOT"; then
    fail "detect_zram_support must resolve mkswap/swapon/swapoff from ZRAM_SBIN_DIRS"
fi

echo "ALL ZRAM TESTS PASSED"
