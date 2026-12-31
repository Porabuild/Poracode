#!/bin/sh
# Build the static SDK in a private prefix. No Homebrew or system changes.
set -eu
prefix=${1:?pass an unused absolute directory outside the checkout}
case "$prefix" in /*) ;; *) echo "Absolute path required" >&2; exit 2;; esac
test ! -e "$prefix" || { echo "SDK path already exists" >&2; exit 2; }
work=$(mktemp -d "${TMPDIR:-/tmp}/poracode-tls.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
cd "$work"
version=3.5.10
archive="openssl-$version.tar.gz"
curl --fail --location --proto '=https' --proto-redir '=https' --retry 2 -o "$archive" \
    "https://github.com/openssl/openssl/releases/download/openssl-$version/$archive"
echo "809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03  $archive" | shasum -a 256 -c -
tar -xzf "$archive"
cd "openssl-$version"
export MACOSX_DEPLOYMENT_TARGET=15.0
./Configure darwin64-arm64-cc --prefix="$prefix" --openssldir=/etc/ssl \
    no-shared no-module no-tests no-apps no-docs no-legacy no-engine
make -j3 build_libs
make install_dev
