#!/bin/sh
# Installs cvm, the Caveman Cloud CLI, for macOS and Linux. It needs no Node.js,
# npm or root:
#
#   curl -fsSL https://caveman.so/cloud/install.sh | sh
#
# It downloads one archive from this repository's GitHub releases, checks it
# against the release's SHA-256 list, unpacks it into ~/.caveman/cvm and links
# ~/.local/bin/cvm. Run it again, or cvm upgrade, for a newer version.
#
#   CVM_VERSION=2.1.0      that version instead of the newest
#   CVM_INSTALL_DIR=DIR    where cvm goes (default ~/.caveman/cvm)
#   CVM_BIN_DIR=DIR        where the cvm link goes (default ~/.local/bin)
#   CVM_NO_MODIFY_PATH=1   leave the shell's startup file alone
#   ... | sh -s -- --uninstall    remove cvm; sign-ins and settings stay
set -eu

say() { printf '%s\n' "$*"; }
fail() { printf 'cvm install: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

fetch() { # URL FILE
  case "$1" in
    https://*) secure='--proto =https --proto-redir =https --tlsv1.2'; only=--https-only ;;
    *) secure=''; only='' ;;
  esac
  # shellcheck disable=SC2086 # the flags are separate words
  if have curl; then curl -fsSL --retry 3 --connect-timeout 20 $secure -o "$2" "$1"
  elif have wget; then wget -q $only -O "$2" "$1"
  else fail "curl or wget is needed."; fi
}

sha256() {
  if have sha256sum; then sha256sum "$1" | cut -d' ' -f1
  elif have shasum; then shasum -a 256 "$1" | cut -d' ' -f1
  elif have openssl; then openssl dgst -sha256 "$1" | sed 's/^.*= *//'
  else fail "sha256sum, shasum or openssl is needed to check the download."; fi
}

# Only a folder this script made is ever replaced or removed.
ours() { [ -f "$1/cli/install.sh" ] && [ -f "$1/bin/cvm" ]; }
real() { (cd "$1" 2>/dev/null && pwd -P); }
# The link is compared by where it leads: a home folder can have two names.
linked() { [ -L "$bin/cvm" ] && ours "$dir" && [ "$(real "$(dirname "$(readlink "$bin/cvm")")")" = "$(real "$dir/bin")" ]; }

