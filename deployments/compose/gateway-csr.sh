#!/bin/sh
# Makes the worker's key for the egress gateway and a certificate request
# for it, once: gateway-csr.sh [URI]
#
# The key is made here and never leaves secrets/gateway/; the gateway signs
# the request (client.csr) with the CA its gateway-fabric trusts for Fabric,
# and the certificate goes back as secrets/gateway/client.pem, beside the CA
# of each pool's server certificate (<gateway_key>-ca.pem). URI is the
# identity the gateway-fabric is started with, the only URI in the request;
# the gateway signs identities in the trust domain idp.xyz only.
# Run as root: the files are given to the user the image runs as.
set -eu

uri=${1:-spiffe://idp.xyz/fabric/publisher}
cd "$(dirname "$0")"
umask 077
mkdir -p secrets/gateway
if [ -e secrets/gateway/client.key ]; then
    echo "kept secrets/gateway/client.key"
else
    openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out secrets/gateway/client.key
    echo "wrote secrets/gateway/client.key"
fi
openssl req -new -key secrets/gateway/client.key -subj "/CN=fabric-publisher" \
    -addext "subjectAltName=URI:$uri" -out secrets/gateway/client.csr
echo "wrote secrets/gateway/client.csr for $uri"
# The worker runs as 65532 and reads the key and the certificates; nobody else does.
chown -R 65532:65532 secrets/gateway
chmod 500 secrets/gateway
chmod 400 secrets/gateway/*
