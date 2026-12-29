#!/bin/sh
# The tool server's CA and certificate, made as docs/enforce-mode.md ("The tool server as its own user") says: the same
# commands, in the same order (test/separate-user-harness.test.ts compares them). It leaves tool-ca.pem (for the gate),
# cert.pem and key.pem (for the tool server); the CA's private key is deleted, so nobody can sign another certificate.
#
# Usage: tool-certificates.sh <an empty directory only this user can open>
set -eu
umask 077
cd "$1"
openssl req -x509 -newkey rsa:3072 -nodes -days 365 -subj '/CN=mcpack-tool CA' -keyout ca-key.pem -out tool-ca.pem
openssl req -new -newkey rsa:3072 -nodes -subj '/CN=127.0.0.1' -keyout key.pem -out server.csr
printf 'basicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n' > server.ext
openssl x509 -req -days 365 -in server.csr -CA tool-ca.pem -CAkey ca-key.pem -set_serial 1 -extfile server.ext -out cert.pem
rm ca-key.pem server.csr server.ext
