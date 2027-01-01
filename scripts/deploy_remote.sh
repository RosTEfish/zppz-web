#!/usr/bin/env bash
set -Eeuo pipefail

: "${DEPLOY_PATH:?DEPLOY_PATH is required}"
: "${RELEASE_NAME:?RELEASE_NAME is required}"

SERVICE_NAME="${SERVICE_NAME:-zppz-web}"
WORKER_SERVICE_NAME="${WORKER_SERVICE_NAME:-${SERVICE_NAME}-worker}"
APP_PORT="${APP_PORT:-8000}"
KEEP_RELEASES="${KEEP_RELEASES:-5}"
WEB_CONCURRENCY="${WEB_CONCURRENCY:-1}"
STORAGE_CONFIG_PATH="${STORAGE_CONFIG_PATH:-}"
OWNER_USER_CODE_B64="${OWNER_USER_CODE_B64:-}"
BACKEND_RUNTIME="${BACKEND_RUNTIME:-bun}"
SERVER_NPM_REGISTRY_URL="${SERVER_NPM_REGISTRY_URL:-https://registry.npmmirror.com}"
SYSTEMD_UNIT_DIR="${SYSTEMD_UNIT_DIR:-/etc/systemd/system}"
# Keep in step with "engines" in backend-ts/package.json and setup-bun in the workflow.
BUN_VERSION="1.5.0"
RUN_USER="${RUN_USER:-$(id -un)}"
RUN_GROUP="${RUN_GROUP:-$(id -gn)}"

if [ "$BACKEND_RUNTIME" != "bun" ]; then
  echo "BACKEND_RUNTIME must be bun." >&2
  exit 1
fi

owner_user_code=""
if [ -n "$OWNER_USER_CODE_B64" ]; then
  if ! owner_user_code="$(printf '%s' "$OWNER_USER_CODE_B64" | base64 --decode)"; then
    echo "OWNER_USER_CODE_B64 is not valid base64." >&2
    exit 1
  fi
  if [ -z "$owner_user_code" ]; then
    echo "OWNER_USER_CODE decoded to an empty account code." >&2
    exit 1
  fi
fi

app_dir="$DEPLOY_PATH"
deploy_state_dir="$app_dir/.deploy"
incoming_dir="$deploy_state_dir/incoming"
releases_dir="$deploy_state_dir/releases"
archive_path="$incoming_dir/$RELEASE_NAME.tar.gz"
release_dir="$releases_dir/$RELEASE_NAME"
rollback_archive="$deploy_state_dir/rollback-$RELEASE_NAME.tar.gz"
rollback_env="$deploy_state_dir/rollback-$RELEASE_NAME.env"
rollback_service_unit="$deploy_state_dir/rollback-$RELEASE_NAME.service"
rollback_worker_unit="$deploy_state_dir/rollback-$RELEASE_NAME-worker.service"
venv_dir="$app_dir/.venv"
env_file="$app_dir/.env"
legacy_database_path="$app_dir/backend/zppz_v2.db"
service_file="$SYSTEMD_UNIT_DIR/$SERVICE_NAME.service"
worker_service_file="$SYSTEMD_UNIT_DIR/$WORKER_SERVICE_NAME.service"
worker_unit_preexisting=0
worker_unit_created=0
worker_service_mode="combined"
# Every deployment installs or replaces the Bun runtime. Rollback restores both units.
bun_involved=1
if systemctl cat "$WORKER_SERVICE_NAME" >/dev/null 2>&1; then
  worker_unit_preexisting=1
  worker_service_mode="separate"
fi
# A unit that is neither enabled nor running is left over from a rolled-back
# deployment. The web service runs the workers in that case.
if [ "$bun_involved" -eq 1 ] && [ "$worker_unit_preexisting" -eq 1 ] \
  && ! systemctl is-enabled --quiet "$WORKER_SERVICE_NAME" 2>/dev/null && ! systemctl is-active --quiet "$WORKER_SERVICE_NAME"; then
  worker_unit_preexisting=0
  worker_service_mode="combined"
fi

