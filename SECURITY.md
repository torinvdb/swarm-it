# Security

## Report a vulnerability

Use GitHub's private reporting: Security tab, "Report a vulnerability". Please do not open a public issue.

## What runs where

- swarm-it runs on your machine. It has no server and sends nothing anywhere except to the model provider you choose.
- Agent commands run in Docker containers with no network, a read-only root, no capabilities and resource limits. Agents only see a copy of your folder, without `.git`, `.env*` or key files.
- Nothing changes your folder or repo until you run `apply`.

## Release checks

Each release tag runs `.github/workflows/release.yml`, which stops the release if any of these fail:

- Tests on Node 24, and the tag must match `package.json`.
- `npm audit --audit-level=high` and `npm audit signatures`.
- Trivy scan of the image: any high or critical finding that has a fix fails the build. Findings with no fix yet are reported, not gated. Accepted exceptions go in `.trivyignore` with a reason and a review date.

Published artifacts are signed: npm provenance and a GitHub attestation for the package, a keyless cosign signature and build provenance for the image, and CycloneDX SBOMs for both. How to check them: [README, Verify a release](README.md#verify-a-release).

Dependabot proposes weekly updates for npm packages, GitHub Actions (pinned by commit) and base images (pinned by digest). The `ci` workflow runs the same audit and image scan on every pull request.
