FROM oven/bun:1.5.0-alpine AS build
WORKDIR /app
COPY frontend/package.json frontend/bun.lock ./frontend/
COPY shared ./shared
RUN cd frontend && bun install --frozen-lockfile
COPY frontend ./frontend
WORKDIR /app/frontend
RUN bun run build \
  && bun run precompress

FROM nginx:1.27-alpine
COPY infra/nginx/default.conf /etc/nginx/conf.d/default.conf
COPY infra/nginx/security-headers.conf /etc/nginx/security-headers.conf
COPY --from=build /app/frontend/dist /usr/share/nginx/html
