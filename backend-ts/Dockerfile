FROM rust:1-bookworm AS chart-validate
WORKDIR /src
COPY tools/zppz-chart-validate /src
RUN cargo build --release

FROM oven/bun:1.5.0

ENV ZPPZ_CHART_VALIDATE_BIN=/usr/local/bin/zppz-chart-validate

WORKDIR /app
RUN set -eux; \
    if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
      sed -i 's/^Components: main$/Components: main contrib non-free non-free-firmware/' /etc/apt/sources.list.d/debian.sources; \
    fi; \
    apt-get update; \
    apt-get install -y --no-install-recommends p7zip-full p7zip-rar; \
    command -v 7z; \
    7z i | grep -qi rar; \
    rm -rf /var/lib/apt/lists/*

COPY backend-ts/package.json backend-ts/bun.lock /app/backend-ts/
WORKDIR /app/backend-ts
RUN bun install --frozen-lockfile

COPY --from=chart-validate /src/target/release/zppz-chart-validate /usr/local/bin/zppz-chart-validate
COPY shared /app/shared
COPY backend-ts /app/backend-ts
COPY bg /app/bg
COPY banlist /app/banlist
COPY ruleDetail /app/ruleDetail
COPY frontend/dist /app/frontend/dist

RUN set -eux; \
    if getent passwd bun >/dev/null; then \
      if getent group bun >/dev/null; then groupmod -n app bun; fi; \
      usermod -l app -d /home/app -m bun; \
    else \
      groupadd --gid 1000 app; \
      useradd --uid 1000 --gid app --home-dir /home/app --create-home --shell /usr/sbin/nologin app; \
    fi; \
    mkdir -p /data /home/app; \
    chmod 755 /usr/local/bin/zppz-chart-validate; \
    chown -R app:app /app /data /home/app

ENV HOME=/home/app
WORKDIR /app/backend-ts
USER app
CMD ["sh", "-c", "bun run db:prepare && exec bun src/server.ts"]
