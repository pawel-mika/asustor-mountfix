#!/bin/sh

MF_ROOT="${MF_ROOT:-/usr/local/AppCentral/MountFix}"
DIR_VOL1="${DIR_VOL1:-/volume1}"
DIR_PLUGINS="${DIR_PLUGINS:-.@plugins}"
DIR_APP_CENTRAL="${DIR_APP_CENTRAL:-AppCentral}"
CONFIG_FILE="${CONFIG_FILE:-$MF_ROOT/etc/mountfix.conf}"
MOUNTS_LIST_FILE="${MOUNTS_LIST_FILE:-$(dirname "$CONFIG_FILE")/mounts.list}"
PROC_ROOT="${PROC_ROOT:-/proc}"
PROC_MOUNTS="${PROC_MOUNTS:-/proc/mounts}"
PROC_MEMINFO="${PROC_MEMINFO:-/proc/meminfo}"
PROC_SWAPS="${PROC_SWAPS:-/proc/swaps}"
SYS_BLOCK_ROOT="${SYS_BLOCK_ROOT:-/sys/block}"
SYS_ZRAM_CONTROL="${SYS_ZRAM_CONTROL:-/sys/class/zram-control}"
ZRAM_DEV="${ZRAM_DEV:-/dev/zram0}"
ZRAM_MODULE_PATH="${ZRAM_MODULE_PATH:-/lib/modules/$(uname -r)/zram.ko}"
INSMOD_BIN="${INSMOD_BIN:-insmod}"
MODPROBE_BIN="${MODPROBE_BIN:-modprobe}"
MKSWAP_BIN="${MKSWAP_BIN:-mkswap}"
SWAPON_BIN="${SWAPON_BIN:-swapon}"
SWAPOFF_BIN="${SWAPOFF_BIN:-swapoff}"
ZRAM_SBIN_DIRS="${ZRAM_SBIN_DIRS:-/sbin:/usr/sbin}"

get_app_plugin_path() {
    printf '%s/%s/%s/%s\n' "$DIR_VOL1" "$DIR_PLUGINS" "$DIR_APP_CENTRAL" "$1"
}

get_app_data_path() {
    printf '%s%s/%s/%s\n' "${VOLUME_ROOT:-}" "$1" "$DIR_APP_CENTRAL" "$2"
}

is_protected_app() {
    [ "${1:-}" = "MountFix" ]
}

validate_app_name() {
    local app_name="${1:-}"
    [ -n "$app_name" ] || return 1
    is_protected_app "$app_name" && return 1
    case "$app_name" in
        *..*|*'
'*)
            return 1
            ;;
    esac
    printf '%s\n' "$app_name" | grep -qE '^[A-Za-z0-9][A-Za-z0-9._+-]*$'
}

validate_target_volume() {
    local target_vol="${1:-}"
    case "$target_vol" in
        ""|*'
'*)
            return 1
            ;;
    esac
    printf '%s\n' "$target_vol" | grep -qE '^/volume[0-9]+$'
}

validate_mount_pair() {
    local src="${1:-}"
    local tgt="${2:-}"
    local src_app tgt_app

    [ -n "$src" ] && [ -n "$tgt" ] || return 1

    case "$src" in
        *:*|*/../*|*/..|../*|..|*'
'*)
            return 1
            ;;
    esac
    case "$tgt" in
        *:*|*/../*|*/..|../*|..|*'
'*)
            return 1
            ;;
    esac

    src_app="${src##*/}"
    tgt_app="${tgt##*/}"
    [ "$src_app" = "$tgt_app" ] || return 1
    validate_app_name "$src_app" || return 1

    case "$src" in
        /?*/"$DIR_APP_CENTRAL"/"$src_app") ;;
        *) return 1 ;;
    esac
    case "$tgt" in
        /?*/"$DIR_PLUGINS"/"$DIR_APP_CENTRAL"/"$tgt_app") ;;
        *) return 1 ;;
    esac

    return 0
}

json_escape() {
    printf '%s' "${1:-}" | awk '
    BEGIN { ORS = "" }
    {
        if (NR > 1) printf "\\n"
        n = length($0)
        for (i = 1; i <= n; i++) {
            c = substr($0, i, 1)
            if (c == "\\") printf "\\\\"
            else if (c == "\"") printf "\\\""
            else if (c == "\t") printf "\\t"
            else if (c == "\r") printf "\\r"
            else printf "%s", c
        }
    }'
}

