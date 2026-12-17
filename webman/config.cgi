#!/bin/sh

if [ -n "${MOUNTFIX_WEBMAN_COMMON_SH:-}" ] && [ -f "$MOUNTFIX_WEBMAN_COMMON_SH" ]; then
    . "$MOUNTFIX_WEBMAN_COMMON_SH"
elif [ -f "$(dirname "$0")/scripts/common.sh" ]; then
    . "$(dirname "$0")/scripts/common.sh"
elif [ -f "/usr/local/AppCentral/MountFix/webman/scripts/common.sh" ]; then
    . /usr/local/AppCentral/MountFix/webman/scripts/common.sh
elif [ -f "/volume1/.@plugins/AppCentral/MountFix/webman/scripts/common.sh" ]; then
    . /volume1/.@plugins/AppCentral/MountFix/webman/scripts/common.sh
fi

require_adm_session

ACTION_RAW=$(get_query_param "${QUERY_STRING:-}" "act")
ACTION=$(url_decode "$ACTION_RAW")

if [ "$ACTION" = "get" ]; then
    if ! APPS_JSON=$(get_installed_apps_json); then
        if ! find_jq >/dev/null 2>&1; then
            send_json_error "Entware/jq is not ready yet (NAS may still be booting). Wait a moment and click Refresh."
            exit 0
        fi
        APPS_JSON="[]"
    fi
    [ -z "$APPS_JSON" ] && APPS_JSON="[]"

    VOLUMES=$(get_volumes_json)
    CURRENT_CONFIG=$(load_mountfix_config)

    if [ -n "${MF_CONTROL_CONFIG_JSON:-}" ]; then
        CONF_FILE="$MF_CONTROL_CONFIG_JSON"
    else
        CONF_FILE="$(dirname "$0")/../CONTROL/config.json"
        [ ! -f "$CONF_FILE" ] && CONF_FILE="/usr/local/AppCentral/MountFix/CONTROL/config.json"
        [ ! -f "$CONF_FILE" ] && CONF_FILE="/volume1/.@plugins/AppCentral/MountFix/CONTROL/config.json"
    fi

    APP_VERSION=""
    if [ -f "$CONF_FILE" ]; then
        APP_VERSION=$(grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' "$CONF_FILE" 2>/dev/null | head -n 1 | cut -d'"' -f4)
    fi
    [ -z "$APP_VERSION" ] && APP_VERSION="unknown"
    APP_VERSION_ESC=$(json_escape "$APP_VERSION")

    ZRAM_STATUS=$(get_zram_status_json)

    RESPONSE_DATA=$(cat <<EOF
        "config": $CURRENT_CONFIG,
        "apps": $APPS_JSON,
        "volumes": [$VOLUMES],
        "version": "$APP_VERSION_ESC",
        "zram": $ZRAM_STATUS
EOF
)

    send_response true "$RESPONSE_DATA"

elif [ "$ACTION" = "set" ]; then
    require_post_method
    POST_DATA=$(cat)

    if save_mountfix_config "$POST_DATA"; then
        CFG_PATH="${MF_CONFIG_DIR:+${MF_CONFIG_DIR}/mountfix.conf}"
        [ -z "$CFG_PATH" ] && CFG_PATH="${CONFIG_FILE:-/usr/local/AppCentral/MountFix/etc/mountfix.conf}"
        ZRAM_TARGET_MB=$(get_zram_swap_size_mb "$CFG_PATH")
        if ZRAM_OUT=$(apply_zram_swap "$ZRAM_TARGET_MB" 2>&1); then
            ZRAM_STATUS=$(get_zram_status_json)
            if [ -n "$ZRAM_OUT" ]; then
                ZRAM_WARN_ESC=$(json_escape "$ZRAM_OUT")
                send_response true "\"msg\": \"Settings saved\", \"zram\": $ZRAM_STATUS, \"zramWarning\": \"$ZRAM_WARN_ESC\""
            else
                send_response true "\"msg\": \"Settings saved\", \"zram\": $ZRAM_STATUS"
            fi
        else
            send_json_error "${ZRAM_OUT:-Failed to apply ZRAM swap}"
        fi
    else
        send_json_error "Failed to save config"
    fi
else
    send_json_error "Invalid action"
fi
