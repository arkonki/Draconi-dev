#!/usr/bin/env bash
set -Eeuo pipefail

readonly REPOSITORY_URL="https://github.com/arkonki/Draconi-dev.git"
readonly DEPLOY_BRANCH="Postgres-SQL"
readonly PM2_APP_NAME="draconi-api"

# Bash reads a script while it runs, and this script fast-forwards the checkout it may live in. Run
# from a private temporary copy so an updated deploy.sh can never change the code that is executing.
if [[ -z "${DRACONI_DEPLOY_SELF_COPY:-}" ]]; then
  self_copy="$(mktemp "${TMPDIR:-/tmp}/draconi-deploy.XXXXXX")"
  cp -- "${BASH_SOURCE[0]}" "${self_copy}"
  DRACONI_DEPLOY_ORIGIN="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)" \
    DRACONI_DEPLOY_SELF_COPY=1 exec bash "${self_copy}" "$@"
fi
rm -f -- "${BASH_SOURCE[0]}" 2>/dev/null || true
readonly SCRIPT_DIR="${DRACONI_DEPLOY_ORIGIN:?deploy.sh must be started as ./deploy.sh}"

# Where the Git checkout is. When the script itself sits in a checkout, that checkout is used.
if [[ -n "${DRACONI_APP_DIR:-}" ]]; then
  APP_DIR="${DRACONI_APP_DIR}"
elif [[ -d "${SCRIPT_DIR}/.git" && -f "${SCRIPT_DIR}/server/index.js" ]]; then
  APP_DIR="${SCRIPT_DIR}"
else
  APP_DIR="${HOME}/apps/draconi"
fi
readonly APP_DIR

# Where the built frontend is copied (rsync --delete). Never the checkout itself:
#   - DRACONI_PUBLIC_DIR wins when set.
#   - Started from a web root (not a checkout): that directory, as before.
#   - Started from the checkout: ~/htdocs/draconi when it exists; otherwise nothing is copied, because the
#     Node API serves APP_DIR/dist directly.
if [[ -n "${DRACONI_PUBLIC_DIR:-}" ]]; then
  PUBLIC_DIR="${DRACONI_PUBLIC_DIR}"
elif [[ "${SCRIPT_DIR}" != "${APP_DIR}" ]]; then
  PUBLIC_DIR="${SCRIPT_DIR}"
elif [[ -d "${HOME}/htdocs/draconi" ]]; then
  PUBLIC_DIR="${HOME}/htdocs/draconi"
else
  PUBLIC_DIR=""
fi
readonly PUBLIC_DIR
readonly ENV_FILE="${DRACONI_ENV_FILE:-${HOME}/.config/draconi/production.env}"
readonly DATA_DIR="${DRACONI_DATA_DIR:-${HOME}/.local/share/draconi}"
readonly LOCK_DIR="${TMPDIR:-/tmp}/draconi-deploy-${USER}.lock"

PULL_ONLY=false
NO_RESTART=false

usage() {
  cat <<'USAGE'
Usage: ./deploy.sh [--pull-only] [--no-restart]

  --pull-only   Clone or fast-forward the Postgres-SQL branch, then stop.
  --no-restart  Build and publish the frontend without starting/restarting PM2.

It can be run from the Git checkout itself (cd ~/apps/draconi && ./deploy.sh) or from a web root.

Optional path overrides:
  DRACONI_APP_DIR     Private Git checkout (default: the checkout containing this script,
                      otherwise $HOME/apps/draconi)
  DRACONI_PUBLIC_DIR  Frontend copy destination (default: this script's directory when it is a web
                      root; $HOME/htdocs/draconi when run from the checkout and that exists; else none)
  DRACONI_ENV_FILE    API environment file (default: $HOME/.config/draconi/production.env)
  DRACONI_DATA_DIR    Upload/backup root (default: $HOME/.local/share/draconi)
USAGE
}

fail() {
  printf 'Deployment failed: %s\n' "$*" >&2
  exit 1
}

while (($# > 0)); do
  case "$1" in
    --pull-only) PULL_ONLY=true ;;
    --no-restart) NO_RESTART=true ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      usage >&2
      fail "Unknown argument: $1"
      ;;
  esac
  shift
done