is_mounted() {
    local src="$1"
    local tgt="$2"
    if [ -n "$src" ]; then
        [ -d "$src" ] && [ -d "$tgt" ] || return 1
        local s_ino t_ino
        s_ino=$(stat -c %d:%i "$src" 2>/dev/null) || return 1
        t_ino=$(stat -c %d:%i "$tgt" 2>/dev/null) || return 1
        [ "$s_ino" = "$t_ino" ]
        return $?
    fi
    awk -v tgt="$tgt" '$2 == tgt { found = 1; exit 0 } END { exit(found ? 0 : 1) }' "$PROC_MOUNTS" 2>/dev/null
}

is_app_bind_mounted() {
    local target_volume="$1"
    local app_name="$2"
    local bind_source bind_target

    bind_source=$(get_app_data_path "$target_volume" "$app_name")
    bind_target=$(get_app_plugin_path "$app_name")
    is_mounted "$bind_source" "$bind_target"
}

# Print PIDs of processes using anything under any of the given path prefixes
# (cwd, root, exe, open fds, mmapped files). Never signals or kills processes.
pids_using_paths() {
    local p pid hit l t prefix
    for p in "$PROC_ROOT"/[0-9]*; do
        [ -d "$p" ] || continue
        pid=${p##*/}
        [ "$pid" = "$$" ] && continue
        hit=0
        for l in "$p/cwd" "$p/root" "$p/exe" "$p"/fd/*; do
            t=$(readlink "$l" 2>/dev/null) || continue
            for prefix in "$@"; do
                [ -z "$prefix" ] && continue
                case "$t" in
                    "$prefix"|"$prefix"/*) hit=1; break 2 ;;
                esac
            done
        done
        if [ "$hit" -eq 0 ] && [ -r "$p/maps" ]; then
            for prefix in "$@"; do
                [ -z "$prefix" ] && continue
                if awk -v pfx="$prefix" '
                    NF >= 6 {
                        path = $6
                        if (path == pfx || substr(path, 1, length(pfx) + 1) == pfx "/") {
                            found = 1; exit 0
                        }
                    }
                    END { exit(found ? 0 : 1) }
                ' "$p/maps" 2>/dev/null; then
                    hit=1
                    break
                fi
            done
        fi
        [ "$hit" -eq 1 ] && echo "$pid"
    done
}

# Resolve a working jq binary even when Entware is not on PATH (e.g., ADM upgrade/init).
# Probes execution (--version) because Entware binaries under /usr/local/AppCentral/entware/opt/bin
# exist (+x) before S52entware creates /opt, but fail to exec without /opt/lib/ld-linux*.
find_jq() {
    local candidate
    if candidate=$(command -v jq 2>/dev/null) && [ -n "$candidate" ] && "$candidate" --version >/dev/null 2>&1; then
        printf '%s\n' "$candidate"
        return 0
    fi
    for candidate in /usr/local/AppCentral/entware/opt/bin/jq /opt/bin/jq; do
        if [ -x "$candidate" ] && "$candidate" --version >/dev/null 2>&1; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done
    return 1
}

# Generate a plain-text mounts.list (SRC:TGT per line) from mountfix.conf so
# boot/shutdown never depends on jq or Entware.
generate_mounts_list() {
    local cfg="${1:-$CONFIG_FILE}"
    local list_file
    local jq_bin target_type target_vol tmp_file

    if [ -n "${2:-}" ]; then
        list_file="$2"
    elif [ -n "${1:-}" ]; then
        list_file="$(dirname "$1")/mounts.list"
    elif [ "$cfg" != "$MF_ROOT/etc/mountfix.conf" ] && [ "${MOUNTS_LIST_FILE:-}" = "$MF_ROOT/etc/mounts.list" ]; then
        list_file="$(dirname "$cfg")/mounts.list"
    else
        list_file="${MOUNTS_LIST_FILE:-$(dirname "$cfg")/mounts.list}"
    fi

    if [ ! -f "$cfg" ]; then
        echo "Error: Configuration file not found at $cfg" >&2
        return 1
    fi

    jq_bin=$(find_jq) || {
        echo "Error: jq not found; cannot generate $list_file" >&2
        return 1
    }

    target_type=$("$jq_bin" -r '.targetVolume | type' "$cfg" 2>/dev/null) || {
        echo "Error: Failed to parse $cfg" >&2
        return 1
    }
    if [ "$target_type" != "string" ]; then
        echo "Error: targetVolume is undefined or invalid in $cfg" >&2
        return 1
    fi

    target_vol=$("$jq_bin" -r '.targetVolume' "$cfg" 2>/dev/null)
    tmp_file="${list_file}.tmp.$$"

    if [ -z "$target_vol" ]; then
        : > "$tmp_file" && mv "$tmp_file" "$list_file"
        return $?
    fi

    if ! validate_target_volume "$target_vol"; then
        echo "Error: Invalid targetVolume '$target_vol'" >&2
        return 1
    fi

    "$jq_bin" -r \
        '.selectedApps[]? | select(.enabled == true or .enabled == null) | .name // empty' "$cfg" 2>/dev/null | \
    while IFS= read -r app_name; do
        validate_app_name "$app_name" || continue
        printf '%s:%s\n' "$(get_app_data_path "$target_vol" "$app_name")" "$(get_app_plugin_path "$app_name")"
    done > "$tmp_file"

    mv "$tmp_file" "$list_file"
}

# Retrieve enabled mount points as "SRC:TGT" lines.
# Primary path reads pre-generated mounts.list with pure sh (no jq required).
# Falls back to parsing mountfix.conf with jq if mounts.list does not exist yet.
get_mount_configs() {
    local cfg="${CONFIG_FILE:-$MF_ROOT/etc/mountfix.conf}"
    local list_file
    local jq_bin target_vol line src tgt

    if [ "$cfg" != "$MF_ROOT/etc/mountfix.conf" ] && [ "${MOUNTS_LIST_FILE:-}" = "$MF_ROOT/etc/mounts.list" ]; then
        list_file="$(dirname "$cfg")/mounts.list"
    else
        list_file="${MOUNTS_LIST_FILE:-$(dirname "$cfg")/mounts.list}"
    fi

    if [ -f "$list_file" ]; then
        while IFS= read -r line || [ -n "$line" ]; do
            case "$line" in
                ""|\#*) continue ;;
                *:*:*) continue ;;
                *:*) ;;
                *) continue ;;
            esac
            src="${line%%:*}"
            tgt="${line#*:}"
            validate_mount_pair "$src" "$tgt" || continue
            printf '%s:%s\n' "$src" "$tgt"
        done < "$list_file"
        return 0
    fi

    if [ ! -f "$cfg" ]; then
        echo "Error: Configuration file not found at $cfg (and no $list_file)" >&2
        return 1
    fi

    jq_bin=$(find_jq) || {
        echo "Error: $list_file missing and jq not found; cannot parse $cfg" >&2
        return 1
    }

    target_vol=$("$jq_bin" -r '.targetVolume // empty' "$cfg" 2>/dev/null)
    if ! validate_target_volume "$target_vol"; then
        echo "Error: targetVolume is undefined or invalid in config" >&2
        return 1
    fi

    "$jq_bin" -r \
        '.selectedApps[]? | select(.enabled == true or .enabled == null) | .name // empty' "$cfg" 2>/dev/null | \
    while IFS= read -r app_name; do
        validate_app_name "$app_name" || continue
        printf '%s:%s\n' "$(get_app_data_path "$target_vol" "$app_name")" "$(get_app_plugin_path "$app_name")"
    done
}

# Check whether optional sysctl tuning is enabled in mountfix.conf (jq-free for boot)
is_sysctl_tuning_enabled() {
    local cfg="${1:-$CONFIG_FILE}"
    [ -f "$cfg" ] || return 1
    grep -qE '"enableSysctlTuning"[[:space:]]*:[[:space:]]*true' "$cfg" 2>/dev/null
}

# 512 MB safety buffer (in kB) required in MemAvailable before any swapoff
ZRAM_SWAPOFF_BUFFER_KB=524288

_zram_resolve_cmd() {
    local bin="${1:-}"
    local old_ifs dir
    [ -n "$bin" ] || return 1
    case "$bin" in
        */*)
            [ -f "$bin" ] && [ -x "$bin" ] && { printf '%s\n' "$bin"; return 0; }
            return 1
            ;;
    esac
    if command -v "$bin" >/dev/null 2>&1; then
        command -v "$bin"
        return 0
    fi
    old_ifs="$IFS"
    IFS=':'
    for dir in $ZRAM_SBIN_DIRS; do
        [ -n "$dir" ] || continue
        if [ -f "$dir/$bin" ] && [ -x "$dir/$bin" ]; then
            IFS="$old_ifs"
            printf '%s\n' "$dir/$bin"
            return 0
        fi
    done
    IFS="$old_ifs"
    return 1
}

