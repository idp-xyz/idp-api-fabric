#!/bin/sh
# Builds the image of a deployment from the commit that is checked out and
# prints its name: build-image.sh [NAME]
#
# The binaries carry the version of the management API, the commit and the
# time of the commit, so the same commit gives the same binaries. A working
# tree with changes is refused: the image names a commit and has to be it.
set -eu

cd "$(git rev-parse --show-toplevel)"
if [ -n "$(git status --porcelain)" ]; then
    echo "the working tree has changes: commit or stash them first" >&2
    exit 1
fi
commit=$(git rev-parse HEAD)
name=${1:-idp-api-fabric:$(git rev-parse --short=12 HEAD)}
version=$(sed -n 's/^  version: //p' api/openapi.yaml | head -n 1)
built=$(TZ=UTC git show -s --date=format-local:%Y-%m-%dT%H:%M:%SZ --format=%cd HEAD)
identity=go.idp.xyz/idp-api-fabric/internal/platform/buildinfo

context=$(mktemp -d)
trap 'rm -rf "$context"' EXIT
CGO_ENABLED=0 GOOS=linux GOARCH="${GOARCH:-amd64}" go build -trimpath \
    -ldflags "-s -w -X $identity.version=$version -X $identity.commit=$commit -X $identity.builtAt=$built" \
    -o "$context/" ./cmd/fabric-api ./cmd/fabric-migrate ./cmd/fabric-portal ./cmd/fabric-worker
cp "${CA_BUNDLE:-/etc/ssl/certs/ca-certificates.crt}" "$context/ca-certificates.crt"
docker build --quiet --tag "$name" --file deployments/compose/Dockerfile "$context" >/dev/null
echo "$name"
