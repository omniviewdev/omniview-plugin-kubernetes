#!/usr/bin/env bash
# Makes the fixtures of this directory that openssl makes: bash pkg/certinfo/testdata/generate.sh
#
# No private key is kept. Every key lives in a temporary directory that is removed when the script ends, and no fixture holds one: the tests that need a private key make it in memory. What is here is public material only
# (certificates, requests, public keys). The `real-*` files are the chains three public sites send: they change when those sites renew, and `go test ./pkg/certinfo -update` then renews what the tests hold of them.
# The fixtures that must be byte for byte the same each time (Ed25519 chains, validity edge cases) are made by `TestMakeDeterministicFixtures` in `fixtures_test.go`, not here.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
# openssl's progress dots go to a log that is shown only when a step fails.
exec 3>&2 2>"$work/log"
trap 'cat "$work/log" >&3; rm -rf "$work"' ERR
trap 'rm -rf "$work"' EXIT
cd "$work"

# One authority chain: a P-384 root, a P-256 issuing CA under it (with name constraints, a path length of 0, revocation and issuer addresses) and a P-256 leaf with the extensions a public TLS certificate has.
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-384 -nodes -keyout root.key -out root.pem -days 36500 -sha384 \
  -subj "/C=US/O=Example Trust/CN=Example Root CA" \
  -addext "basicConstraints=critical,CA:TRUE" \
  -addext "keyUsage=critical,keyCertSign,cRLSign"

issue() { # name subject extfile signer-cert signer-key [alg] [curve]
  local name=$1 subject=$2 ext=$3 ca=$4 cakey=$5 digest=${6:-sha384}
  openssl ecparam -name prime256v1 -genkey -noout -out "$name.key"
  openssl req -new -key "$name.key" -subj "$subject" -out "$name.csr"
  openssl x509 -req -in "$name.csr" -CA "$ca" -CAkey "$cakey" -CAcreateserial -days 36500 -"$digest" -extfile "$ext" -out "$name.pem" 2>/dev/null
}

cat > int.ext <<'EOF'
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
crlDistributionPoints = URI:http://crl.example.test/root.crl
authorityInfoAccess = caIssuers;URI:http://pki.example.test/root.crt
certificatePolicies = 2.5.29.32.0
nameConstraints = critical, permitted;DNS:example.com, permitted;DNS:example.test, permitted;IP:10.0.0.0/255.0.0.0, excluded;DNS:bad.example.com
EOF
issue int "/C=US/O=Example Trust/CN=Example Issuing CA 1" int.ext root.pem root.key

cat > leaf.ext <<'EOF'
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth, clientAuth
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
subjectAltName = DNS:api.example.com, DNS:*.api.example.com, IP:10.1.2.3
crlDistributionPoints = URI:http://crl.example.test/int.crl
authorityInfoAccess = OCSP;URI:http://ocsp.example.test, caIssuers;URI:http://pki.example.test/int.crt
certificatePolicies = 2.23.140.1.2.1, @practice
tlsfeature = status_request

[practice]
policyIdentifier = 1.3.6.1.4.1.99999.1
CPS.1 = http://cps.example.test/
userNotice.1 = @notice

[notice]
explicitText = "Example practice statement"
EOF
issue leaf "/C=US/O=Example Corp/CN=api.example.com" leaf.ext int.pem int.key sha256

# A second issuing CA with the first one's name and another key: a leaf signed by the first does not verify against it.
issue int2 "/C=US/O=Example Trust/CN=Example Issuing CA 1" int.ext root.pem root.key

# An issuing "CA" that is no CA (basic constraints say so), and a leaf it signed.
cat > notca.ext <<'EOF'
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
EOF
issue notca "/C=US/O=Example Trust/CN=Example Not A CA" notca.ext root.pem root.key
issue leaf2 "/C=US/O=Example Corp/CN=signed-by-a-non-ca.example.com" leaf.ext notca.pem notca.key sha256

# Another authority, unrelated to the chain.
openssl req -x509 -newkey rsa:2048 -nodes -keyout other.key -out other-root.pem -days 36500 -sha256 \
  -subj "/C=DE/O=Other Trust/CN=Other Root CA" \
  -addext "basicConstraints=critical,CA:TRUE" \
  -addext "keyUsage=critical,keyCertSign,cRLSign"

# The chains, in the orders a bundle can be in.
cat leaf.pem int.pem > "$here/chain-leaf-first.pem"
cat leaf.pem int.pem root.pem > "$here/chain-with-root.pem"
cat root.pem int.pem leaf.pem > "$here/chain-root-first.pem"
cat int.pem leaf.pem root.pem > "$here/chain-scrambled.pem"
cat leaf.pem int2.pem > "$here/chain-wrong-issuer.pem"
cat leaf.pem int.pem other-root.pem > "$here/chain-unrelated.pem"
cat leaf.pem int.pem int.pem > "$here/chain-duplicate.pem"
cat leaf2.pem notca.pem > "$here/chain-issuer-not-ca.pem"
cat root.pem other-root.pem > "$here/trust-bundle.pem"
cp leaf.pem "$here/leaf-ec.pem"
cp int.pem "$here/intermediate-ec.pem"
cp root.pem "$here/root-ec.pem"

