# Runtime is distroless: node, git, the docker CLI and swarm-it. No shell, no package manager.
# swarm-it has no runtime npm dependencies, so no node_modules ship.

FROM node:22-bookworm AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
COPY test ./test
COPY scripts ./scripts
RUN npx tsc -p tsconfig.json

# git and the shared libraries it links, copied into a root folder for the final image.
FROM node:22-bookworm AS git
RUN set -eu; \
    mkdir -p /out/usr/lib/git-core /out/usr/share/git-core; \
    cp /usr/bin/git /out/usr/bin-git; \
    for f in git-remote-http git-remote-https; do cp -L /usr/lib/git-core/$f /out/usr/lib/git-core/$f; done; \
    cp -r /usr/share/git-core/templates /out/usr/share/git-core/templates; \
    ldd /usr/bin/git /usr/lib/git-core/git-remote-http | awk '$2 == "=>" && $3 ~ /^\// { print $3 }' | sort -u \
      | while read -r lib; do mkdir -p "/out$(dirname "$lib")"; cp -L "$lib" "/out$lib"; done; \
    mkdir -p /out/usr/bin; mv /out/usr/bin-git /out/usr/bin/git

FROM gcr.io/distroless/nodejs22-debian12
COPY --from=git /out/ /
# Docker CLI only. Sandboxes run on the host daemon through the mounted socket.
COPY --from=docker:29-cli /usr/local/bin/docker /usr/local/bin/docker
WORKDIR /app
COPY --from=build /app/dist/src ./dist/src
COPY assets ./assets
COPY package.json README.md LICENSE ./
ENV SWARM_IT_CONTAINER_ROOT=/work PATH=/usr/local/bin:/usr/bin:/bin:/nodejs/bin
WORKDIR /work
ENTRYPOINT ["/nodejs/bin/node", "/app/dist/src/cli.js"]
CMD ["--help"]
