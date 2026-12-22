# Linux, Docker & Kubernetes Hardening

## Linux Host Hygiene
- Audit `sudo -l` for overly broad `NOPASSWD` rules and restrict commands to explicit absolute paths.
- Verify sensitive files (`~/.ssh/*`, `/etc/shadow`, `.env`, TLS private keys) have mode `0600` or stricter.
- Review `cron` / systemd timers for world-writable scripts or unpinned relative `$PATH` commands.
- Keep secrets out of shell history and global environment variables where possible.

## Docker & Container Hardening
- Run containers as a non-root `USER` with `--read-only` root filesystem and `--cap-drop=ALL`.
- Set `--security-opt=no-new-privileges:true`, `--pids-limit`, `--cpus`, and `--memory` ceilings.
- Pin base image digests or specific minor tags instead of `:latest`; never mount `/var/run/docker.sock` into untrusted workloads.

## Kubernetes Hardening
- Enforce `runAsNonRoot: true`, `allowPrivilegeEscalation: false`, `readOnlyRootFilesystem: true`, and `capabilities.drop: ["ALL"]`.
- Apply default-deny `NetworkPolicy` and least-privilege `Role`/`ClusterRole` bindings.
