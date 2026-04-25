# VPS deployment (Docker)

## What you get

- **Multi-stage `Dockerfile`** at the repo root: builds `admin-web`, `vendor-web`, and `backend`, then runs Nest with static SPAs under `/admin` and `/`.
- **`deploy/docker-compose.yml`**: MySQL 8.4 + API on port `API_PORT` (default `3000`).
- **`deploy/nginx/indochina.conf`**: Example host Nginx reverse proxy + TLS (Certbot).

## Quick start

1. On the VPS, install [Docker Engine](https://docs.docker.com/engine/install/) and [Compose plugin](https://docs.docker.com/compose/install/linux/).

2. Clone the repository and create env file:

   ```bash
   cd deploy
   cp env.example .env
   ```

3. Edit `.env`: set `DB_PASSWORD`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `APP_URL`, and `CORS_ORIGIN` to your public site URL (same origin as the browser).

4. Build and start:

   ```bash
   docker compose up -d --build
   ```

5. Run migrations (first deploy or after backend schema changes):

   ```bash
   docker compose exec api sh -c "cd /app && npx typeorm migration:run -d dist/database/data-source.js"
   ```

   (Requires a successful build; `data-source` path matches `apps/backend` compile output.)

6. Health check: `curl -sSf http://127.0.0.1:3000/api/v1/health`

## TLS + Nginx

Expose only Nginx on 80/443; keep the API on `127.0.0.1:3000`. Use `deploy/nginx/indochina.conf` as a template, replace `your-domain.com`, obtain certificates with Certbot, then reload Nginx.

## Deploy from your laptop over SSH (no registry)

Build the image locally, `docker save` → gzip → SSH → `docker load` on the VPS, then `docker compose` with a **pre-built image** (no source clone required on the server beyond `deploy/`).

1. **One-time on the VPS**: install Docker + Compose, create the app directory and env:

   ```bash
   sudo mkdir -p /opt/indochina-pos/deploy
   sudo chown "$USER:$USER" /opt/indochina-pos -R
   cd /opt/indochina-pos/deploy
   cp env.example .env   # copy from repo after first clone, or scp from laptop
   nano .env             # DB_PASSWORD, JWT_*, CORS_ORIGIN, APP_URL, …
   ```

2. **On your laptop** (repository root):

   ```bash
   cp deploy/env.deploy.example deploy/.env.deploy
   # edit deploy/.env.deploy — DEPLOY_HOST, DEPLOY_USER, DEPLOY_REMOTE_PATH, IMAGE_NAME
   chmod +x deploy/deploy-to-vps.sh
   ./deploy/deploy-to-vps.sh
   # or: npm run deploy:vps
   ```

   The script builds `Dockerfile`, transfers the image to the VPS, syncs `deploy/docker-compose.vps-image.yml`, and runs `docker compose -f docker-compose.vps-image.yml up -d` with `API_IMAGE` set.

3. **Migrations** (on the VPS after deploy):

   ```bash
   ssh user@host 'docker exec indochina-api sh -c "cd /app && npx typeorm migration:run -d dist/database/data-source.js"'
   ```

Optional: add your SSH key with `ssh-copy-id user@vps` so `BatchMode` succeeds.

## Operations

- Logs: `docker compose logs -f api`
- Restart API: `docker compose restart api`
- **Build on VPS instead**: `git pull` in repo on server → `docker compose -f docker-compose.yml up -d --build` (uses `Dockerfile` on the server; no `deploy-to-vps.sh`).

## Deploy without Docker (Node + PM2 + SSH)

Build **locally**, push **`dist`**, **`static`**, **`package.json`**, and **`.env`** (from your rsync source) with `rsync`, run **`npm install --omit=dev`** on the VPS, then **PM2**: if the app name already exists (`pm2 describe`), **`pm2 restart`**; otherwise **`pm2 start dist/main.js --name …`** and **`pm2 save`**. MySQL (or any DB) runs where you already have it.

Set **`PM2_APP_NAME`** in `deploy/.env.deploy` (default `indochina-api`). To use **systemd** instead, set **`USE_SYSTEMD=1`** and install the unit below.

### One-time VPS setup

1. Install **Node.js 22+** and **npm** (e.g. [NodeSource](https://github.com/nodesource/distributions) or `nvm`). If `npm install` fails on native addons (e.g. `bcrypt`), install build tools: `sudo apt install -y build-essential python3` on Debian/Ubuntu.

2. Create user and app tree (example):

   ```bash
   sudo useradd -r -m -s /bin/bash deploy || true
   sudo mkdir -p /opt/indochina-pos/current
   sudo chown -R deploy:deploy /opt/indochina-pos
   ```

3. Install **PM2** globally and enable boot persistence (run as `deploy`):

   ```bash
   sudo npm install -g pm2
   pm2 startup
   # follow the printed sudo command, then: pm2 save
   ```

4. **Env file** under the app dir (the deploy script rsyncs a local env file to `remote/current/.env` — adjust the script’s source if needed):

   Set `DB_HOST`, `JWT_*`, `CORS_ORIGIN`, `APP_URL`, `PORT=3000`, etc.

5. **(Optional) systemd instead of PM2**: install `deploy/systemd/indochina-api.service`, set **`USE_SYSTEMD=1`** in `.env.deploy`, and allow passwordless `systemctl restart` for `deploy` if you use sudo in the script.

### Each deploy from your laptop

```bash
cp deploy/env.deploy.example deploy/.env.deploy
# edit: DEPLOY_HOST, DEPLOY_USER, DEPLOY_REMOTE_PATH, PM2_APP_NAME (optional)
chmod +x deploy/deploy-to-vps-node.sh
./deploy/deploy-to-vps-node.sh
# or: npm run deploy:vps:node
```

Optional: `RUN_MIGRATIONS=1` in `.env.deploy` to run TypeORM migrations on the server after install.

Health check:

```bash
ssh deploy@your-vps 'curl -sSf http://127.0.0.1:3000/api/v1/health'
```

Put **Nginx** in front using `deploy/nginx/indochina.conf` (same as Docker flow).

## CI

The workflow `.github/workflows/docker-build.yml` builds the image on pushes to `main` to catch broken Docker builds early.
