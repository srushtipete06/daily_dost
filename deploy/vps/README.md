# VPS release deployment

Tagged releases build and push the API and web images to GitHub Container Registry, then deploy them
to the Docker Compose VPS. The release workflow runs the normal CI workflow first. On the VPS it
pulls both images, starts/checks Postgres and Redis, runs migrations, provisions the restricted
`crm_app` password, and only then updates the API and web services. A migration failure stops the
release before either application image is activated.

## One-time VPS setup

Use a Linux/amd64 VPS with Docker Engine and the Docker Compose plugin. Create a deploy directory
writable by the SSH deploy user (default `/opt/simplecrm`) and install the two environment files:

```sh
sudo mkdir -p /opt/simplecrm
sudo chown "$USER":"$USER" /opt/simplecrm
cp deploy/vps/.env.example /opt/simplecrm/.env
cp deploy/vps/.env.api.example /opt/simplecrm/.env.api
chmod 600 /opt/simplecrm/.env /opt/simplecrm/.env.api
```

Set `APP_DOMAIN` to the public DNS name pointed at the VPS. Set `IMAGE_PREFIX` to
`ghcr.io/dhanashreee194/daily_dost`. The workflow publishes the API and web images as
`ghcr.io/dhanashreee194/daily_dost-api` and `ghcr.io/dhanashreee194/daily_dost-web`. Generate
independent 64-character hexadecimal values for
`POSTGRES_PASSWORD`, `CRM_APP_PASSWORD`, and `ENCRYPTION_KEY` with `openssl rand -hex 32`.
`CRM_APP_PASSWORD` is applied after each successful migration; the API receives only its restricted
database URL, not the database-admin credential. Fill in the required production mail, WhatsApp,
Sentry, JWT, and metrics values. Until configured, leave AI disabled with `AI_PROVIDER=none`.

Allow inbound TCP 80/443 (and UDP 443 for HTTP/3) and SSH from the GitHub Actions runner or a
trusted deployment network. Postgres and Redis are on an internal Docker network and have no
published host ports. Back up the named Postgres volume before release deployments; migrations are
forward-only and must remain compatible with the running version. See
[BACKUP-RUNBOOK.md](./BACKUP-RUNBOOK.md) for the automated PostgreSQL PITR backup setup (`db-backup`,
WAL archiving) and the non-destructive restore drill (`scripts/restore-pitr-drill.sh`).

## GitHub configuration

Create a GitHub Actions environment named `production`. Add these environment secrets:

- `VPS_HOST` — VPS hostname or IP.
- `VPS_USER` — SSH deploy user with Docker access and write permission to the deploy directory.
- `VPS_SSH_PRIVATE_KEY` — private key for that user.
- `VPS_KNOWN_HOSTS` — preverified `known_hosts` line for the VPS; do not fetch it dynamically in CI.
- `GHCR_USERNAME` — account allowed to pull the repository's images.
- `GHCR_READ_TOKEN` — read-only `read:packages` token for that account.

Optional environment variables: `VPS_DEPLOY_PATH` (defaults to `/opt/simplecrm`) and
`VPS_SSH_PORT` (defaults to `22`). Configure environment reviewers/branch protection as appropriate.
Do not put production credentials in repository files or workflow YAML.

## Releasing

Push a semantic version tag from a commit on `main`, for example `v1.2.3`. The workflow rejects
malformed tags and commits not reachable from `main`. It builds Linux/amd64 API and web images with
the version and source revision in OCI labels; the web image also serves `/version.json`. The API
uses the same tag as its Sentry release.

The workflow uploads `compose.yml` without overwriting the VPS environment files. It logs into
GHCR only for pulling the new images, runs the database migration gate, then updates the services
and creates a GitHub Release. A failed migration leaves the existing API/web containers running.

For an existing database, ensure the configured `POSTGRES_USER` and `POSTGRES_DB` match its
administrative credentials. The migration step updates the `crm_app` password to `CRM_APP_PASSWORD`
before the API is restarted. The configured `DATABASE_URL` is assembled by Compose from that value.

## Release verification (B30)

After a release deploy, confirm the web release is serving correctly:

- `https://$APP_DOMAIN/` serves the web app (Caddy terminates HTTPS on 443; HTTP on 80 is also accepted).
- `https://$APP_DOMAIN/version.json` returns `{ "version": "<tag>", "revision": "<sha>" }` — the versioned build from the release tag.
- `https://$APP_DOMAIN/v1/...` API calls reach the API container through Caddy's `/v1/*` reverse proxy. The web derives the API base from `window.location.origin` when `VITE_API_URL` is unset, so no build-time secret is required.
- `docker compose --env-file .env -f compose.yml ps` shows `api` and `web` healthy.

The VPS environment files (`.env`, `.env.api`) must exist on the VPS with real values (`APP_DOMAIN`, `IMAGE_PREFIX`, `RELEASE_VERSION`, `CRM_APP_PASSWORD`, etc.) before the first release. Placeholder values in `deploy/vps/*.example` are not production credentials and must not be committed.
