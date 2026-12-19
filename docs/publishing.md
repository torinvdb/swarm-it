# Publishing

swarm-it is listed in three places. All of them point at the same npm package.

| Where | What users run | Updated by |
| --- | --- | --- |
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

1. Bump the version in `package.json`, `server.json` (both `version` fields) and `plugin/.claude-plugin/plugin.json`. A test fails if they differ.
2. Commit, then tag and push:

```sh
git tag -s v0.2.0 -m v0.2.0
git push origin v0.2.0
```

The workflow runs the tests, checks the tag matches `package.json`, publishes to npm with provenance, then publishes `server.json` to the MCP Registry.
