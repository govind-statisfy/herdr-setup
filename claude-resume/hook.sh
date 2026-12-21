#!/bin/sh
# Claude Code SessionStart/SessionEnd hook: one resume command per Herdr terminal, run by resume.zsh after a loss.
[ -n "$HC_TERMINAL_ID" ] || exit 0
f="$HOME/.herdr/resume/$HC_TERMINAL_ID"
in=$(cat)
case "$1" in
  start)
    id=$(printf '%s' "$in" | sed -n 's/.*"session_id" *: *"\([^"]*\)".*/\1/p')
    [ -n "$id" ] && mkdir -p "${f%/*}" && printf 'claude --resume %s --dangerously-skip-permissions\n' "$id" > "$f" ;;
  end)
    # Only a person's exit is final; a signal (core loss, reboot) keeps the file.
    case "$in" in *'"prompt_input_exit"'*|*'"logout"'*) rm -f "$f" ;; esac ;;
esac
exit 0
