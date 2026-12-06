# Reverse Proxy & HTTPS Setup

Passkeys (WebAuthn), Web Push notifications, and installable PWA features require HTTPS outside `localhost`.

After bringing up your proxy:

1. Open **Settings → Administration → Instance** in BokyDo.
2. Set **Public URL** to your exact external origin (for example `https://tasks.example.com`). This drives CSRF origin verification and WebAuthn Relying Party checks.
3. Set **Trusted proxy hops** to `1` (or the number of reverse proxies in front of BokyDo) so rate limits and security audit logs see real client IPs from `X-Forwarded-For`.

---

## Caddy

Caddy automatically obtains and renews TLS certificates and passes Server-Sent Events (`/api/v1/sync/events`) without extra buffering rules:

```caddyfile
tasks.example.com {
  reverse_proxy 127.0.0.1:8080
}
```

---

## Traefik

Attach Traefik labels to the `app` service (either in an override file or your stack) on your shared proxy network:

```yaml
services:
  app:
    networks:
      - internal
      - egress
      - proxy
    labels:
      - traefik.enable=true
      - traefik.http.routers.bokydo.rule=Host(`tasks.example.com`)
      - traefik.http.routers.bokydo.entrypoints=websecure
      - traefik.http.routers.bokydo.tls.certresolver=letsencrypt
      - traefik.http.services.bokydo.loadbalancer.server.port=8080
```

---

## Nginx

Disable proxy buffering so live SSE updates (`/api/v1/sync/events`) stream immediately, and forward `Host`, `X-Real-IP`, `X-Forwarded-For`, and `X-Forwarded-Proto`:

```nginx
server {
  listen 443 ssl http2;
  server_name tasks.example.com;

  # ssl_certificate ...;
  # ssl_certificate_key ...;

  client_max_body_size 32m;

  location /api/v1/sync/events {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Connection '';
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 3600s;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }

  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```
