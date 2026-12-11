#!/bin/sh

# Avoid another process launch when the existing PATH already resolves Node.
if command -v node >/dev/null 2>&1; then
  exec node "$@"
fi

# A Finder or Dock launch may omit the package manager's bin directories.
if [ "$(/usr/bin/uname -s)" = Darwin ]; then
  PATH="${PATH:+$PATH:}/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
  export PATH
fi

exec node "$@"
