# Execution service (Judge0)

Candidate code never runs in the API process. The API only sends HTTP requests to this service
(`services/codeRunner.js`), which runs each submission in a throw-away sandbox.

## Requirement -> where it is enforced

| Requirement | Enforced by |
|---|---|
| Isolated environment | Judge0 runs every submission in its own `isolate` sandbox. Run Judge0 on a **separate host** from the API and MongoDB. |
| Never run student code on the main server | `codeRunner.js` has no `child_process`/`eval`. In production it refuses to start a run unless `JUDGE0_URL` is set (not the shared public instance). |
| CPU limit | `cpu_time_limit` sent with every submission (question limit x language factor), capped by `MAX_CPU_TIME_LIMIT`. |
| Memory limit | `memory_limit` + `stack_limit` per submission, capped by `MAX_MEMORY_LIMIT`. |
| Execution timeout | `wall_time_limit` per submission (always >= CPU limit), capped by `MAX_WALL_TIME_LIMIT`. Result is "Time limit exceeded". |
| No filesystem access | The program only sees its own temporary box directory; `max_file_size` caps what it can write. System paths are read-only inside isolate. |
| No network access | `enable_network: false` on every submission, and `ENABLE_NETWORK=false` / `ALLOW_ENABLE_NETWORK=false` on the server so it cannot be switched on. |
| Kill runaway processes | isolate kills the whole box at the time limit; `max_processes_and_or_threads` (30) stops fork bombs. |
| Separate service | This folder: its own compose file, database, queue and secret. |

Defence in depth you should add outside this repo: a firewall rule so only the API host reaches port 2358, and a
deny-all egress rule on the Judge0 host. The Judge0 containers are `privileged`, so treat that host as untrusted.

## Deploy

```bash
cd deploy/judge0
cp judge0.conf.example judge0.conf        # set AUTHN_TOKEN, REDIS_PASSWORD, POSTGRES_PASSWORD
docker compose up -d
curl -H "X-Auth-Token: <AUTHN_TOKEN>" http://<host>:2358/system_info
```

### Running next to the API on one Docker host

Both stacks join the external network `idolhire-net` (`docker network create idolhire-net`, once). The API's
`docker-compose.yml` then reaches Judge0 as `http://judge0:2358`; only `JUDGE0_AUTH_TOKEN` (= `AUTHN_TOKEN` in `judge0.conf`)
must be in the API's `.env`.

On separate hosts, in the API's `.env`: `JUDGE0_URL=http://<host>:2358` and `JUDGE0_AUTH_TOKEN=<AUTHN_TOKEN>`.

Known host gotcha (from memory of Judge0 1.13's docs, verify on your OS): Judge0 1.13 needs **cgroup v1**. Ubuntu 22.04+
and recent Debian default to v2, so add `systemd.unified_cgroup_hierarchy=0` to the kernel command line and reboot,
or the sandbox fails to start ("Internal Error" on every run).

## Capacity

A final submit is up to 20 runs. Java and C++ compile once per run, so submit time is roughly
(runs x compile time) / workers. Raise `COUNT` (workers) on a bigger machine, and keep `MAX_QUEUE_SIZE` well above
the number of candidates likely to finish together. If the runner is down or busy at submit time, the answer is
still saved and graded again at the final submit (existing retry behaviour).

## Keeping the database small
Judge0 stores every submission (source code, input, output) in its Postgres. The API deletes each one right after reading
its result (`ENABLE_SUBMISSION_DELETE=true` in `judge0.conf`; restart Judge0 after changing it). Anything that slipped
through (an API crash mid-run, or rows from before this was on) can be purged with:

```sh
docker compose exec db psql -U judge0 judge0 -c "DELETE FROM submissions WHERE created_at < now() - interval '1 day'"
docker compose exec db psql -U judge0 judge0 -c "VACUUM (ANALYZE) submissions"
```

Run it from cron if the table keeps growing.
