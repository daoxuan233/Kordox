# Sourced by the Bash steps that run supervised workspace tests.
case "$RUNNER_OS" in
  macOS)
    # Homebrew's git is a symlink, not a pinnable executable.
    export PATH="/usr/bin:$PATH"
    ;;
  Windows)
    # The isolated Cargo verifier inherits PATH. Git Bash's GNU link.exe
    # must not shadow the MSVC linker when it builds the fixture.
    vswhere="/c/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe"
    linker="$("$vswhere" -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 \
      -find 'VC/Tools/MSVC/*/bin/Hostx64/x64/link.exe' | tr -d '\r' | sort -V | tail -n 1)"
    if [[ -z "$linker" ]]; then
      echo "::error::No MSVC x64 linker found for workspace tests"
      exit 1
    fi
    linker="$(cygpath -u "$linker")"
    test -f "$linker"
    export PATH="${linker%/*}:$PATH"
    ;;
esac