# A self-signed RSA certificate with every kind of name, an old-style subject and the usual usages.
openssl req -x509 -newkey rsa:2048 -nodes -keyout self.key -out "$here/self-signed-rsa.pem" -days 36500 -sha256 \
  -subj "/C=US/ST=California/L=San Francisco/O=Example Corp/OU=Platform/CN=shop.example.com" \
  -addext "subjectAltName=DNS:shop.example.com,DNS:*.shop.example.com,IP:10.0.0.7,IP:2001:db8::7,email:ops@example.com,URI:https://shop.example.com/,otherName:1.3.6.1.4.1.311.20.2.3;UTF8:alice@example.com,RID:1.2.3.4.5" \
  -addext "keyUsage=critical,digitalSignature,keyEncipherment" \
  -addext "extendedKeyUsage=serverAuth,clientAuth,1.2.3.4.5.6" \
  -addext "basicConstraints=critical,CA:FALSE" \
  -addext "1.2.3.4.5.6.7=critical,ASN1:UTF8String:an extension nobody here knows"

# A 4096 bit RSA certificate, an RSA-PSS one and an Ed25519 one.
openssl req -x509 -newkey rsa:4096 -nodes -keyout big.key -out "$here/self-signed-rsa4096.pem" -days 36500 -sha512 -subj "/CN=big.example.com"
openssl req -x509 -newkey rsa-pss -pkeyopt rsa_keygen_bits:2048 -pkeyopt rsa_pss_keygen_md:sha256 -nodes -keyout pss.key -out "$here/self-signed-rsa-pss.pem" -days 36500 -sha256 -subj "/CN=pss.example.com"
openssl req -x509 -newkey ed25519 -nodes -keyout ed.key -out "$here/self-signed-ed25519.pem" -days 36500 -subj "/CN=ed25519.example.com"

# A certificate whose validity is over, and one that has not begun.
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout expired.key -out "$here/expired.pem" -sha256 \
  -subj "/O=Example Corp/CN=expired.example.com" -not_before 20150101000000Z -not_after 20160101000000Z
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout future.key -out "$here/not-yet-valid.pem" -sha256 \
  -subj "/O=Example Corp/CN=future.example.com" -not_before 21000101000000Z -not_after 21010101000000Z

# A certificate with three hundred DNS names and a handful of addresses.
names=$(for i in $(seq 1 300); do printf 'DNS:host-%03d.example.com,' "$i"; done)
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout many.key -out "$here/many-sans.pem" -days 36500 -sha256 \
  -subj "/CN=many.example.com" -addext "subjectAltName=${names}IP:192.0.2.1,IP:192.0.2.2,IP:2001:db8::1"

# A request with the extensions it asks for, an elliptic one, and public keys.
openssl req -new -newkey rsa:2048 -nodes -keyout csr.key -out "$here/request-rsa.pem" -sha256 \
  -subj "/C=US/O=Example Corp/CN=csr.example.com" \
  -addext "subjectAltName=DNS:csr.example.com,DNS:www.csr.example.com,IP:10.9.8.7" \
  -addext "keyUsage=critical,digitalSignature,keyEncipherment" \
  -addext "extendedKeyUsage=serverAuth"
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout csr-ec.key -out "$here/request-ec.pem" -sha256 -subj "/CN=ec-csr.example.com"
openssl pkey -in csr-ec.key -pubout -out "$here/public-key-ec.pem"
openssl pkey -in csr.key -pubout -out "$here/public-key-rsa.pem"
openssl rsa -in csr.key -RSAPublicKey_out -out "$here/public-key-rsa-pkcs1.pem" 2>/dev/null
openssl pkey -in ed.key -pubout -out "$here/public-key-ed25519.pem"

# The same certificate as DER, as the text openssl prints before the PEM, and with the line ends of Windows.
openssl x509 -in leaf.pem -outform DER -out "$here/leaf-ec.der"
openssl x509 -in leaf.pem -text > "$here/leaf-ec-with-text.pem"
sed 's/$/\r/' leaf.pem > "$here/leaf-ec-crlf.pem"

# What three public sites send: certificate transparency timestamps, revocation, issuer addresses, policies.
fetch() { # name host
  openssl s_client -connect "$2:443" -servername "$2" -showcerts </dev/null 2>/dev/null | awk '/BEGIN CERTIFICATE/,/END CERTIFICATE/' > "$here/real-$1.pem"
}
fetch letsencrypt letsencrypt.org
fetch github github.com
fetch kubernetes kubernetes.io

echo "fixtures written to $here" >&3
