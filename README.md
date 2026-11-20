# Dashboard

A small web dashboard showing TH Jira tickets closed this month (Netherlands & Spain reporters), plus live stats from the host machine.

- **Backend:** Python + FastAPI (`app/main.py`), JSON API under `/api/*`
- **Frontend:** plain HTML/CSS/JS (`app/static/`), no build step
- **Runs in:** Docker Compose

## Run on the VM

1. Install Docker (one time only):
   ```bash
   curl -fsSL https://get.docker.com | sudo sh
   sudo usermod -aG docker $USER   # then log out and back in
   ```
2. Configure:
   ```bash
   cp .env.example .env   # edit if you like
   ```
3. Start:
   ```bash
   docker compose up -d --build
   ```
4. Open `http://<vm-ip>:8080` in a browser.

## Connect Jira

1. In Jira, create a **Personal Access Token**: click your avatar → **Profile** → **Personal Access Tokens** → **Create token**.
2. On the VM, put it in `.env`:
   ```
   JIRA_URL=https://jira.nutanix.com
   JIRA_TOKEN=<your token>
   ```
3. Apply it: `docker compose up -d`

The query is in `app/jira.py` (`DEFAULT_JQL`). To use a different one without changing code, set `JIRA_JQL` in `.env`.
Results are cached for 5 minutes (`JIRA_CACHE_SECONDS`). The **Refresh** button on the page skips the cache.

## Update after new code is pushed

```bash
git pull && docker compose up -d --build
```

## Useful commands

```bash
docker compose ps              # is it running?
docker compose logs -f         # live logs
docker compose down            # stop
curl localhost:8080/api/health # quick check
```

## API

| Endpoint      | Returns                              |
|---------------|--------------------------------------|
| `/api/health` | `{"status": "ok"}`                   |
| `/api/system` | CPU, memory, disk, uptime, host info |
| `/api/jira`   | Ticket counts, per-day / per-assignee breakdown, ticket list (`?refresh=true` skips cache) |