_zram_has_cmd() {
    _zram_resolve_cmd "${1:-}" >/dev/null 2>&1
}

_zram_mem_kb() {
    local key="$1"
    [ -r "$PROC_MEMINFO" ] || { echo "0"; return 0; }
    awk -v k="${key}:" '$1 == k { print $2; found = 1; exit } END { if (!found) print 0 }' "$PROC_MEMINFO" 2>/dev/null
}

_zram_mem_available_kb() {
    local avail
    avail=$(_zram_mem_kb "MemAvailable")
    if [ "${avail:-0}" -gt 0 ] 2>/dev/null; then
        echo "$avail"
        return 0
    fi
    _zram_mem_kb "MemFree"
}

# Parse zramSwapSizeMb from mountfix.conf without jq; defaults to 0 if missing/invalid
get_zram_swap_size_mb() {
    local cfg="${1:-$CONFIG_FILE}"
    local val
    [ -f "$cfg" ] || { echo "0"; return 0; }
    val=$(awk '
        match($0, /"zramSwapSizeMb"[ \t]*:[ \t]*[^,} \t\r]+/) {
            s = substr($0, RSTART, RLENGTH)
            sub(/^"zramSwapSizeMb"[ \t]*:[ \t]*/, "", s)
            print s
            exit
        }
    ' "$cfg" 2>/dev/null)
    case "$val" in
        0|512|1024|2048|4096) echo "$val" ;;
        *) echo "0" ;;
    esac
}

