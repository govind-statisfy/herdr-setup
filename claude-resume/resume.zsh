# Source from ~/.zshrc. A Herdr terminal that came back as a shell resumes its Claude session.
# CLAUDECODE is set in Claude's own shells, so they never resume.
if [[ -o interactive && -n $HC_TERMINAL_ID && -z $CLAUDECODE && -f ~/.herdr/resume/$HC_TERMINAL_ID ]]; then
  () {
    local cmd=$(<~/.herdr/resume/$HC_TERMINAL_ID)
    rm -f ~/.herdr/resume/$HC_TERMINAL_ID
    eval "$cmd"
  }
fi
