# Running IdolHire with Docker on Windows

All commands are for **PowerShell**. To open it in the right folder: open the folder in File Explorer, click the address bar, type `powershell`, press Enter.

## 0. One-time setup

1. Install **Docker Desktop** (tick "Use WSL 2" during setup) and restart Windows. If it complains about virtualization, enable *Virtualization / SVM* in your BIOS.
2. Open Docker Desktop and wait until it says **Engine running**.
3. Check it works:
   ```powershell
   docker --version
   docker compose version
   ```

## 1. API + database

Run everything from the backend folder (the one containing `server.js`, `Dockerfile` and `docker-compose.yml`).

1. Create your settings file:
   ```powershell
   copy .env.example .env
   notepad .env
   ```
2. Fill in at least:
   ```
   NODE_ENV=development
   JWT_SECRET=a-random-string-of-32-or-more-letters-and-numbers
   GOOGLE_CLIENT_ID=your-google-client-id
   CLIENT_ORIGIN=http://localhost:5173
   AI_SERVICE_URL=...
   AI_SERVICE_KEY=...
   MONGODB_URI=...
   ```
   - `CLIENT_ORIGIN` must match your frontend address exactly, with no trailing slash.
   - Avoid the `$` character in any value. Docker reads `$` as a variable and silently cuts the value (you'd see `The "Z" variable is not set`). Use letters and numbers, or write `$$`.
3. **Which database?** `docker-compose.yml` has a bundled MongoDB container that starts empty. To use your own database instead (Atlas or one already holding your data), delete the `MONGODB_URI: mongodb://mongo:27017/idolhire` line under `api` → `environment` in `docker-compose.yml`. Then:
   - Atlas (`mongodb+srv://...`): nothing else to change. Make sure your IP is allowed under *Network Access* in Atlas.
   - MongoDB on this PC: inside Docker `localhost` means the container itself, so use `mongodb://host.docker.internal:27017/<dbname>`.
4. Start it:
   ```powershell
   docker compose up -d --build
   ```
   The first run takes a few minutes while images download.
5. Check:
   ```powershell
   docker compose ps
   curl.exe http://localhost:8000/api/health
   ```
   Both containers should be `Up`, and the health check should show `"db":"connected"`.
6. First time with an empty database only: `docker compose exec api npm run seed`

## 2. Frontend

In the frontend folder, in a second PowerShell window:
```powershell
npm install
npm run dev
```
Open the address it prints (usually `http://localhost:5173`). Make sure the frontend's API URL points to `http://localhost:8000`.

## 3. The code runner (Judge0)

The coding questions run candidate code through Judge0. You have three options.

### Option A: shared public Judge0 (recommended for local development)

Do nothing. With `NODE_ENV=development` and no `JUDGE0_URL` in `.env`, the API uses the shared public service. It is slow and rate-limited, so wait a minute and retry if you see "too quickly" errors. In `NODE_ENV=production` the API refuses it on purpose.

### Option B: your own Judge0 on Windows (may not work)

Judge0 needs **cgroup v1**, and recent Docker Desktop / WSL versions often run cgroup v2 and ignore the setting below. Check first:
```powershell
docker info | findstr /i cgroup
```
If it says `Cgroup Version: 2`, try this once:

1. Create `C:\Users\<you>\.wslconfig` (name it exactly that, not `.wslconfig.txt`) containing:
   ```
   [wsl2]
   kernelCommandLine = cgroup_no_v1=none systemd.unified_cgroup_hierarchy=0
   ```
2. Update and restart everything:
   ```powershell
   wsl --update
   wsl --shutdown
   ```
   Quit Docker Desktop from the tray icon, wait 10 seconds, start it again, and re-run `docker info | findstr /i cgroup`.

If it **still says 2**, stop: Judge0 will fail with "Internal Error" on every run. Use Option A locally and Option C for production.

If it says **1**, continue:

1. Create the Judge0 config with random secrets (from the backend folder):
   ```powershell
   cd deploy\judge0
   copy judge0.conf.example judge0.conf
   function R { -join ((48..57)+(65..90)+(97..122) | Get-Random -Count 40 | ForEach-Object {[char]$_}) }
   $t = R
   (Get-Content judge0.conf) `
     -replace '^AUTHN_TOKEN=.*',"AUTHN_TOKEN=$t" `
     -replace '^REDIS_PASSWORD=.*',"REDIS_PASSWORD=$(R)" `
     -replace '^POSTGRES_PASSWORD=.*',"POSTGRES_PASSWORD=$(R)" | Set-Content judge0.conf
   $t
   ```
   The last line prints your token; copy it.
2. Start Judge0 (optionally change `"2358:2358"` to `"127.0.0.1:2358:2358"` in its `docker-compose.yml` first, so only this PC can reach it):
   ```powershell
   docker compose up -d
   docker compose ps
   curl.exe -H "X-Auth-Token: <token>" http://localhost:2358/system_info
   ```
   All four services (`server`, `workers`, `db`, `redis`) should be `Up`, and the last command should answer with JSON.
3. Add to the backend `.env`:
   ```
   JUDGE0_URL=http://host.docker.internal:2358
   JUDGE0_AUTH_TOKEN=<token>
   ```
4. Restart the API from the backend folder:
   ```powershell
   cd ..\..
   docker compose up -d
   ```

Never use this layout in production: Judge0 runs privileged containers and must not share a machine with your API or database.

### Option C: production (Judge0 on a separate Linux server)

Use a small Ubuntu or Debian VPS (2 vCPUs / 4 GB RAM or more) that you reach over SSH.

1. Install Docker: `curl -fsSL https://get.docker.com | sh`
2. Set cgroup v1: add `systemd.unified_cgroup_hierarchy=0` to `GRUB_CMDLINE_LINUX` in `/etc/default/grub`, run `sudo update-grub`, reboot.
3. Copy the `deploy/judge0` folder to the server (for example with `scp -r deploy\judge0 user@server:~/judge0` from PowerShell), then on the server:
   ```bash
   cd ~/judge0
   ./setup.sh            # creates judge0.conf with random secrets and prints the API settings
   docker compose up -d
   ```
4. Firewall: allow port 2358 **only** from the API host, and block outbound traffic from this server.
5. On the API host set `NODE_ENV=production`, `JUDGE0_URL=http://<judge0-private-ip>:2358` and `JUDGE0_AUTH_TOKEN=<printed token>`, then rebuild the API: `docker compose up -d --build`.

## 4. Going live

- Put HTTPS in front of the API (a reverse proxy such as Caddy or nginx) and set `API_PUBLIC_URL` to the public https address.
- Set `NODE_ENV=production`, a strong `JWT_SECRET` and the real `CLIENT_ORIGIN`.
- Use a managed MongoDB (such as Atlas) or a persistent volume with backups.

## Everyday commands

| What | Command |
| --- | --- |
| Start | Open Docker Desktop, then `docker compose up -d` |
| Start after changing code or `.env` | `docker compose up -d --build` |
| Check status | `docker compose ps` |
| Logs | `docker compose logs api --tail 50` (add `-f` to follow) |
| Restart the API only | `docker compose restart api` |
| Stop (data stays) | `docker compose down` |
| Stop and delete the bundled database | `docker compose down -v` (careful) |

## Troubleshooting

- **`no such service: api`**: you're in the wrong folder (probably `deploy\judge0`). Go to the folder with `server.js` and run `docker compose config --services`; you should see `api` and `mongo`.
- **API keeps restarting**: run `docker compose logs api --tail 20`. Usual causes: a missing or too-short value in `.env`, or a wrong-case filename (see next item).
- **`Cannot find module` in the logs**: Linux is case-sensitive but Windows isn't. Rename the file so its capitalization matches exactly what the code requires (for example `models/sessionLog.js`).
- **Everything returns 200 but no data**: the API is connected to the empty bundled database. See step 1.3 above.
- **`The "Z" variable is not set`**: a value in `.env` contains `$`. Remove it or write `$$`.
- **"Port is already allocated"**: another program uses port 8000. Close it, or change `"8000:8000"` to `"8001:8000"` in `docker-compose.yml` (then use port 8001).
- **Docker commands fail with a pipe or daemon error**: Docker Desktop isn't running yet. Start it and wait for "Engine running".