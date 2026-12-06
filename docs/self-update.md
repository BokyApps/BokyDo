# Server Self-Update & Update Notifications

BokyDo lets administrators check for ready-to-pull updates and trigger container upgrades directly from **Settings → Administration → Updates** (`/settings/admin/updates`).

## How Ready-to-Pull Detection Works

By design, BokyDo never alerts administrators to incomplete CI builds, draft releases, prereleases, or builds missing the host architecture:

- **Stable channel (`updates.channel: "stable"`, default)**:
  1. Queries the latest GitHub Release (`draft == false && prerelease == false`) with a newer stable `vX.Y.Z` tag.
  2. Verifies against `ghcr.io` that the OCI manifest for that exact tag actually exists (`200 OK`), returns a `sha256` digest, and includes a published image for the running server architecture (`linux/amd64` or `linux/arm64`).
  3. Only when both checks succeed does BokyDo advertise the pinned image (`ghcr.io/bokyapps/bokydo:<tag>@sha256:...`).
- **Edge channel (`updates.channel: "edge"`)**:
  - Verifies the pullable `main` manifest digest and `linux/<arch>` entry in `ghcr.io` and compares `org.opencontainers.image.revision` / digest against the running instance.

Air-gapped deployments can turn off **Automatic update checks** (`updates.autoCheck: false`) in **Settings → Administration → Updates**; manual checks are also blocked if outbound internet access is disabled.

## Enabling One-Click Updates (`Pull & update now`)

To preserve container hardening (`T6`: distroless `nonroot`, read-only rootfs, zero capabilities, no Docker socket inside `app`), the `app` container never touches `/var/run/docker.sock` directly. Instead, deploy the included zero-dependency updater agent (`docker/updater/updater.mjs`) alongside your Compose stack or on the Docker host:

1. Generate a long random bearer token (`openssl rand -hex 32`) and save it (for example in an env file or secret file).
2. Run `node docker/updater/updater.mjs` on an internal bridge network (reachable by service hostname such as `http://updater:9090/v1/update`, never loopback) or behind an internal HTTPS reverse proxy:
   - `UPDATER_TOKEN` or `UPDATER_TOKEN_FILE`: Bearer token (minimum 16 characters).
   - `DOCKER_SOCKET`: Path to Docker Engine socket (default `/var/run/docker.sock`).
   - `BOKYDO_APP_CONTAINER`: Container name to replace (default `bokydo-app-1`).
   - `ALLOWED_IMAGE_PREFIX`: Allowed image repository prefix (default `ghcr.io/bokyapps/bokydo`).
3. Configure BokyDo to talk to the updater using **either**:
   - Environment variables on `app`: `BOKYDO_UPDATER_URL` and `BOKYDO_UPDATER_TOKEN` (or `BOKYDO_UPDATER_TOKEN_FILE`), **or**
   - Admin UI (**Settings → Administration → Updates → External updater**), protected by sudo re-authentication and AES-256-GCM envelope encryption.

When **Pull & update now** is clicked:

1. BokyDo optionally creates an encrypted pre-update backup (`backups.passphrase` required).
2. BokyDo sends a signed POST request with the exact pinned `imageRef` (`...@sha256:...`).
3. `updater.mjs` verifies the bearer token via `crypto.timingSafeEqual`, checks the repository prefix and digest, pulls the image, renames and stops the old container, recreates it with the exact same mounts/env/networks, polls healthcheck up to 45s, and automatically rolls back to the previous container if startup or health checks fail.

### Example `compose.updater.yml` overlay

Create an explicit token file (`chmod 600 updater.token`) generated with `openssl rand -hex 32`, save the overlay below next to `compose.yml`, and start with `docker compose -f compose.yml -f compose.updater.yml up -d`:

```yaml
services:
  app:
    environment:
      BOKYDO_UPDATER_URL: http://updater:9090/v1/update
      BOKYDO_UPDATER_TOKEN_FILE: /run/secrets/updater_token
    secrets:
      - updater_token

  updater:
    image: node:22-bookworm-slim
    command: ['node', '/opt/updater/updater.mjs']
    read_only: true
    security_opt: ['no-new-privileges:true']
    environment:
      UPDATER_TOKEN_FILE: /run/secrets/updater_token
      BOKYDO_APP_CONTAINER: bokydo-app-1
      DOCKER_SOCKET: /var/run/docker.sock
    volumes:
      - ./docker/updater/updater.mjs:/opt/updater/updater.mjs:ro
      - /var/run/docker.sock:/var/run/docker.sock
    secrets:
      - updater_token
    networks: [egress]
    restart: unless-stopped

secrets:
  updater_token:
    file: ./updater.token
```

Alternatively, configure the URL and token in **Settings → Administration → Updates → External updater** instead of mounting `updater_token` into `app`.
