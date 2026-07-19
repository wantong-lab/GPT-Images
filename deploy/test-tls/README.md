# Test HTTPS overlay

This overlay is for the IP-only VPS test deployment. It provides two separate
Nginx TLS sidecars:

- `https://10.121.0.244:3443` proxies to host-published image-web port `3003`.
- `https://10.121.0.244:3444` proxies to host-published New API port `3002`.

The sidecars use the host network in this test-only overlay. They proxy to the
host-published application ports (`3003` for image-web and `3002` for New API),
so both Compose projects remain independent while their HTTPS entries are
reachable from the host and from either project's containers.

The certificate files are deliberately not tracked. Generate a self-signed
certificate whose SAN contains the test machine IP, then place `server.crt` and
`server.key` under `deploy/test-tls/` in both Compose project directories before
starting the services:

```sh
openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
  -keyout server.key -out server.crt \
  -subj '/CN=10.121.0.244' \
  -addext 'subjectAltName=IP:10.121.0.244' \
  -addext 'basicConstraints=critical,CA:TRUE' \
  -addext 'keyUsage=critical,keyCertSign,digitalSignature,keyEncipherment' \
  -addext 'extendedKeyUsage=serverAuth'
```

The New API overlay appends the same certificate to Debian's system CA bundle
at container startup. The image-web overlay loads it through
`NODE_EXTRA_CA_CERTS`. This lets both integration clients trust the test HTTPS
entries without losing trust for normal public HTTPS providers.
Browsers still need the certificate imported or explicitly accepted because
this is not a public CA.

Start the two projects with the matching overlay files:

```sh
docker compose --env-file .env -f compose.yaml -f compose.ip-test.yaml \
  -f deploy/test-tls/compose.tls-test.yaml up -d

docker compose --env-file .env -f compose.yaml \
  -f deploy/test-tls/new-api-compose.tls-test.yaml up -d
```

Use `https://10.121.0.244:3443` as the Svelte public URL in New API. Keep the
New API Web and Worker service URLs on the private HTTP addresses. In New API's
system settings, set `ServerAddress` to `https://10.121.0.244:3444`; SSO rejects
the default `http://localhost:3000` because it is not a browser-safe public
origin.