main() {
  [ -n "${HOME:-}" ] || fail "HOME is not set."
  dir=${CVM_INSTALL_DIR:-${CAVEMAN_HOME:-$HOME/.caveman}/cvm}
  bin=${CVM_BIN_DIR:-$HOME/.local/bin}
  case "$dir" in /*) ;; *) fail "CVM_INSTALL_DIR must be an absolute path." ;; esac
  case "$bin" in /*) ;; *) fail "CVM_BIN_DIR must be an absolute path." ;; esac

  case "${1:-}" in
    '') ;;
    --uninstall)
      if linked; then rm -f "$bin/cvm"; fi
      if ours "$dir"; then rm -rf "$dir"; say "Removed cvm from $dir. Sign-ins and settings stay in ~/.caveman."
      else say "No cvm installed by this script in $dir."; fi
      return 0 ;;
    *) fail "unknown option $1. The one option is --uninstall." ;;
  esac

  case "$(uname -s)" in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) fail "this installer is for macOS and Linux. With Node.js 22.13 or later: npm install -g @caveman-ai/cloud" ;;
  esac
  case "$(uname -m)" in
    arm64 | aarch64) arch=arm64 ;;
    x86_64 | amd64) arch=x64 ;;
    *) fail "no build for $(uname -m). With Node.js 22.13 or later: npm install -g @caveman-ai/cloud" ;;
  esac
  # A shell under Rosetta calls an Apple silicon Mac x86_64.
  if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then arch=arm64; fi
  if [ "$os" = linux ] && { [ -f /etc/alpine-release ] || (ldd --version 2>&1 || true) | grep -qi musl; }; then
    fail "the build needs glibc, and this system has musl. Install Node.js 22.13 or later, then: npm install -g @caveman-ai/cloud"
  fi
  have tar || fail "tar is needed."

  releases=${CVM_RELEASES_URL:-https://github.com/caveman-ai/cloud-sdk/releases}
  version=${CVM_VERSION:-}
  if [ -n "$version" ]; then
    version=${version#v}
    case "$version" in *[!0-9A-Za-z.-]*) fail "CVM_VERSION is a version, such as 2.1.0." ;; esac
    from=$releases/download/v$version
  else from=$releases/latest/download; fi
  archive=cvm-$os-$arch.tar.gz

  if [ -e "$dir" ] && ! ours "$dir"; then fail "$dir exists and is not a cvm install. Move it away, or set CVM_INSTALL_DIR."; fi
  mkdir -p "$(dirname "$dir")" "$bin"
  # Beside its destination, so putting it in place is one rename.
  work=$(mktemp -d "$(dirname "$dir")/.cvm-install.XXXXXX")
  trap finish EXIT
  trap 'exit 130' INT TERM HUP

  say "Downloading cvm${version:+ $version} for $os-$arch"
  fetch "$from/cvm-SHA256SUMS" "$work/sums" || fail "could not download $from/cvm-SHA256SUMS"
  fetch "$from/$archive" "$work/$archive" || fail "could not download $from/$archive"
  want=$(awk -v name="$archive" '$2 == name { print $1 }' "$work/sums")
  [ -n "$want" ] || fail "the release lists no checksum for $archive."
  [ "$(sha256 "$work/$archive")" = "$want" ] || fail "the checksum of $archive does not match. Nothing was installed."

  mkdir "$work/new"
  tar -xzf "$work/$archive" -C "$work/new" --strip-components 1 || fail "could not unpack $archive."
  ours "$work/new" || fail "$archive is not a cvm build. Nothing was installed."
  installed=$("$work/new/bin/cvm" --version) || fail "this build of cvm does not run here. Nothing was installed."

  if [ -e "$dir" ]; then mv "$dir" "$work/old"; fi
  mv "$work/new" "$dir" || fail "could not write $dir."
  if linked; then :
  elif [ -e "$bin/cvm" ] && [ ! -L "$bin/cvm" ]; then fail "cvm $installed is in $dir, but $bin/cvm is another file. Move it away and run this again."
  else ln -sf "$dir/bin/cvm" "$bin/cvm"; fi

  if [ -n "${CVM_UPGRADE:-}" ]; then
    if [ "$CVM_UPGRADE" = "$installed" ]; then say "cvm $installed is the newest."; else say "Upgraded cvm $CVM_UPGRADE to $installed."; fi
    return 0
  fi
  say "Installed cvm $installed in $dir"

  found=$(command -v cvm 2>/dev/null || true)
  case ":$PATH:" in
    *":$bin:"*)
      if [ -n "$found" ] && [ "$found" != "$bin/cvm" ]; then say ""; say "Another cvm comes first on your PATH: $found"; fi ;;
    *) add_to_path ;;
  esac
  say ""
  say "Next:"
  say "  cvm signup    create an account: GitHub, Google or email"
  say "  cvm login     sign in to one you have"
  say "  cvm           what it can do"
}

# However it ends: a cvm set aside and not yet replaced goes back.
finish() {
  if [ -d "$work/old" ] && [ ! -e "$dir" ]; then mv "$work/old" "$dir"; fi
  rm -rf "$work"
}

add_to_path() {
  line="export PATH=\"$bin:\$PATH\""
  case "${SHELL:-}" in
    */zsh) rc=${ZDOTDIR:-$HOME}/.zshrc ;;
    */bash) if [ "$os" = darwin ]; then rc=$HOME/.bash_profile; else rc=$HOME/.bashrc; fi ;;
    */fish) rc=${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/cvm.fish; line="fish_add_path \"$bin\"" ;;
    *) rc='' ;;
  esac
  if [ -n "$rc" ] && [ -z "${CVM_NO_MODIFY_PATH:-}" ]; then
    if ! grep -qsF "$line" "$rc"; then
      if mkdir -p "$(dirname "$rc")" 2>/dev/null && printf '\n# cvm, the Caveman Cloud CLI\n%s\n' "$line" >>"$rc" 2>/dev/null; then say "Added $bin to PATH in $rc"
      else say "Could not write $rc."; fi
    fi
  fi
  say ""
  say "To use cvm in this terminal, run:"
  say "  $line"
}

# Called last, so a download cut short runs nothing.
main "$@"
