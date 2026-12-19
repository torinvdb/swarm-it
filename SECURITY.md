# Security

## Report a vulnerability

Use GitHub's private reporting: Security tab, "Report a vulnerability". Please do not open a public issue.

## What runs where

- swarm-it runs on your machine. It has no server and sends nothing anywhere except to the model provider you choose.
- Agent commands run in Docker containers with no network, a read-only root, no capabilities and resource limits. Agents only see a copy of your folder, without `.git`, `.env*` or key files.
- Nothing changes your folder or repo until you run `apply`, and `apply` delivers only a `met` run whose manifest, patch and result tree still match.
- Before a run starts, you approve the list of everything it may reach (`swarm-it preflight`). Agent network, MCP servers on the host, MCP tools that change things, and telemetry are off unless a flag or environment variable turns them on. A project's `.swarm-it.json` cannot turn them on, so opening someone else's repo grants nothing.
- MCP servers run on the host, in the folder you started from, with a minimal environment (no API keys unless you list them). Their tools that change things are offered only when allowed by name, and every such call is logged before it is sent so it is never sent twice.
- Workers cannot change `.swarm-it.json`, `.swarm-it/`, files the checks run, or paths you `--protect`. Changes outside a worker's scope are dropped, and the run records them.
- Replays leave task text out unless you ask for it.

## Not covered

- The model provider sees your task and the files agents read. Use `--local-only` with a local model to keep everything on your machine.
- `--network` gives agent commands full network access. There is no per-host allow list.
- Mounting the Docker socket into the swarm-it container gives it control of the host Docker daemon.

## Release checks

Each release tag runs `.github/workflows/release.yml`, which stops the release if any of these fail:

- Tests on Node 24, and the tag must match `package.json`.
- `npm audit --audit-level=high` and `npm audit signatures`.
- Trivy scan of the image: any high or critical finding that has a fix fails the build. Findings with no fix yet are reported, not gated. Accepted exceptions go in `.trivyignore` with a reason and a review date.

Published artifacts are signed: npm provenance and a GitHub attestation for the package, a keyless cosign signature and build provenance for the image, and CycloneDX SBOMs for both. How to check them: [README, Verify a release](README.md#verify-a-release).

Dependabot proposes weekly updates for npm packages, GitHub Actions (pinned by commit) and base images (pinned by digest). The `ci` workflow runs the same audit and image scan on every pull request.
