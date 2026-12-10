#!/usr/bin/env bash
# Copies the newest backup of a Fabric deployment off its host, the weekly
# copy of CR-0004 decision 4: fabric-pull.sh SSH_DESTINATION FOLDER
#
# It takes fabric.dump and config.tar.gz, never secrets.tar.gz, checks them
# against the backup's SHA256SUMS and keeps them under FOLDER/<backup time>.
# A backup it already holds is not copied again. The newest KEEP_WEEKS
# copies (8 by default) are kept. The SSH user needs sudo on the host: the
# backups are root's. fabric-ops.ps1 -Mode Pull runs it once a week.
set -euo pipefail

host=${1:?usage: fabric-pull.sh SSH_DESTINATION FOLDER}
dest=${2:?usage: fabric-pull.sh SSH_DESTINATION FOLDER}
keep=${KEEP_WEEKS:-8}
remote=/root/backups/idp-api-fabric

on_host() { ssh -o BatchMode=yes -o ConnectTimeout=15 "$host" "$@"; }

latest=$(on_host "sudo find $remote -mindepth 1 -maxdepth 1 -type d -name '20*' -printf '%f\n' | sort | tail -n 1")
[[ $latest =~ ^[0-9]{8}-[0-9]{6}$ ]] || { echo "no backup on $host" >&2; exit 1; }
if [ -f "$dest/$latest/SHA256SUMS" ]; then
    echo "already holds $latest"
    exit 0
fi

partial="$dest/.partial-$latest"
rm -rf "$partial"
mkdir -p "$partial"
on_host "sudo tar -C $remote/$latest -cf - fabric.dump config.tar.gz SHA256SUMS" | tar -xf - -C "$partial"
[ -s "$partial/fabric.dump" ] && [ -s "$partial/config.tar.gz" ] || { echo "the copy of $latest is incomplete" >&2; exit 1; }
(cd "$partial" && sha256sum --quiet --ignore-missing -c SHA256SUMS) || { echo "the copy of $latest does not match its digests" >&2; exit 1; }
mv "$partial" "$dest/$latest"
find "$dest" -mindepth 1 -maxdepth 1 -type d -name '20*' -printf '%f\n' | sort | head -n -"$keep" |
    while read -r old; do rm -rf "${dest:?}/$old"; done
echo "copied $latest ($(du -sh "$dest/$latest" | cut -f1))"