# The frontend is published with `rsync --delete`, so the publish directory must never be (or contain)
# the git checkout. Running this script from inside the checkout used to wipe .git, server/ and src/.
resolve_dir() { (cd -- "$1" 2>/dev/null && pwd -P) || printf '%s' "$1"; }
resolved_app_dir="$(resolve_dir "${APP_DIR}")"
if [[ -n "${PUBLIC_DIR}" ]]; then
  resolved_public_dir="$(resolve_dir "${PUBLIC_DIR}")"
  if [[ "${resolved_public_dir}" == "${resolved_app_dir}" || "${resolved_app_dir}" == "${resolved_public_dir}"/* ]]; then
    fail "Refusing to publish: ${resolved_public_dir} is (or contains) the Git checkout ${resolved_app_dir}. Unset DRACONI_PUBLIC_DIR or point it at a different directory."
  fi
fi
printf 'Checkout: %s\nPublishing frontend to: %s\n' "${APP_DIR}" "${PUBLIC_DIR:-(nowhere, the API serves dist directly)}"

for command_name in git npm rsync sed; do
  command -v "${command_name}" >/dev/null 2>&1 || fail "Required command not found: ${command_name}"
done

if ! mkdir "${LOCK_DIR}" 2>/dev/null; then
  fail "Another deployment may be running (${LOCK_DIR} exists)"
fi
trap 'rmdir "${LOCK_DIR}" 2>/dev/null || true' EXIT INT TERM

mkdir -p "$(dirname -- "${APP_DIR}")"

if [[ ! -d "${APP_DIR}/.git" ]]; then
  if [[ -e "${APP_DIR}" ]] && [[ -n "$(find "${APP_DIR}" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]]; then
    fail "${APP_DIR} exists and is not an empty Git checkout"
  fi

  printf 'Cloning %s (%s)...\n' "${REPOSITORY_URL}" "${DEPLOY_BRANCH}"
  git clone --branch "${DEPLOY_BRANCH}" --single-branch "${REPOSITORY_URL}" "${APP_DIR}"
else
  actual_remote="$(git -C "${APP_DIR}" remote get-url origin 2>/dev/null || true)"
  [[ "${actual_remote}" == "${REPOSITORY_URL}" ]] \
    || fail "Unexpected origin in ${APP_DIR}: ${actual_remote:-missing}"

  # Older checkouts still track part of dist; discard prior generated build output
  # so the pull that stops tracking it cannot conflict. A no-op once dist is untracked.
  git -C "${APP_DIR}" restore --worktree -- dist 2>/dev/null || true

  if [[ -n "$(git -C "${APP_DIR}" status --porcelain --untracked-files=no)" ]]; then
    fail "Tracked local changes exist in ${APP_DIR}; commit or remove them before deploying"
  fi

  printf 'Fetching %s...\n' "${DEPLOY_BRANCH}"
  git -C "${APP_DIR}" fetch --prune origin "${DEPLOY_BRANCH}"
  git -C "${APP_DIR}" checkout "${DEPLOY_BRANCH}"
  git -C "${APP_DIR}" merge --ff-only "origin/${DEPLOY_BRANCH}"
fi

commit_ref="$(git -C "${APP_DIR}" rev-parse --short HEAD)"
printf 'Checked out %s at %s.\n' "${DEPLOY_BRANCH}" "${commit_ref}"

if [[ "${PULL_ONLY}" == true ]]; then
  exit 0
fi

if [[ "${NO_RESTART}" == false ]]; then
  command -v pm2 >/dev/null 2>&1 || fail "PM2 is required to run the API"
  command -v psql >/dev/null 2>&1 || fail "psql is required to verify PostgreSQL access"
  command -v pg_dump >/dev/null 2>&1 || fail "pg_dump is required for the pre-deployment database backup"

  if [[ ! -f "${ENV_FILE}" ]]; then
    cat >&2 <<EOF
The deployment environment file is missing:
  ${ENV_FILE}

Create it with at least DATABASE_URL, ADMIN_EMAIL, ADMIN_USERNAME,
ADMIN_PASSWORD, and PORT. Use a strong password; never use change-me-now.
Use --no-restart only when intentionally publishing the frontend without the API.
EOF
    exit 1
  fi

  set -a
  # shellcheck source=/dev/null
  source "${ENV_FILE}"
  set +a

  : "${DATABASE_URL:?DATABASE_URL must be set in ${ENV_FILE}}"
  : "${ADMIN_EMAIL:?ADMIN_EMAIL must be set in ${ENV_FILE}}"
  : "${ADMIN_USERNAME:?ADMIN_USERNAME must be set in ${ENV_FILE}}"
  : "${ADMIN_PASSWORD:?ADMIN_PASSWORD must be set in ${ENV_FILE}}"
  : "${ELKDATA_APP_IP:?ELKDATA_APP_IP must be supplied by Veebimajutus for the application bind address}"
  [[ "${ADMIN_PASSWORD}" != "change-me-now" ]] || fail "Refusing to deploy with the default administrator password"

  export NODE_ENV=production
  export PORT="${PORT:-3000}"
  export STORAGE_ROOT="${STORAGE_ROOT:-${DATA_DIR}/storage}"
  export BACKUP_ROOT="${BACKUP_ROOT:-${DATA_DIR}/backups}"
  readonly API_PROXY_HOST="${ELKDATA_APP_IP}"
  export PUBLIC_BASE_URL="${PUBLIC_BASE_URL:-https://draconi.ee}"
  export AUTH_MODE="${AUTH_MODE:-oauth}"
  # The digital game runs beside this app as a program of its own; the API hands its folder over to it.
  if [[ "${PUBLIC_BASE_URL}" == "https://draconi.ee" ]]; then
    export GAME_ORIGIN="${GAME_ORIGIN-https://draconi.ee/mistyvale}"
    export GAME_UPSTREAM="${GAME_UPSTREAM-http://${API_PROXY_HOST}:3700}"
  fi
  export MCP_INTERNAL_API_BASE_URL="${MCP_INTERNAL_API_BASE_URL:-http://${API_PROXY_HOST}:${PORT}}"

  [[ "${STORAGE_ROOT}" != "${BACKUP_ROOT}" ]] || fail "STORAGE_ROOT and BACKUP_ROOT must be different"
  [[ "${PORT}" =~ ^[0-9]+$ ]] || fail "PORT must be numeric"
  [[ "${API_PROXY_HOST}" =~ ^[A-Za-z0-9.-]+$ ]] || fail "ELKDATA_APP_IP must be an IPv4 address or hostname"
  [[ "${PUBLIC_BASE_URL}" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] \
    || fail "PUBLIC_BASE_URL must be an HTTPS origin without a trailing slash or path"
  [[ "${AUTH_MODE}" != "development_token" ]] \
    || fail "Refusing to expose the production MCP endpoint with development-token authentication"
  mkdir -p "${STORAGE_ROOT}" "${BACKUP_ROOT}"
  chmod 700 "${STORAGE_ROOT}" "${BACKUP_ROOT}"

  psql "${DATABASE_URL}" --no-psqlrc --set ON_ERROR_STOP=1 --tuples-only --command 'SELECT 1' >/dev/null \
    || fail "Unable to connect to PostgreSQL using DATABASE_URL"

  predeploy_backup_dir="${BACKUP_ROOT}/predeploy"
  mkdir -p "${predeploy_backup_dir}"
  chmod 700 "${predeploy_backup_dir}"
  predeploy_backup="${predeploy_backup_dir}/database-$(date -u '+%Y%m%dT%H%M%SZ')-${commit_ref}.dump"
  printf 'Creating pre-deployment PostgreSQL backup...\n'
  pg_dump "${DATABASE_URL}" --format=custom --no-owner --no-acl --file="${predeploy_backup}" \
    || fail "Unable to create pre-deployment PostgreSQL backup"
  chmod 600 "${predeploy_backup}"
  printf 'Database backup stored at %s.\n' "${predeploy_backup}"
  # Keep the newest dumps (PREDEPLOY_DUMPS_TO_KEEP, default 10, and anything under PREDEPLOY_DUMP_MIN_AGE_DAYS
  # days old). A failure here must never stop a deployment.
  node "${APP_DIR}/server/backupRetention.js" "${BACKUP_ROOT}" || printf 'Warning: old database dumps were not pruned.\n' >&2
fi

# Build for the public URL. Production uses draconi.ee at the domain root;
# override these in production.env only when publishing below another path.
export VITE_BASE_PATH="${VITE_BASE_PATH:-/}"
export VITE_API_BASE_URL="${VITE_API_BASE_URL:-${VITE_BASE_PATH}api}"
[[ "${VITE_BASE_PATH}" == "/" || "${VITE_BASE_PATH}" == /*/ ]] \
  || fail "VITE_BASE_PATH must be / or begin and end with /"

