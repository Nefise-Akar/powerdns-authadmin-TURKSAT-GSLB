# Test stack

PowerDNS, the panel and Keycloak on one host. For production use
`../docker-compose.production.yml` with `../production.env.example` instead.

## 1. Panel image

From the repository root:

```sh
docker build -t powerdns-authadmin:local .
```

## 2. Settings

```sh
cp test-stack.env.example .env && chmod 600 .env
```

Fill in every empty value; each line says how to generate it.

## 3. Certificates

Keycloak serves https with a certificate from a private test CA; the panel
trusts that CA through `NODE_EXTRA_CA_CERTS`. Everything goes into `certs/` next to
`docker-compose.yml` (keys never leave it; `*.key`, `*.pem`, `*.crt` are git-ignored).

```sh
mkdir -p certs && cd certs && umask 077

# CA
openssl genrsa -out ca.key 4096
openssl req -x509 -new -key ca.key -sha256 -days 825 -subj "/CN=Test CA" -out ca.crt

# Keycloak
openssl genrsa -out keycloak.key 2048
openssl req -new -key keycloak.key -subj "/CN=keycloak" -out keycloak.csr
printf 'subjectAltName=DNS:keycloak,DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' > keycloak.ext
openssl x509 -req -in keycloak.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 365 -sha256 \
  -extfile keycloak.ext -out keycloak.crt

chmod 644 ca.crt keycloak.crt
# Keycloak runs as uid 1000, so keycloak.key (600) must be owned by uid 1000 - the first
# desktop user on most hosts.
cd ..
```

## 4. Start

```sh
docker compose up -d
```

| Service  | Address                                                     |
| -------- | ----------------------------------------------------------- |
| Panel    | http://localhost:3000                                       |
| PowerDNS | DNS on port 5300, API `http://pdns:8081` inside the network |
| Keycloak | https://localhost:8443                                      |

## 5. Panel

1. Sign in with `BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_PASSWORD` and set a new password.
2. **Admin → Servers:** add PowerDNS - base URL `http://pdns:8081`, API key = `PDNS_API_KEY`.
