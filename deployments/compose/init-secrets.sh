#!/bin/sh
# Writes the secrets of a deployment, once: init-secrets.sh CLIENT_SECRET_FILE
#
# It makes secrets/ beside itself with the four files compose.yaml reads. The
# database passwords and the cookie secret are drawn here; the secret of the
# login proxy's client is read from the file named, as the issuer gave it. A
# file that exists is left as it is, so running this again changes nothing.
# Run it as the user that runs docker compose; nobody else can read secrets/.
set -eu

if [ $# -ne 1 ] || [ ! -r "$1" ]; then
    echo "usage: init-secrets.sh CLIENT_SECRET_FILE" >&2
    exit 2
fi
client=$(tr -d '\r\n' < "$1")
case $client in
    '' | *[!A-Za-z0-9._~-]*)
        echo "the client secret is empty or holds a character an environment file cannot carry" >&2
        exit 1
        ;;
esac

cd "$(dirname "$0")"
umask 077
mkdir -p secrets

write() {
    if [ -e "secrets/$1" ]; then
        echo "kept secrets/$1"
        return
    fi
    cat > "secrets/$1"
    echo "wrote secrets/$1"
}
draw() { od -An -N24 -tx1 /dev/urandom | tr -d ' \n'; }

if [ ! -e secrets/postgres.env ]; then
    owner=$(draw)
    application=$(draw)
    printf 'POSTGRES_PASSWORD=%s\nFABRIC_APP_PASSWORD=%s\n' "$owner" "$application" | write postgres.env
    printf 'IDP_FABRIC_MIGRATOR_DSN=postgres://fabric:%s@postgres:5432/fabric?sslmode=disable\n' "$owner" | write migrate.env
    printf 'IDP_FABRIC_POSTGRES_DSN=postgres://fabric_app:%s@postgres:5432/fabric?sslmode=disable\n' "$application" | write api.env
else
    echo "kept secrets/postgres.env, migrate.env and api.env"
fi
# 32 bytes as base64, which is what the login proxy takes as an AES-256 key.
printf 'OIDC_CLIENT_SECRET=%s\nOAUTH2_PROXY_COOKIE_SECRET=%s\n' "$client" "$(head -c 32 /dev/urandom | base64 | tr '+/' '-_')" | write login.env
