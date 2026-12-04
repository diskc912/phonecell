# MiniCloud

MiniCloud deploys static sites from GitHub or direct file uploads and serves versioned releases over HTTPS. The phone stores users, projects, sessions, deployment history, and the queue in SQLite. Google sign-in uses the existing Firebase Authentication project. Nginx serves the active release for each hostname.

## Run on Termux

Use Node 24 or newer, npm, Git, Bash, GNU coreutils, `flock`, runit, and Nginx. Install `jpegoptim`, `optipng`, and `gifsicle` for image optimization in local administrator builds. Run the application and builds as the Termux user. Keep the Git checkout separate from the runtime directory so updates cannot replace deployments or secrets.

```bash
cd ~/minicloud
npm ci --omit=dev --ignore-scripts
export MINICLOUD_BASE="$HOME/phonecel"
node scripts/minicloud.js status
```

`MINICLOUD_BASE` defaults to `~/phonecel`. Provision optional configuration in `~/phonecel/secrets/minicloud.env`, mode `600`. The default public origin is `https://panel.imnowhereinthe.space`, the default project domain is `imnowhereinthe.space`, and the default loopback ports are `3002` for dashboard and `3001` for webhooks. `MINICLOUD_ORIGIN`, `MINICLOUD_DOMAIN`, `MINICLOUD_DASHBOARD_PORT`, and `MINICLOUD_WEBHOOK_PORT` override those defaults. Use the same runtime directory for all three Node services.

### Stage and supervise

For a private staging test, run the commands in separate terminals. Use the same staging directory and keep it on the Termux app filesystem.

```bash
cd ~/minicloud
export MINICLOUD_BASE="$HOME/minicloud-staging"
export MINICLOUD_ORIGIN=http://localhost:3102
export MINICLOUD_DASHBOARD_PORT=3102 MINICLOUD_WEBHOOK_PORT=3101
bash scripts/service.sh dashboard
bash scripts/service.sh webhook
bash scripts/service.sh worker
```

On production, point the dashboard and webhook runit `run` files at `bash "$HOME/minicloud/scripts/service.sh" dashboard` and `bash "$HOME/minicloud/scripts/service.sh" webhook` respectively, using `exec` in the run script. A new `phonecel-worker/run` uses the same command with `worker`. Make the run files executable. Back up the current runit files before switching them. Enable the worker after the checkout and runtime configuration are in place.

```bash
sv status nginx phonecel-dashboard phonecel-webhook phonecel-worker
sv restart phonecel-dashboard phonecel-webhook phonecel-worker
node scripts/minicloud.js status
```

Use the existing Nginx runit startup (`-c ~/phonecel/nginx.conf`, `-p ~/phonecel/`, `daemon off;`). Before adopting the checked-in Nginx change, validate it with `nginx -t -c "$HOME/minicloud/nginx.conf" -p "$HOME/phonecel/"`. Google sign-in needs the public panel hostname in Firebase's authorized domains. Verify an interactive Google sign-in, refresh, and sign-out during cutover. Keep the previous run scripts and configs available for rollback. Android boot recovery can use Termux:Boot to start the Termux services supervisor after unlock. Test an actual reboot separately.

### Public gateway

See [the architecture](ARCHITECTURE.md) for the production Contabo and Tailscale route. To diagnose a public outage, check `https://panel.imnowhereinthe.space/health`, then run `systemctl status phonecel-origin` and `journalctl -u phonecel-origin -n 30` on Contabo. Repeated SSH connection timeouts mean the gateway cannot reach the phone over Tailscale. On the phone, check the VPN connection and use `curl -fsS http://127.0.0.1:3002/health` to check the dashboard locally. The gateway service reconnects when the phone becomes reachable again.

### Account access and deployments

Users are created on their first verified Google sign-in. The local operator can promote or disable accounts by Firebase UID. Blocking an account invalidates its MiniCloud sessions immediately.

```bash
cd ~/minicloud
node scripts/minicloud.js users
node scripts/minicloud.js grant-admin FIREBASE_UID
node scripts/minicloud.js revoke-admin FIREBASE_UID
node scripts/minicloud.js disable-user FIREBASE_UID
node scripts/minicloud.js enable-user FIREBASE_UID
```

Alternatively, set `MINICLOUD_ADMIN_UID` before that specific account's first sign-in. Signed-in members manage their own projects. Administrators see every project and its owner, and can remove projects from the dashboard.

From **Projects**, choose **New project**, paste the GitHub repository URL, add any environment variables, and select **Create deployment**. MiniCloud uses the repository name and default branch and shows the URL, status, and logs in the project. Static deployments need an `index.html`. MiniCloud builds Vite, Astro, Create React App, and other npm projects that generate static files. Use **Output folder** under **Advanced settings** when output lives outside the usual `dist`, `build`, or `out` folders.

For a prebuilt site, choose **Upload site** and drop a folder with `index.html` at its root, such as `dist`, or a single HTML file. Site files can total up to 99 MB. Use **Upload new version** to deploy another set of files at the same URL.