# Return largest allowed ZRAM size (MB) that does not exceed MemTotal / 2
get_zram_max_allowed_mb() {
    local total_kb half_mb
    total_kb=$(_zram_mem_kb "MemTotal")
    case "$total_kb" in
        ""|*[!0-9]*) echo "0"; return 0 ;;
    esac
    half_mb=$((total_kb / 2048))
    if [ "$half_mb" -ge 4096 ]; then
        echo "4096"
    elif [ "$half_mb" -ge 2048 ]; then
        echo "2048"
    elif [ "$half_mb" -ge 1024 ]; then
        echo "1024"
    elif [ "$half_mb" -ge 512 ]; then
        echo "512"
    else
        echo "0"
    fi
}

# Return 0 if ZRAM kernel support and swap tools are available; print reason and return 1 otherwise
detect_zram_support() {
    local zram_name="${ZRAM_DEV##*/}"
    if [ ! -d "$SYS_ZRAM_CONTROL" ] && [ ! -d "$SYS_BLOCK_ROOT/$zram_name" ] && [ ! -f "$ZRAM_MODULE_PATH" ]; then
        echo "zram kernel module not found"
        return 1
    fi
    if ! _zram_has_cmd "$MKSWAP_BIN"; then
        echo "mkswap command not found"
        return 1
    fi
    if ! _zram_has_cmd "$SWAPON_BIN"; then
        echo "swapon command not found"
        return 1
    fi
    if ! _zram_has_cmd "$SWAPOFF_BIN"; then
        echo "swapoff command not found"
        return 1
    fi
    return 0
}