printf 'Installing frontend dependencies and building...\n'
(
  cd "${APP_DIR}"
  npm ci --include=dev
  COMMIT_REF="${commit_ref}" npm run build
)

# Never publish or restart onto an incomplete build: the Node API serves ${APP_DIR}/dist directly,
# and pulling a commit that stops tracking old dist files deletes them from the checkout.
for required_file in index.html sw.js manifest.webmanifest dragonbane-icon.png icons/icon-192x192.png; do
  [[ -s "${APP_DIR}/dist/${required_file}" ]] \
    || fail "Build output is incomplete: dist/${required_file} is missing"
done
compgen -G "${APP_DIR}/dist/assets/*.js" >/dev/null || fail "Build output is incomplete: dist/assets has no JavaScript"

printf 'Installing production API dependencies...\n'
(
  cd "${APP_DIR}/server"
  npm ci --omit=dev
)

# Copies the built frontend to the web root. The API also serves APP_DIR/dist itself, so with no
# publish directory configured this is skipped.
publish_frontend() {
  if [[ -z "${PUBLIC_DIR}" ]]; then
    printf 'No publish directory configured; the API serves %s/dist directly.\n' "${APP_DIR}"
    return 0
  fi
  mkdir -p "${PUBLIC_DIR}"
  printf 'Publishing frontend to %s...\n' "${PUBLIC_DIR}"
  rsync -a --delete-delay \
    --exclude '/deploy.sh' \
    --exclude '/.htaccess' \
    --exclude '/.well-known/' \
    "${APP_DIR}/dist/" "${PUBLIC_DIR}/"
}

