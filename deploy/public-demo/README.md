# The public demo (demo.tessick.com)

The files for the demo on the internet that tessick.com's "Try the demo" links to. It runs Tessick in public demo mode (`TESSICK_DEMO=public`, `apps/server/src/demo/publicDemo.ts`):

- **Sign-in:** visitors sign in as the shared account `demo` / `tessick-public-demo`, which the sign-in page shows.
- **What visitors can do:** a Test Lead's work (cases, approvals, plans, runs, results, reports, imports, exports, API tokens), plus creating projects.
- **What they can't do:** webhooks, report emails, administration, or deleting projects. They also can't change the account's password, username or email, and wrong passwords never lock it.
- **Starting over:** every night at 04:00 UTC, the demo starts over with an empty database, the Report Demo project, and the latest published image.

It's for trying Tessick only. Everything in it is public, so it never holds real data.

| File | Where it goes on the server | What it does |
| --- | --- | --- |
| `compose.yml` | `/opt/tessick-demo/compose.yml` | Tessick (public demo mode, evidence files up to 2 MB) and PostgreSQL, listening only on 127.0.0.1:3001 |
| `reset.sh` | `/opt/tessick-demo/reset.sh` | Starts the demo over: pulls the latest image, deletes the database and evidence, starts again |
| `tessick-demo-reset.service`, `.timer` | `/etc/systemd/system/` | Run `reset.sh` every night at 04:00 UTC |
| `Caddyfile` | `/etc/caddy/Caddyfile` | HTTPS for demo.tessick.com in front of Tessick |

## The server

- **Machine:** a Hetzner Cloud CPX02 (1 vCPU, 1 GB memory, 20 GB disk) in Helsinki, running Ubuntu 26.04, with a 2 GB swap file.
- **Software:** Docker and Caddy, each from its own official package repository.
- **Firewall:** Hetzner's firewall lets in only SSH (22), HTTP (80), HTTPS (443) and ping.
- **SSH:** keys only. `/etc/ssh/sshd_config.d/00-keys-only.conf` turns off password and keyboard-interactive sign-ins (bots try thousands of passwords a day). If the key is lost, use the console in Hetzner's web console (Rescue → Reset root password first).
- **Updates:** unattended-upgrades installs security updates and restarts the server at 04:30 UTC when one needs it.
- **Size:** if the demo runs short of memory (`free -h`, `docker stats`), resize it to a CPX12 (2 GB) in Hetzner's console; choose "CPU and RAM only" to keep the option of scaling back down.

## Setting it up

From a checkout of this repo, with SSH access to the server as root:

```bash
ssh root@SERVER 'mkdir -p /opt/tessick-demo'
scp compose.yml reset.sh root@SERVER:/opt/tessick-demo/
scp tessick-demo-reset.service tessick-demo-reset.timer root@SERVER:/etc/systemd/system/
scp Caddyfile root@SERVER:/etc/caddy/Caddyfile
ssh root@SERVER 'systemctl daemon-reload && systemctl enable --now tessick-demo-reset.timer && /opt/tessick-demo/reset.sh'
```

Then:

1. **DNS:** at Namecheap, add an A record with host `demo` and the server's IPv4 address. Add an AAAA record with its IPv6 address too, if it has one.
2. **HTTPS:** once `dig +short demo.tessick.com` answers with that address, run `ssh root@SERVER 'systemctl reload caddy'`. Caddy gets the certificate on its own within a minute.
3. **The site:** point tessick.com's "Try the demo" at `https://demo.tessick.com`.

## Running it

- **The admin's password:** made at each reset and printed once in the log. You'll rarely need it, since visitors never do:
  ```bash
  ssh root@SERVER 'cd /opt/tessick-demo && docker compose logs tessick | grep "Admin"'
  ```
- **Start over now:** `ssh root@SERVER /opt/tessick-demo/reset.sh`
- **A new Tessick version:** the next nightly reset pulls the image CI published from `main`. To get it sooner, run the reset by hand.
- **Is it up:** `curl https://demo.tessick.com/api/v1/health`
- **Logs:** `ssh root@SERVER 'cd /opt/tessick-demo && docker compose logs --tail 100 tessick'`
