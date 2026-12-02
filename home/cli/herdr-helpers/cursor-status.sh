if [[ -z "${HC_TERMINAL_ID:-}" || -z "${HERDR_COORDINATE_TTY:-}" || ! -c "$HERDR_COORDINATE_TTY" || -z "${HERDR_COORDINATE_STATE_DIR:-}" || ! -d "$HERDR_COORDINATE_STATE_DIR" ]]; then
  printf '{}\n'
  exit 0
fi

question_file="$HERDR_COORDINATE_STATE_DIR/blocked"
kind=""
case "${1:-hook}" in
  hook)
    state=$(jq -r '
      (.hookEventName // .hook_event_name) as $event |
      if $event == "UserPromptSubmit" or $event == "beforeSubmitPrompt" then "working"
      elif $event == "Stop" then "done"
      elif $event == "StopFailure" then "error"
      elif $event == "SessionEnd" then "clear"
      elif $event == "stop" then
        if .status == "completed" then "done"
        elif .status == "aborted" then "idle"
        elif .status == "error" then "error"
        else empty end
      else empty end
    ' 2>/dev/null) || state=""
    ;;
  working|done|idle|error|clear) state="$1" ;;
  blocked)
    state=blocked
    case "${2:-question}" in
      question|permission|auth) kind=":kind=${2:-question}" ;;
      *) printf '{}\n'; exit 1 ;;
    esac
    ;;
  *) printf '{}\n'; exit 1 ;;
esac

case "$state" in
  working|idle|clear) rm -f -- "$question_file" ;;
  blocked) printf '%s' "$kind" > "$question_file" ;;
  done)
    if [[ -f "$question_file" ]]; then
      state=blocked
      kind=$(cat "$question_file")
    fi
    ;;
esac

if [[ -n "$state" ]]; then
  printf '\033]7501;state=%s:app=%s%s\033\134' "$state" "${HERDR_COORDINATE_APP:-cursor-agent}" "$kind" > "$HERDR_COORDINATE_TTY"
fi
printf '{}\n'