Builds compress larger JPEG, PNG, and GIF files before publishing. URLs and image dimensions stay the same. JPEGs use a quality cap of 82, while PNG and GIF optimization preserves the image data. Images keep their original bytes when an encoder cannot reduce them within the build budget.

Use **Advanced settings** to override the branch, name, or build settings. Set **Project folder** for a frontend in a subdirectory if automatic detection cannot find it. Install commands, build commands, and the output folder use that folder as their starting point. The build must produce `index.html`. **Redeploy** builds the current branch tip. **Rollback** activates a successful earlier release. **Delete project** removes its releases, live link, logs, and database entries. **Cancel deletion** is available while the request is queued.

Existing release trees can be registered without rebuilding them. Verify the repository and branch associated with each existing site first. An administrator can adopt the existing demo before transferring its webhook to the new receiver.

```bash
node scripts/minicloud.js adopt FIREBASE_UID demo https://github.com/diskc912/phonecel-demo main
```

### GitHub App

Configure the existing `phonecel` App (ID `5531334`) with metadata and contents read access, push events, and the installation events that GitHub provides to apps. Set the User Authorization callback to `https://panel.imnowhereinthe.space/github/callback` and the webhook endpoint to `https://hooks.imnowhereinthe.space/webhook`. Set `MINICLOUD_GITHUB_CLIENT_ID` in `minicloud.env` and provision these files under `~/phonecel/secrets/` with mode `600`.

| File | Purpose |
| --- | --- |
| `minicloud-github-app.pem` | GitHub App key for short-lived, repo-scoped installation tokens |
| `minicloud-github-client-secret` | User OAuth code exchange |
| `minicloud-github-webhook` | GitHub App signature verification |
| `github-webhook` | Existing legacy public repository webhook secret |

Use a distinct App webhook secret. The Settings page links to App installation and user authorization. Select repositories in GitHub, then use **Connect installed account** in MiniCloud. Reconnect after adding repositories or changing access. The dashboard matches pasted URLs against connected repositories. Existing public repository hooks use the legacy secret and the registered repository table.

### VPS runner for members

Run `scripts/runner/serve.py` on the VPS under a dedicated rootless Podman account with cgroup v2 and a persistent user systemd session. Install `serve.py`, `build.cjs`, and `scripts/optimize-images.cjs` together in a root-owned directory. Build the runner image from `scripts/runner/Containerfile` and store its local image ID with its `sha256:` prefix in a root-owned `image-id` next to them. Install `scripts/runner/containers.conf` in the build account's Podman configuration directory.

Give the phone a dedicated SSH key and restrict its authorized-key entry on the VPS to the phone's Tailscale address, the forced `serve.py` command, and OpenSSH's `restrict` option. On the phone store the private key at `~/phonecel/secrets/minicloud-runner` and the verified VPS host key at `~/phonecel/secrets/minicloud-runner-known-hosts`, both mode `600`. Set `MINICLOUD_RUNNER_HOST` in `minicloud.env` to the runner's `user@tailnet-address` and restart the dashboard and worker. The VPS uses Git to fetch the requested commit directly. The phone uses `python3` and OpenSSH to validate the returned static files and reuse matching local assets.

The runner handles dependency downloads through a proxy for the public npm registry and supported GitHub package hosts. Repository builds that need another registry or live network access can move those requests to application runtime or use a compatible dependency source. Local static publishing remains available to members when the runner is unconfigured.

### Back up and restore

Use a private backup directory. The SQLite backup command produces a consistent snapshot with the write-ahead log included. The environment encryption key and other service credentials belong in separate protected secret storage. The SQLite snapshot requires the same environment key to restore stored variables.

```bash
umask 077
backup_dir=$(mktemp -d "$HOME/.minicloud-backup.XXXXXXXX")
node "$HOME/minicloud/scripts/minicloud.js" backup-db "$backup_dir/minicloud.sqlite"
cd "$HOME/phonecel"
tar -czf "$backup_dir/runtime.tar.gz" nginx.conf projects live releases
gzip -t "$backup_dir/runtime.tar.gz"
```

For a point-in-time backup of both database and releases, pause the worker and writes before taking the snapshots. Record the Git commit and copy the runit launch files to the protected backup, reviewing them for embedded secrets. For restoration, stop the three MiniCloud services, restore the snapshot and release tree together, and provision their original secrets. Archive the current DB and SQLite sidecars before replacing the main database. Restart the services and verify the current release, login, and queue. Restore into a separate runtime directory first. Keep a protected off-device copy to cover loss of the phone.

## Tests

```bash
npm test
node scripts/smoke-termux.js
```

The Termux smoke test deploys the public demo repository and a local Vite/React fixture through the real worker into a temporary runtime. It signs fixture webhooks, verifies the exact Git commit, fails a build, rolls back, restarts the dashboard, and deletes the fixture. It uses test authentication. Record actual provider sign-in and GitHub App installation tests separately during cutover.

See [architecture](ARCHITECTURE.md) for the runtime and its security boundaries.
