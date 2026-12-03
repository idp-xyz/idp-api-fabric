# The image of a Fabric deployment: the processes and the CA certificates they
# verify the OIDC issuer with, and nothing else. build-image.sh builds the
# binaries first and gives this file a directory that holds only them: the
# module depends on a private one, which a build inside the image could not
# fetch.
FROM scratch
COPY ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY fabric-api fabric-migrate fabric-portal fabric-worker /usr/local/bin/
USER 65532:65532
