# Publishing

swarm-it is listed in three places. All of them point at the same npm package.

| Where | What users run | Updated by |
| --- | --- | --- |
| GitHub Container Registry, `ghcr.io/torinvdb/swarm-it` | `docker run ghcr.io/torinvdb/swarm-it` | `release.yml` on a version tag |
| npm, `swarm-it` | `npx -y swarm-it mcp` | `release.yml` on a version tag |
| MCP Registry, `io.github.torinvdb/swarm-it` | Found by clients that read the registry | `release.yml`, from `server.json` |
| Claude Code plugin marketplace, this repo | `/plugin install swarm-it --marketplace torinvdb/swarm-it` | Nothing to publish. Claude Code reads `.claude-plugin/marketplace.json` from the default branch |

## First release

npm trusted publishing can only be set up for a package that exists, so the first publish is by hand.

```sh
npm login
npm test
npm publish --access public
```

Then on npmjs.com open swarm-it, Settings, Trusted publishing, and add GitHub Actions with repository `torinvdb/swarm-it` and workflow `release.yml`. Publish the first MCP Registry entry by hand too, or push a tag:

```sh
brew install mcp-publisher
mcp-publisher login github
mcp-publisher publish
```

## Later releases

On an up-to-date `main`:

```sh
npm run release -- patch     # or minor, major
git push --follow-tags
```

`npm run release` sets the new version in `package.json`, `server.json` and the plugin manifest, then makes a signed commit and a signed tag (`.npmrc` sets `sign-git-tag`, and your git config signs the commit). The pushed tag starts `release.yml`:

| Job | Does |
| --- | --- |
| gate | Tests, tag matches `package.json`, `npm audit --audit-level=high`, `npm audit signatures`, Trivy image scan. Any failure stops the release. |
| npm | Packs the tarball, writes a CycloneDX SBOM, attests both, publishes that tarball with provenance through trusted publishing. Skipped if the version is already on npm. |
| image | Builds amd64 and arm64, pushes to `ghcr.io/torinvdb/swarm-it` with SBOM and provenance, attests it, signs it with cosign (keyless). |
| registry | Publishes `server.json` to the MCP Registry. Skipped if the version is already listed. |
| github-release | Release notes, with the tarball and both SBOMs attached. |

Every step is safe to re-run, so a failed release can be retried from the Actions tab.

### If the gate fails on a vulnerability

1. Rebuild with fresh base images first. Most image findings are fixed by the Dependabot PR that bumps the base image digests. Merge it, then re-tag.
2. For an npm finding, update the package (`npm update <name>` or `npm audit fix`), run the tests, commit.
3. Only if there is no fix and the issue does not affect swarm-it, add the CVE id to `.trivyignore` with a one-line reason and a review date.

The Claude Code plugin needs no step: it reads the marketplace from `main`.
