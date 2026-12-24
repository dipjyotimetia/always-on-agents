#!/bin/sh
# Gets the call as one JSON object on standard input. No output means no opinion.
call=$(cat)
case "$call" in
  *"git push"*" --force"* | *"git push"*" -f "* | *"git push"*' -f"'*)
    echo '{"decision":"deny","reason":"a forced push rewrites history that others may have"}'
    ;;
esac