if [[ "$app_dir" != /* || "$app_dir" == "/" ]]; then
  echo "DEPLOY_PATH must be an absolute path other than /." >&2
  exit 1
fi

resolved_sevenzip() {
  if [ -n "${ZPPZ_7Z_BIN:-}" ] && [ -x "${ZPPZ_7Z_BIN}" ]; then
    printf '%s\n' "$ZPPZ_7Z_BIN"
    return 0
  fi
  # Prefer a locally installed rar-capable 7z over a distro build that omitted RAR.
  if [ -x /usr/local/bin/7z ]; then
    printf '%s\n' /usr/local/bin/7z
    return 0
  fi
  command -v 7z
}

sevenzip_supports_rar() {
  local binary info
  binary="$(resolved_sevenzip)" || return 1
  # Capture first: grep -q closes the pipe early, and pipefail would treat
  # 7z's SIGPIPE as a failed rar check even when rar support is present.
  info="$("$binary" i 2>/dev/null || true)"
  grep -qi rar <<<"$info"
}

install_sevenzip_with_apt() {
  sudo -n apt-get update || return 1
  sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y 7zip 7zip-rar \
    || sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y p7zip-full p7zip-rar
}

install_sevenzip_with_dnf() {
  sudo -n dnf install -y 7zip
}

# Fedora 44's 7zip package provides /usr/bin/7z, but that build is compiled
# without the RAR codec and no Fedora or RPM Fusion package restores it.
# Official 7-Zip Linux builds include RAR and are installed as /usr/local/bin/7z.
install_official_rar_sevenzip() {
  local archive sha url tmp
  case "$(uname -m)" in
    x86_64 | amd64)
      archive="7z2606-linux-x64.tar.xz"
      sha="2b539cf067b2ad48e1baa5093dbaa8818b73542d1222a0ffde9dc5f2922ea62e"
      ;;
    aarch64 | arm64)
      archive="7z2606-linux-arm64.tar.xz"
      sha="edcc408aacce77da5223728f2eceb5e9f6dc713b8a9df934ad21e2a7f7560627"
      ;;
    armv7l | armv6l)
      archive="7z2606-linux-arm.tar.xz"
      sha="aeac17d8740c10419fb15759d2831a5221e7b8c0fd3f665cb0564fcec5832c59"
      ;;
    i386 | i686)
      archive="7z2606-linux-x86.tar.xz"
      sha="53b527b3e5e1e7107abdbfce78bf16ca325b42e78e0b94c17dea1880cbef2e74"
      ;;
    *)
      echo "Unsupported CPU architecture for official 7-Zip: $(uname -m)" >&2
      return 1
      ;;
  esac
  url="https://github.com/ip7z/7zip/releases/download/26.06/${archive}"
  if ! command -v curl >/dev/null 2>&1; then
    sudo -n dnf install -y curl || return 1
  fi
  if ! command -v xz >/dev/null 2>&1; then
    sudo -n dnf install -y xz || return 1
  fi
  tmp="$(mktemp -d)"
  if ! curl -fsSL -o "$tmp/$archive" "$url"; then
    rm -rf -- "$tmp"
    echo "Failed to download official 7-Zip from $url" >&2
    return 1
  fi
  if ! printf '%s  %s\n' "$sha" "$tmp/$archive" | sha256sum -c - >/dev/null; then
    rm -rf -- "$tmp"
    echo "Official 7-Zip archive checksum mismatch: $archive" >&2
    return 1
  fi
  if ! tar -xJf "$tmp/$archive" -C "$tmp" 7zz; then
    rm -rf -- "$tmp"
    echo "Failed to extract official 7-Zip archive $archive" >&2
    return 1
  fi
  if ! sudo -n install -m 755 "$tmp/7zz" /usr/local/bin/7z; then
    rm -rf -- "$tmp"
    echo "Failed to install official 7-Zip as /usr/local/bin/7z" >&2
    return 1
  fi
  rm -rf -- "$tmp"
  hash -r
}

ensure_sevenzip() {
  if sevenzip_supports_rar; then
    return 0
  fi
  if command -v apt-get >/dev/null 2>&1; then
    install_sevenzip_with_apt || true
  elif command -v dnf >/dev/null 2>&1; then
    install_sevenzip_with_dnf || true
  else
    echo "7z is required to extract zip, 7z, and rar chart archives. Install it with apt-get or dnf." >&2
    exit 1
  fi
  # Distro packages on Fedora provide 7z without RAR, and there is no extra
  # dnf package that adds the codec. Install official 7-Zip only in that case.
  if ! sevenzip_supports_rar && command -v dnf >/dev/null 2>&1 && ! command -v apt-get >/dev/null 2>&1; then
    echo "Distro 7z cannot extract rar archives; installing official 7-Zip with RAR support."
    install_official_rar_sevenzip || true
  fi
  if ! resolved_sevenzip >/dev/null; then
    echo "7z is required to extract zip, 7z, and rar chart archives. Install the 7zip package." >&2
    exit 1
  fi
  if ! sevenzip_supports_rar; then
    echo "7z is installed but cannot extract rar archives. Install 7zip-rar or p7zip-rar on Debian/Ubuntu. Fedora 7zip omits RAR, so this host needs a rar-capable 7z at /usr/local/bin/7z." >&2
    exit 1
  fi
}

ensure_sevenzip

# Install the pinned Bun under .deploy, which survives releases, so units of an
# earlier release keep their binary after a rollback. The npm package is used
# because npm mirrors carry it; GitHub downloads are unreliable from the host.
ensure_bun() {
  local package sha512 registry staging
  bun_bin="$deploy_state_dir/bun-$BUN_VERSION/bun"
  if [ ! -x "$bun_bin" ] || [ "$("$bun_bin" --version 2>/dev/null </dev/null)" != "$BUN_VERSION" ]; then
    case "$(uname -m)" in
      x86_64 | amd64)
        if grep -qw avx2 /proc/cpuinfo; then
          package="bun-linux-x64"
          sha512="0f8d9d2902aa10918627b102487905f0157633f9d33fa6493ebd69d698772c7a3bf51e163e270b4437b077d3bbc8b467131131366af4df761e6d613c20d1c03e"
        else
          package="bun-linux-x64-baseline"
          sha512="22a29a3bcb18c942c7267a9f902edf77c531b540fdd96d3c5236d05c39a875ef1bd6fbb728e2f414aa37362b428bbe0db9ad7e44448c741048c9cd5f3c04c2bc"
        fi
        ;;
      aarch64 | arm64)
        package="bun-linux-aarch64"
        sha512="db0b82978bb30d1c8471c7bdd5870eff39f380224f1cd438b56a7cb40db886b7855b48d594ec28721359e2290f43bacb16e875dd9a675a3efaea6dc972b55885"
        ;;
      *)
        echo "Unsupported CPU architecture for Bun: $(uname -m)" >&2
        return 1
        ;;
    esac
    # Staged next to the target, not in /tmp, so the binary gets the SELinux label of the application directory.
    staging="$(mktemp -d "$deploy_state_dir/.bun.XXXXXX")" || return 1
    for registry in "${SERVER_NPM_REGISTRY_URL%/}" "https://registry.npmjs.org"; do
      echo "Downloading Bun $BUN_VERSION from $registry"
      if curl -fsSL --connect-timeout 15 --max-time 300 -o "$staging/bun.tgz" "$registry/@oven/$package/-/$package-$BUN_VERSION.tgz" \
        && printf '%s  %s\n' "$sha512" "$staging/bun.tgz" | sha512sum -c - >/dev/null; then
        break
      fi
      echo "Bun download from $registry failed or did not match its checksum." >&2
      rm -f -- "$staging/bun.tgz"
    done
    if [ ! -f "$staging/bun.tgz" ] || ! tar -xzf "$staging/bun.tgz" --no-same-owner -C "$staging" package/bin/bun; then
      rm -rf -- "$staging"
      echo "Bun $BUN_VERSION could not be installed." >&2
      return 1
    fi
    mkdir -p "$(dirname "$bun_bin")"
    chmod 755 "$staging/package/bin/bun"
    mv -f "$staging/package/bin/bun" "$bun_bin"
    rm -rf -- "$staging"
  fi
  # Worker processes report their resolved path, which the checks below compare.
  bun_bin="$(readlink -f "$bun_bin")"
  if [ "$("$bun_bin" --version </dev/null)" != "$BUN_VERSION" ]; then
    echo "Bun $BUN_VERSION does not run on this host." >&2
    return 1
  fi
}

# This script is read from stdin over SSH, so Bun commands must not inherit it.
install_bun_dependencies() {
  local registry
  for registry in "${SERVER_NPM_REGISTRY_URL%/}" "https://registry.npmjs.org"; do
    if (cd "$app_dir/backend-ts" \
      && BUN_INSTALL_CACHE_DIR="${BUN_INSTALL_CACHE_DIR:-$deploy_state_dir/bun-cache}" \
        "$bun_bin" install --frozen-lockfile --production --registry "$registry" </dev/null); then
      return 0
    fi
    echo "Installing backend-ts dependencies from $registry failed." >&2
  done
  return 1
}

rollback_enabled=0
rollback_in_progress=0

install_unit_file() {
  local source_path="$1"
  local target_path="$2"

  # The deploy user intentionally reads its own temporary unit file; only tee
  # needs elevated privileges to write under /etc/systemd/system.
  # shellcheck disable=SC2024
  sudo -n tee "$target_path" < "$source_path" >/dev/null
}

restore_live_release() {
  local path

  for path in "$app_dir"/* "$app_dir"/.[!.]* "$app_dir"/..?*; do
    [ -e "$path" ] || [ -L "$path" ] || continue
    case "$path" in
      "$deploy_state_dir"|"$venv_dir"|"$app_dir/venv"|"$app_dir/uploads"|"$app_dir/logs"|"$app_dir/data"|"$app_dir/static"|"$env_file"|"$legacy_database_path")
        continue
        ;;
    esac
    rm -rf -- "$path"
  done

  tar -xzf "$rollback_archive" -C "$app_dir"
}

rollback_on_exit() {
  local status=$?
  trap - EXIT

  if [ -n "$STORAGE_CONFIG_PATH" ]; then
    rm -f -- "$STORAGE_CONFIG_PATH"
  fi

  if [ "$rollback_enabled" -eq 1 ] && [ "$rollback_in_progress" -eq 0 ]; then
    rollback_in_progress=1
    echo "Deployment failed; restoring the previous application files." >&2
    set +e
    if [ -f "$rollback_archive" ]; then
      restore_live_release
      if [ -f "$rollback_env" ]; then
        cp "$rollback_env" "$env_file"
        chmod 600 "$env_file"
      fi
      if [ "$bun_involved" -eq 1 ] && [ "$worker_unit_created" -eq 1 ]; then
        # The previous web service starts its own workers, so stop this one first.
        sudo -n systemctl disable --now "$WORKER_SERVICE_NAME" >/dev/null 2>&1 || true
      fi
      if [ -f "$rollback_worker_unit" ]; then
        install_unit_file "$rollback_worker_unit" "$worker_service_file"
      fi
      if [ -f "$rollback_service_unit" ]; then
        install_unit_file "$rollback_service_unit" "$service_file"
        sudo -n systemctl daemon-reload
      fi
      sudo -n systemctl restart "$SERVICE_NAME"
      if [ "$worker_unit_preexisting" -eq 1 ]; then
        sudo -n systemctl restart "$WORKER_SERVICE_NAME"
      elif [ "$bun_involved" -eq 0 ] && [ "$worker_unit_created" -eq 1 ]; then
        sudo -n systemctl disable --now "$WORKER_SERVICE_NAME" >/dev/null 2>&1 || true
      fi
      if ! systemctl is-active --quiet "$SERVICE_NAME"; then
        echo "The previous release could not be restarted automatically." >&2
        systemctl --no-pager --full status "$SERVICE_NAME" >&2 || true
        journalctl -u "$SERVICE_NAME" --no-pager -n 160 >&2 || true
      fi
      if [ "$worker_unit_preexisting" -eq 1 ] && ! systemctl is-active --quiet "$WORKER_SERVICE_NAME"; then
        echo "The previous worker could not be restarted automatically." >&2
        systemctl --no-pager --full status "$WORKER_SERVICE_NAME" >&2 || true
        journalctl -u "$WORKER_SERVICE_NAME" --no-pager -n 160 >&2 || true
      fi
    else
      echo "No previous application snapshot was available for rollback." >&2
    fi
    rm -f -- "$rollback_archive"
  fi
  if [ -f "$rollback_env" ]; then
    cp "$rollback_env" "$env_file"
    chmod 600 "$env_file"
  fi
  rm -f -- "$rollback_env"
  rm -f -- "$rollback_service_unit" "$rollback_worker_unit"

  exit "$status"
}

trap rollback_on_exit EXIT

if [ ! -f "$archive_path" ]; then
  echo "Release archive not found: $archive_path" >&2
  exit 1
fi

# Host-managed static files (e.g. BingSiteAuth.xml via nginx alias) live under
# $app_dir/static and must survive releases. Create the directory as the deploy
# user when missing so ownership never drifts to root from ad-hoc ops.
# Keep o+rx on the app root and static/ so nginx can traverse to aliased files
# even when the deploy user umask is restrictive (e.g. 077).
mkdir -p "$incoming_dir" "$releases_dir" "$app_dir/logs" "$app_dir/data" "$app_dir/static"
chmod 755 "$app_dir" "$app_dir/static"
if [ -f "$service_file" ]; then
  cp "$service_file" "$rollback_service_unit"
fi
if [ "$bun_involved" -eq 1 ] && [ "$worker_unit_preexisting" -eq 1 ] && [ -f "$worker_service_file" ]; then
  cp "$worker_service_file" "$rollback_worker_unit"
fi

if [ ! -f "$env_file" ]; then
  umask 077
  # First provision: generate a strong random signing key instead of shipping a
  # known default. Deployers may pass their own via SECRET_KEY.
  if [ -z "${SECRET_KEY:-}" ]; then
    SECRET_KEY="$(openssl rand -hex 32 2>/dev/null || tr -dc 'a-f0-9' </dev/urandom | head -c 64)"
  fi
  cat > "$env_file" <<EOF
# Loaded by systemd. Fill production values on the server.
SECRET_KEY=$SECRET_KEY
PORT=$APP_PORT
DATABASE_URL=sqlite:///$app_dir/data/zppz_v2.db
DATA_DIR=$app_dir/data
ADMIN_SEED_CODE=admin
# Leave empty unless an admin account should be seeded on first prepare.
# Provide ADMIN_SEED_PASSWORD (e.g. from a GitHub secret) to seed one.
ADMIN_SEED_PASSWORD=${ADMIN_SEED_PASSWORD:-}
MAX_UPLOAD_MB=100
ALLOWED_EXTENSIONS=zip,7z,rar
WEB_CONCURRENCY=$WEB_CONCURRENCY
DB_POOL_SIZE=5
DB_MAX_OVERFLOW=5
DB_POOL_TIMEOUT=30
DB_POOL_RECYCLE=1800
SLOW_REQUEST_MS=500
SECURE_COOKIES=true
TRUSTED_PROXIES=127.0.0.1,::1
EOF
fi
cp "$env_file" "$rollback_env"
chmod 600 "$rollback_env"

if [ -z "$STORAGE_CONFIG_PATH" ] || [ ! -f "$STORAGE_CONFIG_PATH" ]; then
  echo "Production object-storage configuration was not uploaded." >&2
  exit 1
fi

if [[ "$SERVER_NPM_REGISTRY_URL" != https://* ]]; then
  echo "SERVER_NPM_REGISTRY_URL must be an HTTPS URL." >&2
  exit 1
fi

merge_env_file="$(mktemp "$deploy_state_dir/.env.merge.XXXXXX")"
chmod 600 "$merge_env_file"
cp "$env_file" "$merge_env_file"
storage_config_error=""
while IFS='=' read -r name value; do
  [ -n "$name" ] || continue
  [ -n "$value" ] || continue
  case "$name" in
    OBJECT_STORAGE_BACKEND|R2_ACCOUNT_ID|R2_BUCKET_NAME|R2_ACCESS_KEY_ID|R2_SECRET_ACCESS_KEY|R2_UPLOAD_URL_TTL_SECONDS|R2_DOWNLOAD_URL_TTL_SECONDS|UPLOAD_INTENT_TTL_SECONDS|PREVIEW_ENABLED|PREVIEW_PLAYER_URL|PREVIEW_PLAYER_ORIGIN|PREVIEW_URL_TTL_SECONDS|PREVIEW_BACKFILL_POLL_SECONDS|WEBHOOK_SIGNING_MASTER_KEY|PUBLIC_BASE_URL|WEBHOOK_SCAN_INTERVAL_SECONDS|WEBHOOK_ASSET_URL_TTL_SECONDS|WEBHOOK_ASSET_RETENTION_DAYS|SECRET_KEY|ADMIN_SEED_PASSWORD)
      next_env="$(mktemp "$deploy_state_dir/.env.next.XXXXXX")"
      grep -v "^${name}=" "$merge_env_file" > "$next_env" || true
      printf '%s=%s\n' "$name" "$value" >> "$next_env"
      chmod 600 "$next_env"
      mv "$next_env" "$merge_env_file"
      ;;
    *)
      storage_config_error="Unexpected key in storage configuration: $name"
      break
      ;;
  esac
done < "$STORAGE_CONFIG_PATH"
if [ -n "$storage_config_error" ]; then
  echo "$storage_config_error" >&2
  rm -f -- "$merge_env_file" "$STORAGE_CONFIG_PATH"
  exit 1
fi
mv "$merge_env_file" "$env_file"
chmod 600 "$env_file"
rm -f -- "$STORAGE_CONFIG_PATH"

# The production .env is persistent and may have been edited or uploaded from
# Windows. Bash treats the trailing carriage return in CRLF files as part of
# the command/value when sourcing the file, which can fail with exit code 127
# or silently contaminate environment variables. Normalize line endings before
# this script reads the file and before systemd consumes it.
if LC_ALL=C grep -q $'\r' "$env_file"; then
  echo "Normalizing CRLF line endings in $env_file"
  sed -i 's/\r$//' "$env_file"
fi

if LC_ALL=C grep -q $'\r' "$env_file"; then
  echo "Environment file contains unsupported carriage-return characters: $env_file" >&2
  exit 1
fi

# systemd lets this file override the unit, so a copy here could contradict the
# deployed runtime. The deployment setting is the only switch.
if grep -q '^BACKEND_RUNTIME=' "$env_file"; then
  sed -i '/^BACKEND_RUNTIME=/d' "$env_file"
  echo "Removed BACKEND_RUNTIME from $env_file; it is set by the deployment."
fi

# Existing production files predate these keys. Append only when absent so an
# explicit SECURE_COOKIES=false is preserved.
if ! grep -q '^SECURE_COOKIES=' "$env_file"; then
  printf '\nSECURE_COOKIES=true\n' >> "$env_file"
  echo "Set SECURE_COOKIES=true in $env_file"
fi
if ! grep -q '^TRUSTED_PROXIES=' "$env_file"; then
  printf '\nTRUSTED_PROXIES=127.0.0.1,::1\n' >> "$env_file"
  echo "Set TRUSTED_PROXIES=127.0.0.1,::1 in $env_file"
fi
# Optional observability. Empty values keep Sentry off and metrics on admin
# sessions only. Never overwrite a DSN or token an operator already set.
if ! grep -q '^SENTRY_DSN=' "$env_file"; then
  printf '\n# Optional. Empty disables Sentry. Set the DSN on the server; do not commit it.\nSENTRY_DSN=\n' >> "$env_file"
  echo "Added empty SENTRY_DSN to $env_file"
fi
if ! grep -q '^SENTRY_ENVIRONMENT=' "$env_file"; then
  printf 'SENTRY_ENVIRONMENT=production\n' >> "$env_file"
fi
if ! grep -q '^METRICS_TOKEN=' "$env_file"; then
  printf '# Optional bearer token for GET /api/v1/admin/metrics. Empty keeps admin session auth only.\nMETRICS_TOKEN=\n' >> "$env_file"
  echo "Added empty METRICS_TOKEN to $env_file"
fi

# Older Docker-oriented configurations used /data, which is not writable for
# the unprivileged user used by native systemd deployments. Keep the persistent
# environment file aligned with this script's runtime data directory. Only the
# exact legacy paths are migrated; PostgreSQL and custom database URLs are left
# untouched.
configured_data_dir="$(sed -n 's/^DATA_DIR=//p' "$env_file" | tail -n 1 | tr -d '"' | tr -d "'")"
if [ "$configured_data_dir" = "/data" ]; then
  echo "Migrating DATA_DIR from /data to $app_dir/data"
  sed -i "s|^DATA_DIR=.*$|DATA_DIR=$app_dir/data|" "$env_file"
fi

configured_database_url="$(sed -n 's/^DATABASE_URL=//p' "$env_file" | tail -n 1 | tr -d '"' | tr -d "'")"
if [[ "$configured_database_url" == sqlite:////data/* ]]; then
  sqlite_file="${configured_database_url#sqlite:////data/}"
  migrated_database_url="sqlite:///$app_dir/data/$sqlite_file"
  echo "Migrating SQLite database path from /data to $app_dir/data"
  sed -i "s|^DATABASE_URL=.*$|DATABASE_URL=$migrated_database_url|" "$env_file"
fi

# A previous manual CLI invocation without the production environment could
# create this relative SQLite file under backend/. Its ownership and the exact
# DATABASE_URL spelling vary between older installations. Treat only this
# exact, regular, non-symlink file as persistent runtime data regardless of the
# current URL: preserve it in place and never require the deploy user to modify
# it. A release containing the same path is rejected below before extraction.
skip_legacy_database=0
if [ -f "$legacy_database_path" ] && [ ! -L "$legacy_database_path" ]; then
  skip_legacy_database=1
  echo "Preserving database file outside the release: $legacy_database_path"
fi

configured_workers="$(sed -n 's/^WEB_CONCURRENCY=//p' "$env_file" | tail -n 1 | tr -d '"' | tr -d "'")"
if [[ "$configured_workers" =~ ^[1-9][0-9]*$ ]]; then
  WEB_CONCURRENCY="$configured_workers"
fi

rm -rf "$release_dir"
mkdir -p "$release_dir"
tar -xzf "$archive_path" -C "$release_dir"

echo "Deploying release: $RELEASE_NAME"
if [ -f "$release_dir/REVISION" ]; then
  echo "Deploying commit: $(cat "$release_dir/REVISION")"
fi

if [ -e "$release_dir/backend/zppz_v2.db" ] || [ -L "$release_dir/backend/zppz_v2.db" ]; then
  echo "Invalid V2 release: backend/zppz_v2.db must not be included in a release archive." >&2
  exit 1
fi
if [ ! -f "$release_dir/backend-ts/package.json" ] || [ ! -f "$release_dir/backend-ts/bun.lock" ]; then
  echo "Invalid V2 release: backend-ts/package.json or backend-ts/bun.lock is missing." >&2
  exit 1
fi
echo "Detected app kind: bun-elysia (runtime: $BACKEND_RUNTIME)"

if [ ! -w "$app_dir" ]; then
  echo "Deploy user '$RUN_USER' cannot write to $app_dir." >&2
  echo "The deployment target has incorrect ownership or permissions; update the server's deployment prerequisites." >&2
  exit 1
fi

find_prune_path_args=(
  -path "$deploy_state_dir" -o -path "$deploy_state_dir/*"
  -o -path "$venv_dir" -o -path "$venv_dir/*"
  -o -path "$app_dir/venv" -o -path "$app_dir/venv/*"
  -o -path "$app_dir/uploads" -o -path "$app_dir/uploads/*"
  -o -path "$app_dir/logs" -o -path "$app_dir/logs/*"
  -o -path "$app_dir/data" -o -path "$app_dir/data/*"
  # Persistent host static assets (verification XML, etc.) — not part of the
  # release tarball. Do not require the deploy user to overwrite this tree.
  -o -path "$app_dir/static" -o -path "$app_dir/static/*"
)

find_skip_args=( "(" "${find_prune_path_args[@]}" ")" -prune )
if [ "$skip_legacy_database" -eq 1 ]; then
  find_skip_args+=( -o -path "$legacy_database_path" -prune )
fi

unwritable_path="$(
  find "$app_dir" "${find_skip_args[@]}" \
    -o ! -writable -print -quit
)"

if [ -n "$unwritable_path" ]; then
  echo "Deploy user '$RUN_USER' cannot overwrite existing path: $unwritable_path" >&2
  echo "The deployment target has incorrect ownership or permissions; update the server's deployment prerequisites." >&2
  exit 1
fi

ensure_bun

# Keep a code-only snapshot so a failed dependency install, preparation step,
# service restart, or health check does not leave the host on a half-written
# release. Persistent data, uploads, logs, host static files, the virtualenv,
# and .env remain in place and are deliberately excluded from this snapshot.
rollback_snapshot_excludes=()
if [ "$skip_legacy_database" -eq 1 ]; then
  rollback_snapshot_excludes+=(--exclude='./backend/zppz_v2.db')
fi
tar -C "$app_dir" \
  --exclude='./.deploy' \
  --exclude='./.venv' \
  --exclude='./venv' \
  --exclude='./uploads' \
  --exclude='./logs' \
  --exclude='./data' \
  --exclude='./static' \
  --exclude='./.env' \
  --exclude='./node_modules' \
  --exclude='./frontend/node_modules' \
  --exclude='./*.db' \
  --exclude='./*.sqlite' \
  --exclude='./*.sqlite3' \
  "${rollback_snapshot_excludes[@]}" \
  -czf "$rollback_archive" .
rollback_enabled=1

# Stop the old worker before replacing code or migrating the shared database.
# The web service remains online until the new release is ready to activate.
if [ "$worker_unit_preexisting" -eq 1 ]; then
  sudo -n systemctl stop "$WORKER_SERVICE_NAME" >/dev/null 2>&1 || true
fi

# Copy the built release into the live application directory. Runtime data and
# host-managed static files live outside the archive and are preserved in place.
tar -C "$release_dir" --exclude='./static' -cf - . \
  | tar --no-same-owner --no-same-permissions --delay-directory-restore --touch -C "$app_dir" -xf -

# Host nginx reads precompressed .gz/.br siblings from frontend/dist as a
# different user. --no-same-permissions applies the deploy umask (often 077),
# which would hide that tree. Traverse frontend/ without making the source
# tree listable, and make dist world-readable.
if [ -d "$app_dir/frontend/dist" ]; then
  chmod a+x "$app_dir/frontend"
  chmod -R a+rX "$app_dir/frontend/dist"
fi

mkdir -p "$app_dir/data/uploads" "$app_dir/data/assets"
install_bun_dependencies
service_workdir="$app_dir/backend-ts"
# env sets the address last, because values in the environment file override Environment=.
service_exec="/usr/bin/env HOST=127.0.0.1 PORT=$APP_PORT $bun_bin src/server.ts"
worker_exec="/usr/bin/env $bun_bin src/workers/supervisor.ts"
submission_worker_pattern="$bun_bin src/workers/submissionWorker\.ts$"
webhook_worker_pattern="$bun_bin src/workers/webhookWorker\.ts$"
runtime_environment="Environment=BACKEND_RUNTIME=bun
Environment=ZPPZ_BUN_BIN=$bun_bin"

# Run write-producing database preparation exactly once per deployment, before
# the service master and its workers are started.
# The previous web release may still own legacy in-process upload tasks, so it
# must be stopped before 0016 requeues them into the durable worker table.
sudo -n systemctl stop "$SERVICE_NAME" >/dev/null 2>&1 || true
(
  set -a
  # shellcheck disable=SC1090
  source "$env_file"
  set +a
  # Match the explicit DATA_DIR override in the generated systemd service.
  export DATA_DIR="$app_dir/data"
  cd "$service_workdir"
  exec </dev/null
  "$bun_bin" src/cli/prepare.ts
  "$bun_bin" src/cli/manage.ts worker-recover
  "$bun_bin" src/cli/manage.ts storage-check
  "$bun_bin" src/cli/manage.ts preview-check
  "$bun_bin" src/cli/manage.ts worker-check
  if [ -n "$owner_user_code" ]; then
    "$bun_bin" src/cli/manage.ts set-owner --user-code "$owner_user_code"
  else
    echo "OWNER_USER_CODE is empty; keeping the current owner unchanged."
  fi
)

worker_unit_candidate="$(mktemp "$deploy_state_dir/.worker-unit.XXXXXX")"
cat > "$worker_unit_candidate" <<EOF
[Unit]
Description=ZPPZ Submission and Webhook Workers
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
Group=$RUN_GROUP
WorkingDirectory=$service_workdir
EnvironmentFile=-$env_file
Environment=DATA_DIR=$app_dir/data
ExecStart=$worker_exec
Nice=10
IOSchedulingClass=best-effort
IOSchedulingPriority=7
Restart=always
RestartSec=5
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
EOF

if [ "$worker_unit_preexisting" -eq 1 ]; then
  if ! install_unit_file "$worker_unit_candidate" "$worker_service_file" 2>/dev/null; then
    echo "::warning::The existing Worker unit could not be updated; keeping its current definition." >&2
  fi
elif install_unit_file "$worker_unit_candidate" "$worker_service_file" 2>/dev/null; then
  worker_unit_created=1
  worker_service_mode="separate"
else
  echo "::warning::No passwordless permission to create $worker_service_file; running the submission Worker inside the Web service cgroup." >&2
fi
rm -f -- "$worker_unit_candidate"

if [ "$worker_service_mode" = "combined" ]; then
  service_exec="/bin/bash $app_dir/scripts/run_web_with_worker.sh"
fi

sudo -n tee "$service_file" >/dev/null <<EOF
[Unit]
Description=ZPPZ Web
After=network.target

[Service]
Type=simple
User=$RUN_USER
Group=$RUN_GROUP
WorkingDirectory=$service_workdir
EnvironmentFile=-$env_file
Environment=PORT=$APP_PORT
Environment=DATA_DIR=$app_dir/data
$runtime_environment
Environment=ZPPZ_APP_PORT=$APP_PORT
Environment=ZPPZ_WEB_CONCURRENCY=$WEB_CONCURRENCY
ExecStart=$service_exec
KillMode=control-group
TimeoutStopSec=30
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

sudo -n systemctl daemon-reload
sudo -n systemctl enable "$SERVICE_NAME"
if [ "$worker_service_mode" = "separate" ]; then
  sudo -n systemctl enable "$WORKER_SERVICE_NAME"
fi

pkill -TERM -u "$RUN_USER" -f "uvicorn app.main:app" || true
sleep 2
pkill -KILL -u "$RUN_USER" -f "uvicorn app.main:app" || true

# The Bun snippet reads the port from the environment, so the shell must not expand it.
# shellcheck disable=SC2016
ZPPZ_HEALTH_PORT="$APP_PORT" ZPPZ_RUN_USER="$RUN_USER" "$bun_bin" -e '
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
const portHex = Number(process.env.ZPPZ_HEALTH_PORT).toString(16).toUpperCase().padStart(4, "0");
const targets = new Set();
for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
  let lines = [];
  try { lines = readFileSync(table, "utf8").split("\n").slice(1); } catch { continue; }
  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 10) continue;
    const local = parts[1];
    if (parts[3] === "0A" && local.slice(local.lastIndexOf(":") + 1).toUpperCase() === portHex) targets.add(parts[9]);
  }
}
if (targets.size) {
  const current = String(process.pid);
  const killed = [];
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid) || pid === current) continue;
    let fds = [];
    try { fds = readdirSync(`/proc/${pid}/fd`); } catch { continue; }
    for (const fd of fds) {
      let link = "";
      try { link = readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
      if (link.startsWith("socket:[") && targets.has(link.slice(8, -1))) {
        try { process.kill(Number(pid), "SIGTERM"); killed.push(pid); } catch {}
        break;
      }
    }
  }
  if (killed.length) {
    console.log(`Terminated stale listener(s) on port ${process.env.ZPPZ_HEALTH_PORT}: ${killed.join(", ")}`);
    await Bun.sleep(2000);
  } else {
    console.log(`Port ${process.env.ZPPZ_HEALTH_PORT} is still occupied, but no killable process was visible to ${process.env.ZPPZ_RUN_USER}.`);
  }
}
' </dev/null || true

if [ "$worker_service_mode" = "separate" ]; then
  sudo -n systemctl restart "$WORKER_SERVICE_NAME"
fi
sudo -n systemctl restart "$SERVICE_NAME"

sleep 3
if [ "$worker_service_mode" = "separate" ]; then
  if ! systemctl is-active --quiet "$WORKER_SERVICE_NAME"; then
    echo "Service $WORKER_SERVICE_NAME failed to stay active after restart." >&2
    systemctl --no-pager --full status "$WORKER_SERVICE_NAME" >&2 || true
    journalctl -u "$WORKER_SERVICE_NAME" --no-pager -n 160 >&2 || true
    exit 1
  fi
fi
# ser1 (~1.6G RAM) runs one submission worker.
submission_workers="$(pgrep -u "$RUN_USER" -fc -- "$submission_worker_pattern" || true)"
if [ "${submission_workers:-0}" -ne 1 ]; then
  echo "Expected 1 submission worker, found ${submission_workers:-0}." >&2
  systemctl --no-pager --full status "$SERVICE_NAME" >&2 || true
  journalctl -u "$SERVICE_NAME" --no-pager -n 160 >&2 || true
  if [ "$worker_service_mode" = "separate" ]; then
    systemctl --no-pager --full status "$WORKER_SERVICE_NAME" >&2 || true
    journalctl -u "$WORKER_SERVICE_NAME" --no-pager -n 160 >&2 || true
  fi
  exit 1
fi
if ! pgrep -u "$RUN_USER" -f -- "$webhook_worker_pattern" >/dev/null; then
  echo "The Webhook Worker did not stay active." >&2
  systemctl --no-pager --full status "$SERVICE_NAME" >&2 || true
  if [ "$worker_service_mode" = "separate" ]; then
    systemctl --no-pager --full status "$WORKER_SERVICE_NAME" >&2 || true
  fi
  exit 1
fi
if ! systemctl is-active --quiet "$SERVICE_NAME"; then
  echo "Service $SERVICE_NAME failed to stay active after restart." >&2
  systemctl --no-pager --full status "$SERVICE_NAME" >&2 || true
  journalctl -u "$SERVICE_NAME" --no-pager -n 160 >&2 || true
  exit 1
fi

# shellcheck disable=SC2016
if ! ZPPZ_HEALTH_PORT="$APP_PORT" "$bun_bin" -e '
const url = `http://127.0.0.1:${process.env.ZPPZ_HEALTH_PORT}/health`;
const deadline = Date.now() + 60000;
let lastError = "";
let attempt = 0;
while (Date.now() < deadline) {
  attempt += 1;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (response.status >= 400) throw new Error(`health check returned HTTP ${response.status}`);
    console.log(`health check passed for ${url} after ${attempt} attempt(s)`);
    process.exit(0);
  } catch (error) {
    lastError = String(error);
    const remaining = deadline - Date.now();
    if (remaining > 0) await Bun.sleep(Math.min(2000, remaining));
  }
}
console.error(`health check failed for ${url} after ${attempt} attempt(s): ${lastError}`);
process.exit(1);
' </dev/null
then
  systemctl --no-pager --full status "$SERVICE_NAME" >&2 || true
  journalctl -u "$SERVICE_NAME" --no-pager -n 160 >&2 || true
  exit 1
fi

if ! (
  set -a
  # shellcheck disable=SC1090
  source "$env_file"
  set +a
  # shellcheck disable=SC2016
  "$bun_bin" -e '
const enabled = (process.env.PREVIEW_ENABLED ?? "").toLowerCase();
if (["1", "true", "yes", "on"].includes(enabled)) {
  const url = process.env.PREVIEW_PLAYER_URL ?? "";
  if (!url) {
    console.error("PREVIEW_PLAYER_URL is empty");
    process.exit(1);
  }
  const errors = [];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          Accept: "text/html",
          Range: "bytes=0-1023",
          "User-Agent": "Mozilla/5.0 (compatible; zppz-deploy-health/1.0)",
        },
        signal: AbortSignal.timeout(15000),
      });
      if (response.status >= 400) throw new Error(`preview player returned HTTP ${response.status}`);
      if (!(response.headers.get("Content-Type") ?? "").includes("text/html")) throw new Error("preview player did not return text/html");
      await response.arrayBuffer();
      console.log(`preview player is reachable from the application host: ${url}`);
      process.exit(0);
    } catch (error) {
      errors.push(`attempt ${attempt}: ${error}`);
      if (attempt < 3) await Bun.sleep(attempt * 2000);
    }
  }
  console.error(`preview player could not be reached from the application host: ${url}; ${errors.join("; ")}`);
  process.exit(1);
}
' </dev/null
)
then
  # The immutable player URL, MIME types, and CSP were already checked from the
  # public Internet by publish_preview_player.py. The application server never
  # proxies or fetches player assets at runtime, so a host-specific egress or
  # Cloudflare bot-filter failure must not roll back an otherwise healthy app.
  echo "::warning::Application host could not reach the preview player after retries; public CDN verification already passed, continuing activation." >&2
fi

rollback_enabled=0
rm -f "$archive_path"
rm -f "$rollback_archive"
rm -f "$rollback_env"
rm -f "$rollback_service_unit" "$rollback_worker_unit"

if [ "$KEEP_RELEASES" -gt 0 ]; then
  mapfile -t old_releases < <(find "$releases_dir" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' | sort -rn | awk '{print $2}' | tail -n +"$((KEEP_RELEASES + 1))")
  for old_release in "${old_releases[@]}"; do
    rm -rf "$old_release"
  done
fi

sudo -n systemctl --no-pager --full status "$SERVICE_NAME"
if [ "$worker_service_mode" = "separate" ]; then
  sudo -n systemctl --no-pager --full status "$WORKER_SERVICE_NAME"
else
  echo "Submission and Webhook Workers are active inside the $SERVICE_NAME cgroup."
fi