# Print live ZRAM status as JSON: {supported, active, sizeMb, usedMb, maxAllowedMb, reason}
get_zram_status_json() {
    local supported="false"
    local active="false"
    local size_mb=0
    local used_mb=0
    local max_allowed reason zram_name swap_line size_kb used_kb disksize_bytes

    max_allowed=$(get_zram_max_allowed_mb)
    if reason=$(detect_zram_support 2>/dev/null); then
        supported="true"
        reason=""
    fi

    if [ "$supported" = "true" ] && [ -r "$PROC_SWAPS" ]; then
        swap_line=$(awk -v dev="$ZRAM_DEV" 'NR > 1 && $1 == dev { print $3, $4; exit }' "$PROC_SWAPS" 2>/dev/null)
        if [ -n "$swap_line" ]; then
            active="true"
            size_kb=${swap_line%% *}
            used_kb=${swap_line#* }
            zram_name="${ZRAM_DEV##*/}"
            if [ -r "$SYS_BLOCK_ROOT/$zram_name/disksize" ]; then
                disksize_bytes=$(cat "$SYS_BLOCK_ROOT/$zram_name/disksize" 2>/dev/null)
                case "$disksize_bytes" in
                    ""|*[!0-9]*) disksize_bytes=0 ;;
                esac
                if [ "$disksize_bytes" -gt 0 ]; then
                    size_mb=$((disksize_bytes / 1048576))
                fi
            fi
            if [ "$size_mb" -eq 0 ]; then
                case "$size_kb" in
                    ""|*[!0-9]*) size_mb=0 ;;
                    *) size_mb=$(((size_kb + 512) / 1024)) ;;
                esac
            fi
            case "$used_kb" in
                ""|*[!0-9]*) used_mb=0 ;;
                *) used_mb=$((used_kb / 1024)) ;;
            esac
        fi
    fi

    printf '{"supported":%s,"active":%s,"sizeMb":%s,"usedMb":%s,"maxAllowedMb":%s,"reason":"%s"}\n' \
        "$supported" "$active" "$size_mb" "$used_mb" "$max_allowed" "$(json_escape "$reason")"
}

_zram_flush_other_swaps() {
    [ -r "$PROC_SWAPS" ] || return 0
    local entries dev used_kb avail_kb required_kb swapoff_cmd swapon_cmd
    swapoff_cmd=$(_zram_resolve_cmd "$SWAPOFF_BIN") || return 0
    swapon_cmd=$(_zram_resolve_cmd "$SWAPON_BIN") || return 0
    entries=$(awk -v dev="$ZRAM_DEV" 'NR > 1 && $1 != dev && ($4 + 0) > 0 { print $1, $4 }' "$PROC_SWAPS" 2>/dev/null)
    [ -n "$entries" ] || return 0

    printf '%s\n' "$entries" | while IFS=' ' read -r dev used_kb; do
        [ -n "$dev" ] || continue
        avail_kb=$(_zram_mem_available_kb)
        required_kb=$((used_kb + ZRAM_SWAPOFF_BUFFER_KB))
        if [ "$avail_kb" -lt "$required_kb" ]; then
            echo "Warning: Skipped flushing swap $dev ($((used_kb / 1024)) MB used) due to insufficient available RAM ($((avail_kb / 1024)) MB available)"
            continue
        fi
        if "$swapoff_cmd" "$dev" 2>/dev/null; then
            "$swapon_cmd" "$dev" 2>/dev/null || echo "Warning: Failed to re-enable swap $dev after flush"
        else
            echo "Warning: Failed to flush swap $dev"
        fi
    done
    return 0
}

