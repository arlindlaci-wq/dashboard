# Dashboard

A small web dashboard with three tabs:

- **Jira**: TH tickets closed this month (Netherlands & Spain reporters)
- **Assistance requests**: charts and a searchable list from the Google Sheet
- **Server**: live stats from the host machine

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

## Connect the Google Sheet

The sheet is loaded **by the viewer's browser**, not by the VM, because company policy only allows
Apps Script web apps for signed-in Nutanix accounts. So anyone who opens the dashboard in a browser
signed in to Nutanix Google sees the data (they don't need access to the sheet itself).

1. In the sheet: **Extensions → Apps Script**, paste `apps-script/Code.gs`, save.
2. **Deploy → New deployment → Web app**: *Execute as* **Me**, *Who has access* **Anyone within Nutanix Inc**.
3. Copy the `/exec` URL into `.env`:
   ```
   GSHEET_URL=https://script.google.com/macros/s/.../exec
   GSHEET_LINK=https://docs.google.com/spreadsheets/d/.../edit
   ```
4. `docker compose up -d`

After editing the script, use **Deploy → Manage deployments → Edit → Version: New version** to keep the same URL.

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
