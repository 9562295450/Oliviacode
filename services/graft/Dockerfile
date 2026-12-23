# GRAFT container — zero external dependencies, single Bun process + /data volume.
# Build from services/graft:  docker build -t graft:local .
# First run: docker run --rm -v graft-data:/data graft:local bun run src/cli.ts init
# Then:      docker run -d --name graft -p 127.0.0.1:8787:8787 -v graft-data:/data graft:local
FROM oven/bun:1.4.4-alpine

WORKDIR /app

# Copy source only; the service has no npm dependencies.
COPY package.json tsconfig.json ./
COPY src ./src

# Writable ledger + backup directory owned by the unprivileged bun user.
RUN mkdir -p /data && chown -R bun:bun /data

ENV GRAFT_DATA_DIR=/data \
    GRAFT_HOST=0.0.0.0 \
    GRAFT_PORT=8787

USER bun
VOLUME ["/data"]
EXPOSE 8787

CMD ["bun", "run", "src/cli.ts", "serve"]
