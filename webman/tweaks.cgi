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
    STATUS_FIELDS=$(get_tweaks_status_json)
    send_response true "$STATUS_FIELDS"
elif [ "$ACTION" = "apply" ]; then
    require_post_method
    POST_DATA=$(cat)

    ERR_FILE=$(mktemp "${TMPDIR:-/tmp}/mountfix_tweaks.XXXXXX")
    if save_mountfix_tweaks "$POST_DATA" 2>"$ERR_FILE"; then
        rm -f "$ERR_FILE"
        STATUS_FIELDS=$(get_tweaks_status_json)
        send_response true "\"msg\": \"Tweaks applied\", $STATUS_FIELDS"
    else
        ERR_MSG=$(tr '\n' ' ' < "$ERR_FILE" 2>/dev/null | sed 's/[[:space:]]*$//')
        rm -f "$ERR_FILE"
        [ -z "$ERR_MSG" ] && ERR_MSG="Failed to apply tweaks"
        send_json_error "$ERR_MSG"
    fi
else
    send_json_error "Invalid action"
fi
