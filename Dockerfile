# syntax=docker/dockerfile:1
# Runtime: distroless Debian 13, nonroot (uid 65532). Only node, git, the docker CLI and swarm-it.
# No shell, no package manager, no node_modules (swarm-it has no runtime npm dependencies).
# Base images are pinned by digest; Dependabot proposes updates.

ARG NODE_BUILD=node:22-trixie@sha256:797b650165d4bcb42a5b09cf1322cd75269a46d9aa4c7dcfae4442f30b0380ea
ARG DISTROLESS=gcr.io/distroless/nodejs22-debian13:nonroot@sha256:985b7a195968208e02e7af9713e0941b395b71a0cc861f218991076a73a28533
ARG DOCKER_CLI=docker:29-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439

FROM ${NODE_BUILD} AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY test ./test
COPY scripts ./scripts
RUN npx tsc -p tsconfig.json

FROM ${DISTROLESS} AS distroless

# git and the shared libraries it links that the distroless base lacks, with their dpkg
# records so vulnerability scanners see them. Both stages are Debian 13. Libraries are
# copied to their real path under /usr, since /lib is a symlink in merged-usr images.
FROM ${NODE_BUILD} AS git
COPY --from=distroless / /distroless/
RUN set -eu; \
    mkdir -p /out/usr/bin /out/usr/lib/git-core /out/usr/share/git-core /out/var/lib/dpkg/status.d; \
    cp /usr/bin/git /out/usr/bin/git; \
    for f in git-remote-http git-remote-https; do cp -L /usr/lib/git-core/$f /out/usr/lib/git-core/$f; done; \
    cp -r /usr/share/git-core/templates /out/usr/share/git-core/templates; \
    files="/usr/bin/git /usr/lib/git-core/git-remote-http"; \
    for lib in $(ldd $files | awk '$2 == "=>" && $3 ~ /^\// { print $3 }' | sort -u); do \
      real="$(readlink -f "$lib")"; \
      if [ -e "/distroless$lib" ] || [ -e "/distroless$real" ]; then continue; fi; \
      dir="$(dirname "$real")"; mkdir -p "/out$dir"; cp "$real" "/out$real"; \
      [ "$(basename "$lib")" = "$(basename "$real")" ] || ln -sf "$(basename "$real")" "/out$dir/$(basename "$lib")"; \
      files="$files $real"; \
    done; \
    for pkg in $(dpkg -S $files 2>/dev/null | cut -d: -f1 | sort -u); do \
      [ -e "/distroless/var/lib/dpkg/status.d/$pkg" ] || dpkg-query -s "$pkg" > "/out/var/lib/dpkg/status.d/$pkg"; \
    done

FROM ${DOCKER_CLI} AS docker-cli

FROM distroless
LABEL org.opencontainers.image.title="swarm-it" \
      org.opencontainers.image.description="Hand a task to one agent or a sandboxed swarm. Get back a patch, checks and evidence." \
      org.opencontainers.image.source="https://github.com/torinvdb/swarm-it" \
      org.opencontainers.image.licenses="MIT"
COPY --from=git /out/ /
# Docker CLI only. Sandboxes run on the host daemon through the mounted socket.
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=build /app/dist/src /app/dist/src
COPY assets /app/assets
COPY package.json README.md LICENSE /app/
ENV SWARM_IT_CONTAINER_ROOT=/work \
    HOME=/tmp \
    PATH=/usr/local/bin:/usr/bin:/bin:/nodejs/bin
USER 65532:65532
WORKDIR /work
ENTRYPOINT ["/nodejs/bin/node", "/app/dist/src/cli.js"]
CMD ["--help"]