if [[ "${NO_RESTART}" == true ]]; then
  publish_frontend
  printf 'Frontend deployed. PM2 restart skipped by request.\n'
  exit 0
fi

if pm2 describe "${PM2_APP_NAME}" >/dev/null 2>&1; then
  printf 'Restarting %s...\n' "${PM2_APP_NAME}"
  pm2 restart "${PM2_APP_NAME}" --update-env
else
  printf 'Starting %s...\n' "${PM2_APP_NAME}"
  pm2 start "${APP_DIR}/server/index.js" \
    --name "${PM2_APP_NAME}" \
    --cwd "${APP_DIR}" \
    --interpreter node \
    --time
fi

health_url="http://${API_PROXY_HOST}:${PORT}/api/health"
healthy=false
for _attempt in {1..20}; do
  if curl --fail --silent --show-error "${health_url}" >/dev/null 2>&1; then
    healthy=true
    break
  fi
  sleep 1
done

[[ "${healthy}" == true ]] || fail "API health check failed: ${health_url}"

oauth_metadata_url="http://${API_PROXY_HOST}:${PORT}/.well-known/oauth-authorization-server"
curl --fail --silent --show-error "${oauth_metadata_url}" >/dev/null \
  || fail "OAuth discovery check failed: ${oauth_metadata_url}"
mcp_status="$(curl --silent --output /dev/null --write-out '%{http_code}' "http://${API_PROXY_HOST}:${PORT}/mcp")"
[[ "${mcp_status}" == "401" ]] || fail "MCP unauthenticated check returned HTTP ${mcp_status}, expected 401"

if [[ -n "${PUBLIC_DIR}" ]]; then
  apache_template="${APP_DIR}/hosting/apache.htaccess.template"
  [[ -f "${apache_template}" ]] || fail "Apache proxy template is missing: ${apache_template}"
  mkdir -p "${PUBLIC_DIR}"
  apache_config_next="${PUBLIC_DIR}/.htaccess.draconi-next"
  sed \
    -e "s/__DRACONI_API_HOST__/${API_PROXY_HOST}/g" \
    -e "s/__DRACONI_API_PORT__/${PORT}/g" \
    "${apache_template}" > "${apache_config_next}"
  chmod 644 "${apache_config_next}"
  mv "${apache_config_next}" "${PUBLIC_DIR}/.htaccess"
fi

publish_frontend

pm2 save
printf 'Deployment %s completed successfully.\n' "${commit_ref}"