# Configure live /dev/zram0 swap to target_mb (0 to disable), with RAM safety checks
apply_zram_swap() {
    local target_mb="${1:-}"
    local reason max_allowed zram_name swap_line zram_active zram_used_kb current_bytes current_mb
    local avail_kb required_kb disksize_bytes insmod_cmd modprobe_cmd mkswap_cmd swapon_cmd swapoff_cmd

    case "$target_mb" in
        0|512|1024|2048|4096) ;;
        *)
            echo "Error: Invalid ZRAM swap size '$target_mb'" >&2
            return 1
            ;;
    esac

    if [ "$target_mb" -gt 0 ]; then
        if ! reason=$(detect_zram_support 2>/dev/null); then
            echo "Error: ZRAM swap unavailable: $reason" >&2
            return 1
        fi
        max_allowed=$(get_zram_max_allowed_mb)
        if [ "$target_mb" -gt "$max_allowed" ]; then
            echo "Error: Requested ZRAM size (${target_mb} MB) exceeds safe limit (${max_allowed} MB)" >&2
            return 1
        fi
    fi

    zram_name="${ZRAM_DEV##*/}"
    zram_active=0
    zram_used_kb=0
    if [ -r "$PROC_SWAPS" ]; then
        swap_line=$(awk -v dev="$ZRAM_DEV" 'NR > 1 && $1 == dev { print $4; exit }' "$PROC_SWAPS" 2>/dev/null)
        if [ -n "$swap_line" ]; then
            zram_active=1
            zram_used_kb="$swap_line"
        fi
    fi

    current_mb=0
    if [ -r "$SYS_BLOCK_ROOT/$zram_name/disksize" ]; then
        current_bytes=$(cat "$SYS_BLOCK_ROOT/$zram_name/disksize" 2>/dev/null)
        case "$current_bytes" in
            ""|*[!0-9]*) current_bytes=0 ;;
        esac
        current_mb=$((current_bytes / 1048576))
    fi

    # Fast no-op when live state already matches target
    if [ "$target_mb" -eq 0 ] && [ "$zram_active" -eq 0 ]; then
        return 0
    fi
    if [ "$target_mb" -gt 0 ] && [ "$zram_active" -eq 1 ] && [ "$current_mb" -eq "$target_mb" ]; then
        _zram_flush_other_swaps
        return 0
    fi

    # Safe teardown of currently active zram0
    if [ "$zram_active" -eq 1 ]; then
        avail_kb=$(_zram_mem_available_kb)
        required_kb=$((zram_used_kb + ZRAM_SWAPOFF_BUFFER_KB))
        if [ "$avail_kb" -lt "$required_kb" ]; then
            echo "Error: Insufficient available RAM to disable ZRAM swap ($((avail_kb / 1024)) MB available, $((required_kb / 1024)) MB required)" >&2
            return 1
        fi
        swapoff_cmd=$(_zram_resolve_cmd "$SWAPOFF_BIN") || {
            echo "Error: swapoff command not found" >&2
            return 1
        }
        if ! "$swapoff_cmd" "$ZRAM_DEV"; then
            echo "Error: Failed to swapoff $ZRAM_DEV" >&2
            return 1
        fi
        if [ -e "$SYS_BLOCK_ROOT/$zram_name/reset" ]; then
            echo 1 > "$SYS_BLOCK_ROOT/$zram_name/reset"
        fi
    fi

    [ "$target_mb" -eq 0 ] && return 0

    # Load zram module if device node/sysfs is not present yet
    if [ ! -d "$SYS_BLOCK_ROOT/$zram_name" ]; then
        if [ -f "$ZRAM_MODULE_PATH" ] && insmod_cmd=$(_zram_resolve_cmd "$INSMOD_BIN"); then
            if ! "$insmod_cmd" "$ZRAM_MODULE_PATH"; then
                echo "Error: Failed to load $ZRAM_MODULE_PATH" >&2
                return 1
            fi
        elif modprobe_cmd=$(_zram_resolve_cmd "$MODPROBE_BIN"); then
            if ! "$modprobe_cmd" zram; then
                echo "Error: Failed to load zram module via modprobe" >&2
                return 1
            fi
        fi
    fi

    if [ ! -d "$SYS_BLOCK_ROOT/$zram_name" ]; then
        echo "Error: ZRAM sysfs directory $SYS_BLOCK_ROOT/$zram_name not found" >&2
        return 1
    fi

    # Reset stale inactive zram device before writing disksize (kernel returns -EBUSY otherwise)
    if [ "$zram_active" -eq 0 ] && [ "${current_bytes:-0}" -gt 0 ] && [ -e "$SYS_BLOCK_ROOT/$zram_name/reset" ]; then
        echo 1 > "$SYS_BLOCK_ROOT/$zram_name/reset" || {
            echo "Error: Failed to reset $SYS_BLOCK_ROOT/$zram_name" >&2
            return 1
        }
    fi

    disksize_bytes=$((target_mb * 1048576))
    echo "$disksize_bytes" > "$SYS_BLOCK_ROOT/$zram_name/disksize" || {
        echo "Error: Failed to set $SYS_BLOCK_ROOT/$zram_name/disksize" >&2
        return 1
    }

    mkswap_cmd=$(_zram_resolve_cmd "$MKSWAP_BIN") || {
        echo "Error: mkswap command not found" >&2
        return 1
    }
    if ! "$mkswap_cmd" "$ZRAM_DEV" >/dev/null; then
        echo "Error: mkswap $ZRAM_DEV failed" >&2
        return 1
    fi

    swapon_cmd=$(_zram_resolve_cmd "$SWAPON_BIN") || {
        echo "Error: swapon command not found" >&2
        return 1
    }
    if ! "$swapon_cmd" -p 100 "$ZRAM_DEV"; then
        echo "Error: swapon -p 100 $ZRAM_DEV failed" >&2
        return 1
    fi

    _zram_flush_other_swaps
    return 0
}
