# Dashboard

A small web dashboard. It shows live stats from the host machine (CPU, memory, disk, uptime). Jira widgets come later.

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
