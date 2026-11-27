#!/bin/sh
# Installs the Wingpost binary for this computer:
#   curl -fsSL https://raw.githubusercontent.com/dinwwwh/wingpost/main/install.sh | sh
# WINGPOST_VERSION   a release tag like v0.1.0 (default: the latest release)
# WINGPOST_DIR       where to put it (default: /usr/local/bin if writable, else ~/.local/bin)
# GITHUB_TOKEN       a token that can read the repository, while it is private
set -eu

repo=dinwwwh/wingpost
releases=${WINGPOST_RELEASES:-https://github.com/$repo/releases}
api=${WINGPOST_API:-https://api.github.com/repos/$repo/releases}
version=${WINGPOST_VERSION:-latest}

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64 | Linux-amd64) asset=wingpost-linux-x64 ;;
  Linux-aarch64 | Linux-arm64) asset=wingpost-linux-arm64 ;;
  Darwin-arm64) asset=wingpost-darwin-arm64 ;;
  Darwin-x86_64) asset=wingpost-darwin-x64 ;;
  MINGW* | MSYS* | CYGWIN*) echo "On Windows, run this in PowerShell: irm https://raw.githubusercontent.com/$repo/main/install.ps1 | iex" >&2 && exit 1 ;;
  *) echo "There is no Wingpost build for $(uname -s) $(uname -m) yet." >&2 && exit 1 ;;
esac

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# get <asset> <file>: a public download, or through the API with GITHUB_TOKEN.
get() {
  if [ -n "${GITHUB_TOKEN:-}" ]; then
    auth="Authorization: Bearer $GITHUB_TOKEN"
    [ "$version" = latest ] && rel=latest || rel=tags/$version
    url=$(curl -fsSL -H "$auth" "$api/$rel" | tr ',{}' '\n\n\n' | awk -v want="\"$1\"" '
      /"url": *"[^"]*\/releases\/assets\/[0-9]+"/ { split($0, p, "\""); url = p[4] }
      /"name":/ { split($0, p, "\""); if ("\"" p[4] "\"" == want) { print url; exit } }')
    [ -n "$url" ] || { echo "Release $version has no $1." >&2 && exit 1; }
    curl -fsSL -H "$auth" -H 'Accept: application/octet-stream' -o "$2" "$url"
  else
    [ "$version" = latest ] && path=latest/download || path=download/$version
    curl -fsSL -o "$2" "$releases/$path/$1"
  fi
}

echo "Downloading $asset ($version)..."
get "$asset" "$tmp/$asset"
get SHA256SUMS "$tmp/SHA256SUMS"

want=$(awk -v a="$asset" '$2 == a { print $1 }' "$tmp/SHA256SUMS")
if command -v sha256sum >/dev/null; then got=$(sha256sum "$tmp/$asset" | cut -d' ' -f1)
else got=$(shasum -a 256 "$tmp/$asset" | cut -d' ' -f1); fi
[ -n "$want" ] && [ "$want" = "$got" ] || { echo "Checksum does not match. Nothing was installed." >&2 && exit 1; }

dir=${WINGPOST_DIR:-}
if [ -z "$dir" ]; then
  if [ -w /usr/local/bin ]; then dir=/usr/local/bin; else dir=$HOME/.local/bin; fi
fi
mkdir -p "$dir"
chmod +x "$tmp/$asset"
# Copy next to the old binary, then rename over it: atomic, and fine while the old one runs.
cp "$tmp/$asset" "$dir/.wingpost.new"
mv -f "$dir/.wingpost.new" "$dir/wingpost"

echo "Installed $("$dir/wingpost" version) to $dir/wingpost"
case ":$PATH:" in *":$dir:"*) ;; *) echo "Add $dir to your PATH to run it as wingpost." ;; esac
echo "Start it:  wingpost serve --data ./data --url https://your.domain"
