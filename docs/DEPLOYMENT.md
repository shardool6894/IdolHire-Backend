# Deploying IdolHire (Docker, step by step)

You need two machines (or one machine for local testing): **API host** (API + MongoDB) and **Judge0 host** (runs candidate code).

## 1. Judge0 host (do this first)
1. Install Docker (`curl -fsSL https://get.docker.com | sh`).
2. Judge0 1.13 needs cgroup v1. On Ubuntu 22.04+/recent Debian add `systemd.unified_cgroup_hierarchy=0` to
   `GRUB_CMDLINE_LINUX` in `/etc/default/grub`, run `sudo update-grub`, reboot.
3. Copy the `deploy/judge0` folder to the host, then:
   ```bash
   ./setup.sh            # writes judge0.conf with random secrets, prints the API settings
   docker compose up -d
   curl -H "X-Auth-Token: <token>" http://localhost:2358/system_info   # should answer with JSON
   ```
4. Firewall: allow port 2358 **only** from the API host, and block outbound traffic from this host.

## 2. API host
1. Install Docker, copy the repo, then `cp .env.example .env` and fill in:
   `JWT_SECRET` (32+ random chars), `GOOGLE_CLIENT_ID`, `CLIENT_ORIGIN` (your frontend URL, no trailing slash),
   `AI_SERVICE_URL`, `AI_SERVICE_KEY`, `NODE_ENV=production`, and the two lines `setup.sh` printed
   (`JUDGE0_URL`, `JUDGE0_AUTH_TOKEN`).
2. `docker compose up -d --build`
3. Check: `curl http://localhost:8000/api/health` should show `"db":"connected"`.
4. Put HTTPS in front (Caddy or nginx) and set `API_PUBLIC_URL` to the public https URL.

## Everyday commands
- Logs: `docker compose logs -f api`
- Update: `git pull && docker compose up -d --build`
- Stop: `docker compose down` (data stays; add `-v` only if you want to delete the database)

## Local testing on one laptop
Run both compose files on the same machine and use `JUDGE0_URL=http://host.docker.internal:2358`
(Linux: add `extra_hosts: ["host.docker.internal:host-gateway"]` to the api service). Never do this in production.
