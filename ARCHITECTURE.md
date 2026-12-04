# MiniCloud architecture

```text
Public HTTPS → Contabo Nginx → SSH over Tailscale → phone loopback
              panel :18181  →                       dashboard :3002
              hooks :18182  →                       webhook   :3001
              sites :18180  →                       Nginx     :8080
                                                          │
                                     live/<project> → releases/<project>/<release>

dashboard and webhook → SQLite queue → unprivileged Termux worker → staged release
```

Cloudflare DNS points the project wildcard and the explicit platform hostnames to Contabo's public IP. Contabo terminates HTTPS with a wildcard certificate and passes the requested hostname through to the phone. The VPS service `phonecel-origin` keeps the SSH connection open and reconnects after failures. The forwarded ports listen on VPS loopback. The phone's Nginx uses the hostname to select the project directory.

## Identity and persistence

The login page uses the existing Firebase Google provider. The dashboard verifies the ID token's signature against Google's published certificates and checks its issuer, audience, expiry, subject, sign-in provider, and authentication time. The browser exchanges that token for an opaque HTTP-only MiniCloud cookie. SQLite stores its hash for up to eight hours. Sign-out deletes the local session. Account disablement invalidates all local sessions. Local sessions expire independently of external Firebase account revocation. [Firebase ID token verification](https://firebase.google.com/docs/auth/admin/verify-id-tokens)

`state/minicloud.sqlite` uses WAL and foreign keys. Project ownership, roles, deployment settings, GitHub access, queue transitions, and delivery deduplication live in this database. Project environment values are encrypted with an AES-GCM key stored outside SQLite. Settings expose whether values exist, and writes replace the stored set.

## Builds and webhooks

An authenticated member can manage their own projects, and an administrator can manage all projects. The worker checks the owner's access before deployment and activation. A single OS-locked worker serializes jobs and recovers interrupted work. Each project also uses a filesystem lock. A signed delivery adds jobs and records its GitHub delivery ID in one transaction. App deliveries map by installation and repository ID. A legacy webhook maps by registered public repository slug and branch. Delivery IDs are retained for 30 days. App OAuth validates the installation and repositories through the connected user's GitHub API access. The worker requests a short-lived installation token scoped to a single repository for private checkout. [GitHub App installation association](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-setup-url)

The worker fetches the requested commit, builds in a temporary directory, validates the output and quota, and stages a versioned release before activation. Image optimization works on the release copy. It retains filenames and dimensions, accepts smaller encodes, and has a fixed time budget. A failed build leaves the live link pointing at the previous release. Activation and rollback use an atomic symlink rename. Dotfiles, key files, and Git internals are excluded from new output. The static host policy also denies dotfiles; deploy the checked-in Nginx config through the existing supervisor after validating it. Rollback and deletion share the queue so they cannot race a build for the same project.

For members' builds the phone sends the commit and project variables over authenticated Tailscale SSH. The VPS fetches that commit directly using a short-lived, repository-scoped GitHub token for private checkout. The GitHub App private key and MiniCloud state stay on the phone. The rootless container has a read-only root filesystem, a bounded workspace and resource limits, and an isolated network. An allowlisted proxy serves npm dependency hosts over a Unix socket. Static sites use the container for image optimization without a dependency proxy. After validating the result, the phone reuses matching source assets from its own checkout and stages the other files from a compressed archive. Without a configured runner, member projects publish prebuilt static files.

Direct uploads send a finished site folder or a single HTML file to the dashboard. The dashboard validates the file paths and sizes and stages them on the phone. The worker activates the upload through the same release queue used by GitHub projects.

## Operating limits

- The phone builds trusted administrator repositories and serves static output. The VPS handles members' build commands in an isolated container. The build runner and public serving path have independent roles.
- Build processes share the Termux UID with services. Deploy only trusted repositories and dependencies, since their code can access that user's files. Per-build time, storage, and process limits are resource controls. Configured secret values are omitted from logs when found verbatim. Static build variables may become public bundle content.
- The build timeout is 15 minutes, with a 1 GiB free-space reserve, a 100 MiB release cap, and a 500 MiB per-project release quota. Logs are capped at 128 KiB per deployment. V8 heap, per-process CPU time, and per-file size have explicit limits. An isolated worker can add enforceable aggregate memory and disk controls.
- Android may suspend processes or lose connectivity. Runit supervises services while Termux runs. The public sites depend on the phone being reachable over Tailscale. Keep an off-device backup and test boot recovery on the device.
