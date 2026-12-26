#!/bin/sh
# Platter installer. Read docs/DEPLOYMENT.md before granting Docker access.
#
#   sh ./install.sh --build --yes                  # build the checkout locally
#   sh ./install.sh --image registry/platter:tag   # use an existing image
#
# Uses Docker Compose v2 and curl or wget. Preserves existing settings and
# data ownership. Only the new data directory may need a one-time ownership
# change inside the daemon's user namespace. No packages or sudo required.

set -eu

# ---------------------------------------------------------------------------
# Defaults. Every one is overridable by environment variable or flag.
# ---------------------------------------------------------------------------

PLATTER_DIR="${PLATTER_DIR:-./platter}"
PLATTER_PORT="${PLATTER_PORT:-8080}"
PLATTER_IMAGE="${PLATTER_IMAGE:-ghcr.io/thekozugroup/platter:latest}"
PLATTER_PUBLIC_HOST="${PLATTER_PUBLIC_HOST:-}"
PLATTER_BIND="${PLATTER_BIND:-127.0.0.1}"
PLATTER_DOCKER_SOCKET="${PLATTER_DOCKER_SOCKET:-}"
BUILD=no
LOCAL_IMAGE=platter:local
# Where Platter keeps everything: its database, every server's files, and backups. This is a
# host directory mounted into the container at THE SAME absolute path, which is what lets
# Platter and the Docker daemon mean the same thing by the same path. A named volume cannot:
# the daemon resolves the bind sources Platter asks for on the host, so Platter would write a
# server's mods into its volume while the game read an empty directory somewhere else.
PLATTER_DATA_DIR="${PLATTER_DATA_DIR:-}"

CONTAINER_NAME=platter
READY_PATH=/api/v1/system/ready
READY_TIMEOUT=300

# Enough for the image (~900 MB) and a little room. Game server worlds land in the Docker
# volume and dwarf this, hence the separate, larger advisory threshold.
DISK_REQUIRED_MB=2048
DISK_COMFORTABLE_MB=10240

ASSUME_YES=no

# ---------------------------------------------------------------------------
# Output. Colour only when a terminal is actually attached.
# ---------------------------------------------------------------------------

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  B=$(printf '\033[1m')
  D=$(printf '\033[2m')
  R=$(printf '\033[0m')
  RED=$(printf '\033[31m')
  YEL=$(printf '\033[33m')
  GRN=$(printf '\033[32m')
else
  B='' D='' R='' RED='' YEL='' GRN=''
fi

say() { printf '%s\n' "$*"; }
step() { printf '%s==>%s %s\n' "$B" "$R" "$*"; }
info() { printf '    %s\n' "$*"; }
note() { printf '    %s%s%s\n' "$D" "$*" "$R"; }
warn() { printf '%swarning:%s %s\n' "$YEL" "$R" "$*" >&2; }

# Failures print the problem and then the fix, because "port 8080 is in use" on its own has
# never helped anybody.
die() {
  printf '\n%serror:%s %s\n' "$RED" "$R" "$1" >&2
  shift
  for _line in "$@"; do printf '       %s\n' "$_line" >&2; done
  printf '\n' >&2
  exit 1
}

# ---------------------------------------------------------------------------
# Reading input when stdin is the script itself.
#
# Under `curl … | sh` stdin is the pipe carrying this file, so `read` would consume the
# script's own remaining bytes. Every prompt therefore goes to /dev/tty, and when there is no
# tty (CI, a container build) the script takes the default and says so rather than hanging.
# ---------------------------------------------------------------------------

# Note the shape of the probe. `[ -r /dev/tty ]` is *not* enough: the device node exists and
# is mode 666 on a machine with no controlling terminal, so the permission test passes and the
# first write then fails with ENXIO. The only reliable check is to open it. That happens inside
# a subshell because a redirection failure on a special builtin such as `exec` is required by
# POSIX to abort the shell — in a subshell it aborts only the subshell.
TTY=''
if (exec 3>/dev/tty) 2>/dev/null; then TTY=/dev/tty; fi

# ask <question> <default> -> answer on stdout
ask() {
  _q=$1
  _d=$2
  if [ -z "$TTY" ] || [ "$ASSUME_YES" = yes ]; then
    printf '%s\n' "$_d"
    return 0
  fi
  printf '%s [%s]: ' "$_q" "$_d" >"$TTY"
  IFS= read -r _a <"$TTY" || _a=''
  [ -n "$_a" ] || _a=$_d
  printf '%s\n' "$_a"
}

# confirm <question> -> 0 for yes. Defaults to yes; a missing tty is treated as yes, because
# piping this script into a shell is itself the consent.
confirm() {
  [ "$ASSUME_YES" = yes ] && return 0
  [ -z "$TTY" ] && return 0
  printf '%s [Y/n]: ' "$1" >"$TTY"
  IFS= read -r _a <"$TTY" || _a=''
  case "$_a" in
  '' | y | Y | yes | YES | Yes) return 0 ;;
  *) return 1 ;;
  esac
}

# ---------------------------------------------------------------------------
# --help
# ---------------------------------------------------------------------------

usage() {
  cat <<'EOF'
Platter installer — self-hosted control panel for game servers.

USAGE
  install.sh [options]
  sh ./install.sh --build --yes

WHAT IT DOES
  Writes .env and docker-compose.yml into a directory (default ./platter), starts one
  container with a host data directory, and waits for the panel to answer. Running it again upgrades
  that install in place while keeping existing .env values.

OPTIONS
  -d, --dir PATH         Install directory              (default: ./platter)
  -p, --port PORT        Port for the web interface     (default: 8080)
      --build            Build platter:local from this checkout and skip registry pulls
  -i, --image REF        Container image to run         (default: ghcr.io/thekozugroup/platter:latest)
  -D, --data-dir PATH    Where servers, backups and the database live
                         (default: <install dir>/data)
  -b, --bind ADDRESS     Interface to publish the web interface on
                         (IPv4, default: 127.0.0.1 for local setup)
  -H, --public-host HOST Address players use to reach game servers
                         (default: this host's address on its default route)
  -y, --yes              Take every default; never prompt
  -h, --help             This text

ENVIRONMENT
  PLATTER_DIR, PLATTER_PORT, PLATTER_IMAGE, PLATTER_PUBLIC_HOST, PLATTER_BIND,
  PLATTER_DATA_DIR
      Same as the flags above. Existing .env settings win on upgrades.
  PLATTER_DOCKER_SOCKET
      Local Docker socket path. Defaults to the current Unix socket endpoint.
  NO_COLOR
      Set to disable colour.

AFTER INSTALLING
  Open the URL it prints and create the first account. That account owns the installation;
  there is no default password to change and no account is created for you.

  Manage it with docker compose from the install directory:
      docker compose logs -f      docker compose restart
      docker compose down
  Repeat the original install command to upgrade.

REQUIREMENTS
  Local Docker with Compose v2, and curl or wget. --build requires BuildKit.

  The compose file mounts /var/run/docker.sock. That is equivalent to root on this host.
  Read docs/DEPLOYMENT.md before exposing an instance to the internet.

  https://github.com/thekozugroup/Platter
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
  -h | --help)
    usage
    exit 0
    ;;
  -d | --dir)
    [ $# -ge 2 ] || die "--dir needs a path." "Example: --dir /opt/platter"
    PLATTER_DIR=$2
    shift 2
    ;;
  -p | --port)
    [ $# -ge 2 ] || die "--port needs a number." "Example: --port 9000"
    PLATTER_PORT=$2
    shift 2
    ;;
  --build)
    BUILD=yes
    shift
    ;;
  -i | --image)
    IMAGE_FLAG=yes
    [ $# -ge 2 ] || die "--image needs a reference." "Example: --image ghcr.io/thekozugroup/platter:0.1.0"
    PLATTER_IMAGE=$2
    shift 2
    ;;
  -b | --bind)
    [ $# -ge 2 ] || die "--bind needs an address." "Example: --bind 127.0.0.1"
    PLATTER_BIND=$2
    shift 2
    ;;
  -D | --data-dir)
    [ $# -ge 2 ] || die "--data-dir needs a path." "Example: --data-dir /srv/platter/data"
    PLATTER_DATA_DIR=$2
    shift 2
    ;;
  -H | --public-host)
    [ $# -ge 2 ] || die "--public-host needs a hostname or address." "Example: --public-host play.example.com"
    PLATTER_PUBLIC_HOST=$2
    shift 2
    ;;
  -y | --yes)
    ASSUME_YES=yes
    shift
    ;;
  *)
    die "Unknown option: $1" "Run 'install.sh --help' for the list."
    ;;
  esac
done

# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------

have() { command -v "$1" >/dev/null 2>&1; }

# One HTTP probe, whichever client this machine has. Used only against 127.0.0.1.
http_ok() {
  if have curl; then
    curl --noproxy '*' -fsS -m 5 "$1" >/dev/null 2>&1
  elif have wget; then
    wget --no-proxy -q -T 5 -O /dev/null "$1" >/dev/null 2>&1
  else
    return 1
  fi
}

# ---------------------------------------------------------------------------
# Preflight
# ---------------------------------------------------------------------------

preflight() {
  step "Checking this machine"

  if ! have docker; then
    die "Docker is not installed." \
      "Install it, then run this again:" \
      "  Linux         curl -fsSL https://get.docker.com | sh" \
      "  macOS/Windows https://docs.docker.com/desktop/" \
      "  Debian/Ubuntu https://docs.docker.com/engine/install/"
  fi
  info "docker            $(docker --version 2>/dev/null | sed 's/,.*//')"

  if ! docker info >/dev/null 2>&1; then
    die "Docker is installed but its daemon is not reachable." \
      "Start it and check you may talk to it:" \
      "  sudo systemctl start docker      # systemd hosts" \
      "  open -a Docker                   # macOS, Docker Desktop" \
      "If it is running, your user is probably not in the 'docker' group:" \
      "  sudo usermod -aG docker \"\$USER\"   # then log out and back in" \
      "Verify with: docker info"
  fi
  info "daemon            reachable"

  if docker compose version >/dev/null 2>&1; then
    info "compose           $(docker compose version --short 2>/dev/null || echo v2)"
  else
    die "Docker Compose is not available." \
      "Install the compose plugin:" \
      "  Debian/Ubuntu sudo apt-get install docker-compose-plugin" \
      "  Fedora/RHEL   sudo dnf install docker-compose-plugin" \
      "  macOS/Windows it ships with Docker Desktop" \
      "Verify with: docker compose version"
  fi

  if ! have curl && ! have wget; then
    die "Neither curl nor wget is installed." \
      "One of them is needed to wait for Platter to come up:" \
      "  sudo apt-get install curl   # or: sudo dnf install curl"
  fi
}

# The port is only a problem if something *else* holds it. On an upgrade Platter holds it
# itself, and failing there would make the second run of an idempotent script an error.
port_held_by_platter() {
  docker ps --filter "name=^/${CONTAINER_NAME}\$" --format '{{.Ports}}' 2>/dev/null |
    grep -q ":$1->" 2>/dev/null
}

# Several probes because no single one is everywhere: `ss` is iproute2, `netstat` is
# net-tools (dropped from most minimal images), `lsof` and `fuser` are psmisc-ish, and plenty
# of container hosts carry none of them. The curl fallback needs nothing extra — exit code 7
# is specifically "failed to connect", so anything else means something answered or hung,
# which either way means the port is taken.
port_in_use() {
  if have ss; then
    ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$1\$"
  elif have netstat; then
    netstat -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$1\$"
  elif have lsof; then
    lsof -iTCP:"$1" -sTCP:LISTEN -t >/dev/null 2>&1
  elif have fuser; then
    fuser "$1"/tcp >/dev/null 2>&1
  elif have curl; then
    _rc=0
    curl --noproxy '*' -s -o /dev/null --max-time 2 "http://127.0.0.1:$1" 2>/dev/null || _rc=$?
    [ "$_rc" -ne 7 ]
  else
    # Nothing to probe with. Do not fail an install over a check that could not be made —
    # `docker compose up` reports the bind conflict clearly enough on its own.
    return 1
  fi
}

check_port() {
  if port_held_by_platter "$PLATTER_PORT"; then
    info "port $PLATTER_PORT        held by this Platter install (upgrade)"
    return 0
  fi
  if port_in_use "$PLATTER_PORT"; then
    die "Port $PLATTER_PORT is already in use by something else." \
      "See what has it:" \
      "  sudo ss -ltnp | grep :$PLATTER_PORT" \
      "Then either stop that, or give Platter a different port:" \
      "  install.sh --port 9000"
  fi
  info "port $PLATTER_PORT        free"
}

check_disk() {
  _avail=$(df -Pk "$1" 2>/dev/null | awk 'NR==2 {print int($4/1024)}' || true)
  case "$_avail" in
  '' | *[!0-9]*)
    warn "could not read free space on $1; skipping the disk check"
    return 0
    ;;
  esac

  if [ "$_avail" -lt "$DISK_REQUIRED_MB" ]; then
    die "Only ${_avail} MB free on $1; Platter's image needs about ${DISK_REQUIRED_MB} MB." \
      "Free some space, or install somewhere with more room:" \
      "  install.sh --dir /path/with/space" \
      "Docker's own cache is often the culprit:" \
      "  docker system df && docker system prune"
  fi

  if [ "$_avail" -lt "$DISK_COMFORTABLE_MB" ]; then
    info "disk              ${_avail} MB free"
    warn "under ${DISK_COMFORTABLE_MB} MB free — enough to install, but game server worlds and backups grow fast"
  else
    info "disk              ${_avail} MB free"
  fi
}

# ---------------------------------------------------------------------------
# Values people get wrong
# ---------------------------------------------------------------------------

# 48 random bytes, base64. The alphabet is A–Z a–z 0–9 + / = with no `$`, which matters:
# Docker Compose interpolates `$` in .env values, and a secret containing one would be
# silently mangled into something shorter.
generate_secret() {
  if have openssl; then
    openssl rand -base64 48 | tr -d '\n'
    return 0
  fi
  if [ -r /dev/urandom ]; then
    LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom 2>/dev/null | dd bs=1 count=64 2>/dev/null
    return 0
  fi
  return 1
}

# The container can see a different group than the host on Docker Desktop,
# rootless Docker and daemons with user namespace remapping. Measure it with
# the image we are about to run, bypassing its normal entrypoint.
detect_docker_gid() {
  docker run --rm --pull never --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --user 1001:1001 --entrypoint /usr/bin/stat \
    --mount "type=bind,source=$PLATTER_DOCKER_SOCKET,target=/var/run/docker.sock,readonly" \
    "$PLATTER_IMAGE" -Lc %g /var/run/docker.sock
}

# This host's address on the network, taken from the source address the kernel would put on a
# packet leaving by the default route. `ip route get` is a routing-table lookup — it sends
# nothing and works with no internet connection.
#
# This matters more than it looks. PUBLIC_HOST is the address Platter shows players for every
# game server; left at 127.0.0.1 it shows every one of them an address that only resolves on
# the machine the panel is running on.
detect_lan_ip() {
  if have ip; then
    _ip=$(ip -4 route get 1.1.1.1 2>/dev/null |
      sed -n 's/.*[[:space:]]src[[:space:]]\{1,\}\([0-9.]\{1,\}\).*/\1/p' | head -n 1 || true)
    [ -n "${_ip:-}" ] && {
      printf '%s\n' "$_ip"
      return 0
    }
  fi
  if have route && have ipconfig; then # macOS
    _if=$(route -n get default 2>/dev/null | sed -n 's/.*interface: *//p' | head -n 1 || true)
    if [ -n "${_if:-}" ]; then
      _ip=$(ipconfig getifaddr "$_if" 2>/dev/null || true)
      [ -n "${_ip:-}" ] && {
        printf '%s\n' "$_ip"
        return 0
      }
    fi
  fi
  if have hostname; then
    _ip=$(hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' |
      grep -v '^127\.' | head -n 1 || true)
    [ -n "${_ip:-}" ] && {
      printf '%s\n' "$_ip"
      return 0
    }
  fi
  return 1
}

# ---------------------------------------------------------------------------
# .env
#
# An existing file is never rewritten. Keys that are missing get appended; keys that are
# present are left exactly as the operator left them. That is what makes a second run an
# upgrade rather than a reset — in particular it keeps JWT_SECRET, and changing that would
# sign every user out.
# ---------------------------------------------------------------------------

# Never source an operator's .env as shell code. Read simple assignments and
# quoted values, ignoring inline comments and retaining the last assignment.
env_get() {
  [ -f "$ENV_FILE" ] || return 1
  awk -v key="$1" '
    { sub(/^[[:space:]]*(export[[:space:]]+)?/, "") }
    $0 ~ ("^" key "[[:space:]]*=") {
      sub(/^[^=]*=[[:space:]]*/, "")
      sub(/[[:space:]]+#.*/, "")
      sub(/[[:space:]]+$/, "")
      quote=substr($0, 1, 1)
      if ((quote=="\"" || quote=="\047") && substr($0,length)==quote)
        $0=substr($0,2,length-2)
      value=$0
    }
    END { if (length(value)) print value; else exit 1 }
  ' "$ENV_FILE"
}

env_has() { [ -f "$ENV_FILE" ] && grep -qE "^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=" "$ENV_FILE"; }

valid_storage_id() {
  case "$1" in
    *[!a-zA-Z0-9.-]*) return 1 ;;
    .platter-store.????????????) return 0 ;;
    *) return 1 ;;
  esac
}

env_append() {
  env_has "$1" && return 0
  printf '\n%s=%s\n' "$1" "$2" >>"$ENV_FILE"
  info "added $1 to .env"
}

# ---------------------------------------------------------------------------
# Run
# ---------------------------------------------------------------------------

say ''
say "  ${B}Platter${R} — self-hosted game server control panel"
say ''

preflight

# Read installed settings before validating any paths or choosing an image.
case "$PLATTER_DIR" in
  /*) DIR=$PLATTER_DIR ;;
  *) DIR="$(pwd -P)/${PLATTER_DIR#./}" ;;
esac
DIR=${DIR%/}
[ -n "$DIR" ] || die "Choose a dedicated install directory."
if [ -d "$DIR" ]; then DIR=$(cd "$DIR" && pwd -P); fi
ENV_FILE="$DIR/.env"
COMPOSE_FILE="$DIR/docker-compose.yml"
if [ -L "$ENV_FILE" ] || [ -L "$COMPOSE_FILE" ]; then
  die "Refusing to write configuration through a symbolic link in $DIR."
fi
if [ -e "$COMPOSE_FILE" ] && ! grep -q '^# Platter. Managed by install.sh' "$COMPOSE_FILE"; then
  die "An unmanaged docker-compose.yml already exists in $DIR." "Choose a separate --dir for this install."
fi

UPGRADE=no
STORAGE_ID=''
STORAGE_MODE=fresh
DB_URL=
if [ -e "$COMPOSE_FILE" ] && [ ! -e "$ENV_FILE" ]; then
  die "The managed install is missing $ENV_FILE." "Restore the original settings before upgrading."
fi
if [ -e "$ENV_FILE" ]; then
  [ -f "$ENV_FILE" ] && [ -r "$ENV_FILE" ] || die "Cannot read $ENV_FILE."
  UPGRADE=yes
  PLATTER_PORT=$(env_get PLATTER_PORT || echo "$PLATTER_PORT")
  PLATTER_IMAGE=$(env_get PLATTER_IMAGE || echo "$PLATTER_IMAGE")
  PLATTER_BIND=$(env_get PLATTER_BIND || echo "$PLATTER_BIND")
  PLATTER_DOCKER_SOCKET=$(env_get PLATTER_DOCKER_SOCKET || echo "$PLATTER_DOCKER_SOCKET")
  PLATTER_DATA_DIR=$(env_get PLATTER_DATA_DIR) ||
    die "Restore PLATTER_DATA_DIR in $ENV_FILE." "Upgrades never select a new data directory automatically."
  [ -d "$PLATTER_DATA_DIR" ] || die "The configured data directory is missing." \
    "Check that the existing data is mounted at $PLATTER_DATA_DIR before upgrading."
  STORAGE_MODE=legacy
  if [ -f "$COMPOSE_FILE" ] && grep -q '^# Managed storage identity required' "$COMPOSE_FILE"; then
    STORAGE_MODE=existing
  fi
  if env_has PLATTER_STORAGE_ID || [ "$STORAGE_MODE" = existing ]; then
    STORAGE_ID=$(env_get PLATTER_STORAGE_ID || true)
    valid_storage_id "$STORAGE_ID" || die "Restore the original PLATTER_STORAGE_ID in $ENV_FILE."
  fi
  DB_URL=$(env_get DATABASE_URL || true)
  _secret=$(env_get JWT_SECRET || true)
  [ "${#_secret}" -ge 32 ] || die "Set JWT_SECRET in $ENV_FILE to at least 32 characters." \
    "Keep the original secret to preserve existing sessions."
fi

if [ "$BUILD" = yes ]; then
  [ "${IMAGE_FLAG:-no}" = no ] || die "Choose either --build or --image."
  if env_has PLATTER_IMAGE && [ "$PLATTER_IMAGE" != "$LOCAL_IMAGE" ]; then
    die "Build refused to replace the configured image $PLATTER_IMAGE." \
      "To switch to source builds, set PLATTER_IMAGE=$LOCAL_IMAGE in $ENV_FILE."
  fi
  SOURCE_DIR=$(cd "$(dirname "$0")" && pwd -P)
  [ -f "$SOURCE_DIR/Dockerfile" ] && [ -f "$SOURCE_DIR/Cargo.lock" ] && [ -f "$SOURCE_DIR/.dockerignore" ] ||
    die "Run sh ./install.sh --build from a Platter checkout."
  PLATTER_IMAGE=$LOCAL_IMAGE
fi

# Restrict values written to .env to single literals. Paths also pass through
# docker --mount and SQLite URL parsing. Keep commas and separators out.
validate_path() {
  case "$1" in
    /*) ;;
    *) die "$2 must be an absolute path." ;;
  esac
  case "$1/" in
    /|//|*//*|*/../*|*/./*|*[!a-zA-Z0-9_./+\ -]*|*" /") die "Unsafe or non-canonical path for $2: $1" ;;
  esac
}
[ -n "$PLATTER_DATA_DIR" ] || PLATTER_DATA_DIR="$DIR/data"
validate_path "$PLATTER_DATA_DIR" PLATTER_DATA_DIR
case "$DB_URL" in
  '') DB_URL="file:$PLATTER_DATA_DIR/platter.db" ;;
  'file:${PLATTER_DATA_DIR}/'*) DB_URL="file:$PLATTER_DATA_DIR/${DB_URL#*/}" ;;
esac
case "$DB_URL" in
  *[?#%]*) die "Use a plain SQLite file path for DATABASE_URL." ;;
  "file:$PLATTER_DATA_DIR/"*) ;;
  *) die "Use an absolute SQLite file inside PLATTER_DATA_DIR for a managed installation." ;;
esac
case "$DIR/" in
  "$PLATTER_DATA_DIR/"*) die "Keep the install settings outside the game data directory." ;;
esac
case "$PLATTER_DATA_DIR" in
  /root|/root/*|/app|/app/*|/proc|/proc/*|/dev|/dev/*|/sys|/sys/*|/etc|/etc/*|/var/run|/var/run/*|/run/docker.sock)
    die "Choose a dedicated data directory accessible inside the container." "Example: --data-dir /srv/platter/data" ;;
esac
# A final-component check misses links higher up the bind source. Walk
# upwards without needing permission to enter a UID 1001-owned directory.
_component=$PLATTER_DATA_DIR
while [ -n "$_component" ]; do
  if [ -L "$_component" ]; then
    case "$(uname -s):$_component:$(readlink "$_component")" in
      Darwin:/tmp:private/tmp|Darwin:/tmp:/private/tmp|Darwin:/var:private/var|Darwin:/var:/private/var) ;;
      *) die "Use the actual data directory instead of a symlink at $_component." ;;
    esac
  fi
  _component=${_component%/*}
done
case "$PLATTER_PUBLIC_HOST" in
  *[!a-zA-Z0-9._:-]*) die "Use a hostname or IP address for --public-host." ;;
esac
case "$PLATTER_IMAGE" in
  ''|-*|*[!a-zA-Z0-9_.:@/-]*) die "Invalid Platter image reference." ;;
esac
case "$PLATTER_PORT" in
  ''|0*|*[!0-9]*|??????*) die "Port must be a number from 1 to 65535." ;;
esac
[ "$PLATTER_PORT" -le 65535 ] || die "Port must be between 1 and 65535."
case "$PLATTER_BIND" in
  ''|*[!0-9.]*) die "Use a local IPv4 address for --bind." ;;
esac
printf '%s\n' "$PLATTER_BIND" | awk -F. '
  NF != 4 { exit 1 }
  { for(i=1;i<=4;i++) if ($i=="" || $i>255 || $i~/^0[0-9]/) exit 1 }
' || die "Use a local IPv4 address for --bind."

# A remote daemon would interpret host directory paths on another machine.
_endpoint=${DOCKER_HOST:-}
if [ -n "${DOCKER_CONTEXT:-}" ] || [ -z "$_endpoint" ]; then
  _endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}') ||
    die "Could not determine the active Docker endpoint."
fi
case "$_endpoint" in
  unix:///*) PLATTER_DOCKER_SOCKET=${PLATTER_DOCKER_SOCKET:-${_endpoint#unix://}} ;;
  *) die "Use a local Docker daemon with a Unix socket. Remote bind paths are unsafe." ;;
esac
validate_path "$PLATTER_DOCKER_SOCKET" PLATTER_DOCKER_SOCKET
[ -S "$PLATTER_DOCKER_SOCKET" ] && [ -w "$PLATTER_DOCKER_SOCKET" ] ||
  die "Cannot access Docker socket $PLATTER_DOCKER_SOCKET." "Check PLATTER_DOCKER_SOCKET and group membership."
# A socket alias is fine, but building on one daemon and handing the panel
# another daemon would invalidate the installer's ownership and mount checks.
[ "$PLATTER_DOCKER_SOCKET" -ef "${_endpoint#unix://}" ] ||
  die "The configured Docker socket differs from the active Docker endpoint." \
    "Select the matching Docker context or correct PLATTER_DOCKER_SOCKET."
# A fixed container name and identical Compose project names must never
# allow a second install directory to replace the first one on the same daemon.
if _active=$(docker container inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$CONTAINER_NAME" 2>/dev/null); then
  [ "$UPGRADE" = yes ] && [ "$_active" = "$DIR" ] ||
    die "A Platter container already exists outside this install." "Check its working directory and run the installer there."
fi
check_port
_probe=$PLATTER_DATA_DIR
while [ ! -d "$_probe" ]; do _probe=$(dirname "$_probe"); done
check_disk "$_probe"

if [ "$UPGRADE" = yes ]; then
  step "Upgrading the install in $DIR and keeping existing .env values"
else
  step "Installing into $DIR"
fi
info "image             $PLATTER_IMAGE"
info "data directory    $PLATTER_DATA_DIR"
info "Docker socket     $PLATTER_DOCKER_SOCKET"
info "web interface     $PLATTER_BIND:$PLATTER_PORT"
note "Access to Docker gives Platter control of the daemon and its containers."
case "$PLATTER_BIND" in
  127.*) ;;
  *) warn "The first visitor to a fresh install becomes owner. Restrict access until setup is complete." ;;
esac
if ! confirm "Continue?"; then
  say 'Nothing was written.'
  exit 0
fi

# Resolve interactive settings before creating any new storage identity.
if [ "$UPGRADE" = no ]; then
  SECRET=$(generate_secret) || die "Install openssl to generate a signing secret."
  [ "${#SECRET}" -ge 32 ] || die "Could not generate a secure signing secret."
  PUBLIC_HOST=${PLATTER_PUBLIC_HOST:-}
  if [ -z "$PUBLIC_HOST" ]; then
    PUBLIC_HOST=$(ask "  Address players will use to reach your game servers" "$(detect_lan_ip || echo 127.0.0.1)")
  fi
  case "$PUBLIC_HOST" in
    ''|*[!a-zA-Z0-9._:-]*) die "Use a hostname or IP address for --public-host." ;;
  esac
fi

if [ "$BUILD" = yes ]; then
  step "Building $PLATTER_IMAGE from $SOURCE_DIR"
  DOCKER_BUILDKIT=1 docker build --tag "$PLATTER_IMAGE" "$SOURCE_DIR" ||
    die "Local build failed. Check Docker BuildKit and the build log."
elif [ "$PLATTER_IMAGE" = "$LOCAL_IMAGE" ]; then
  docker image inspect "$PLATTER_IMAGE" >/dev/null 2>&1 ||
    die "Local image missing. Run sh ./install.sh --build from the checkout."
elif ! docker pull "$PLATTER_IMAGE"; then
  docker image inspect "$PLATTER_IMAGE" >/dev/null 2>&1 ||
    die "Could not pull $PLATTER_IMAGE and no local copy exists." \
      "From a Platter checkout, run sh ./install.sh --build to build from source."
  warn "Using the local copy of $PLATTER_IMAGE."
fi

DOCKER_GID=$(env_get DOCKER_GID || detect_docker_gid) ||
  die "Could not determine the Docker socket group inside $PLATTER_IMAGE."
case "$DOCKER_GID" in
  ''|*[!0-9]*) die "Invalid Docker socket group. Check DOCKER_GID." ;;
esac
info "socket group      $DOCKER_GID"

# Use the daemon's UID map, including rootless Docker. A private random marker
# ties the one-time ownership change to the directory just created by mkdir.
# Storage helpers have no socket access. Never chown an existing directory.
umask 077
mkdir -p "$DIR" || die "Cannot create $DIR."
data_probe() {
  _target=$1
  shift
  docker run --rm --pull never --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --entrypoint /bin/sh \
    --mount "type=bind,source=$PLATTER_DATA_DIR,target=$_target" "$@"
}
if [ ! -d "$PLATTER_DATA_DIR" ]; then
  mkdir -p "$(dirname "$PLATTER_DATA_DIR")" && mkdir "$PLATTER_DATA_DIR" ||
    die "Cannot create $PLATTER_DATA_DIR." "Choose a writable --data-dir."
  _marker=$(mktemp "$PLATTER_DATA_DIR/.platter-new.XXXXXXXX")
  # The creator may be a non-root host user and the directory is mode 700.
  data_probe /data --user 0:0 --cap-add CHOWN --cap-add DAC_OVERRIDE "$PLATTER_IMAGE" -ec '
    test -f "/data/$1"
    rm "/data/$1"
    chown 1001:1001 /data
  ' sh "${_marker##*/}" || die "Could not prepare new data directory $PLATTER_DATA_DIR." \
    "Give container UID 1001 access to the new directory and retry."
fi
# Check the actual container path too. Even a writable directory can be
# inaccessible below one of the image's private parent directories.
_probe_script=$(cat <<'PROBE'
  cd "$1"
  for dir in . servers backups; do
    [ ! -L "$dir" ] || exit 1
    [ ! -e "$dir" ] || { test -d "$dir" && test -r "$dir" && test -w "$dir" && test -x "$dir"; } || exit 1
  done
  # Run the actual binaries. File modes alone cannot catch missing runtime
  # libraries, incompatible architectures or a broken worker protocol.
  probe=$(mktemp -d .platter-write.XXXXXXXX)
  trap 'rmdir "$probe"' EXIT
  storage=$(printf '{"op":"usage","root":"%s/%s"}\n' "$1" "$probe" | /app/target/release/platter-storage)
  packs=$(printf '%s\n' '{"op":"search","response":{"hits":[],"total_hits":0,"offset":0,"limit":1}}' | /app/target/release/platter-modpacks)
  report=$(printf '%s\n' '{"game":"minecraft-java","lines":["java.lang.OutOfMemoryError: Java heap space"]}' | /app/target/release/platter-diagnostics)
  # Exercise address validation with networking disabled. No packet is sent.
  status=$(printf '%s\n' '{"host":"127.0.0.1","port":25565,"session":0,"full":false,"timeoutMs":1000,"denyLoopback":true}' | /app/target/release/platter-query)
  node -e '
    const status = JSON.parse(process.argv[3]), report = JSON.parse(process.argv[4])
    const storage = JSON.parse(process.argv[1]), packs = JSON.parse(process.argv[2])
    if (!storage.ok || storage.data.bytes !== 0 || storage.data.entries !== 0 ||
        !report.ok || report.data.findings.length !== 1 || report.data.findings[0].code !== "jvm_out_of_memory" ||
        !status.ok || status.data.kind !== "unavailable" || status.data.reason !== "unreachable" ||
        !packs.ok || !Array.isArray(packs.data.hits) || packs.data.hits.length !== 0) {
      console.error("Unexpected response from a Platter native worker.")
      process.exit(1)
    }
  ' "$storage" "$packs" "$status" "$report"
  rmdir "$probe"
  trap - EXIT
  # Refuse an older entrypoint before it can run migrations instead of the probe.
  grep -q -- --prepare-storage /usr/local/bin/entrypoint.sh || {
    echo "This image cannot verify managed storage. Build or select a current Platter image." >&2
    exit 1
  }
  DATA_DIR=$1 PLATTER_STORAGE_ID=$2 DATABASE_URL=$4 sh /usr/local/bin/entrypoint.sh --prepare-storage "$3"
PROBE
)
STORAGE_ID=$(data_probe "$PLATTER_DATA_DIR" --user 1001:1001 --group-add "$DOCKER_GID" "$PLATTER_IMAGE" \
  -ec "$_probe_script" sh "$PLATTER_DATA_DIR" "$STORAGE_ID" "$STORAGE_MODE" "$DB_URL") ||
  die "Container UID 1001 could not verify storage and native workers." \
  "Check the existing mount at $PLATTER_DATA_DIR and use a current image with the storage, modpack and query workers." \
  "Grant container UID 1001 read/write access to this path, including any SQLite database, servers and backups." \
  "For rootless Docker, use its mapped UID. Existing data ownership was left untouched."

valid_storage_id "$STORAGE_ID" || die "Unable to verify storage identity."
step "Configuration"

if [ "$UPGRADE" = no ]; then
  _tmp=$(mktemp "$DIR/.platter-env.XXXXXXXX")
  cat >"$_tmp" <<EOF
# Platter configuration. Run docker compose up -d after editing this file.
# Keep this signing secret private. Changing it signs everyone out.
JWT_SECRET=$SECRET
PLATTER_IMAGE=$PLATTER_IMAGE

# This host directory holds SQLite, servers and backups.
PLATTER_DATA_DIR=$PLATTER_DATA_DIR
PLATTER_STORAGE_ID=$STORAGE_ID
PLATTER_DOCKER_SOCKET=$PLATTER_DOCKER_SOCKET
DOCKER_GID=$DOCKER_GID

# Keep initial setup local until you have claimed the administrator account.
PLATTER_BIND=$PLATTER_BIND
PLATTER_PORT=$PLATTER_PORT
PUBLIC_HOST=$PUBLIC_HOST
PORT_RANGE_START=25000
PORT_RANGE_END=25999
REGISTRATION_ENABLED=false
LOG_LEVEL=info
EOF
  ln "$_tmp" "$ENV_FILE" || die "Could not safely create $ENV_FILE."
  unlink "$_tmp"
  info "wrote $ENV_FILE (mode 600)"
else
  env_append PLATTER_IMAGE "$PLATTER_IMAGE"
  env_append PLATTER_PORT "$PLATTER_PORT"
  env_append PLATTER_BIND "$PLATTER_BIND"
  env_append PLATTER_DATA_DIR "$PLATTER_DATA_DIR"
  env_append PLATTER_STORAGE_ID "$STORAGE_ID"
  env_append PUBLIC_HOST "$(detect_lan_ip || echo 127.0.0.1)"
  env_append DOCKER_GID "$DOCKER_GID"
  if [ "$PLATTER_DOCKER_SOCKET" != /var/run/docker.sock ]; then
    env_append PLATTER_DOCKER_SOCKET "$PLATTER_DOCKER_SOCKET"
  fi
fi

# Static for standalone installs. Same service as the checkout, minus build.
_tmp=$(mktemp "$DIR/.platter-compose.XXXXXXXX")
cat >"$_tmp" <<'COMPOSE'
# Platter. Managed by install.sh — edit .env for configuration.
# Managed storage identity required before migrations, including on daemon restarts.
services:
  platter:
    image: ${PLATTER_IMAGE:-platter:local}
    container_name: platter
    restart: unless-stopped
    stop_grace_period: 25s
    # The first visitor can claim a new instance. Keep setup local by default.
    ports:
      - '${PLATTER_BIND:-127.0.0.1}:${PLATTER_PORT:-8080}:8080'
    environment:
      JWT_SECRET: ${JWT_SECRET:?set JWT_SECRET in .env}
      PUBLIC_HOST: ${PUBLIC_HOST:-127.0.0.1}
      PORT_RANGE_START: ${PORT_RANGE_START:-25000}
      PORT_RANGE_END: ${PORT_RANGE_END:-25999}
      REGISTRATION_ENABLED: ${REGISTRATION_ENABLED:-false}
      LOG_LEVEL: ${LOG_LEVEL:-info}
      DATA_DIR: ${PLATTER_DATA_DIR:?set an absolute writable PLATTER_DATA_DIR in .env}
      BACKUP_DIR: ${PLATTER_DATA_DIR}/backups
      PLATTER_STORAGE_ID: ${PLATTER_STORAGE_ID:?restore the original storage identity in .env}
      DATABASE_URL: ${DATABASE_URL:-file:${PLATTER_DATA_DIR}/platter.db}
      # The startup bind-mount probe needs the exact image present on this host.
      PLATTER_IMAGE: ${PLATTER_IMAGE:-platter:local}
      PLATTER_CS2_IMAGE_ID: ${PLATTER_CS2_IMAGE_ID:-}
    volumes:
      # Platter asks the Docker daemon to bind each game server's directory. Both
      # must see the same absolute path, and neither should create a missing mount.
      - type: bind
        source: ${PLATTER_DATA_DIR}
        target: ${PLATTER_DATA_DIR}
        bind:
          create_host_path: false
      # Anyone who can write to this socket controls the host Docker daemon.
      - type: bind
        source: ${PLATTER_DOCKER_SOCKET:-/var/run/docker.sock}
        target: /var/run/docker.sock
        bind:
          create_host_path: false
    group_add:
      - '${DOCKER_GID:?set the Docker socket group in .env}'
    security_opt:
      - no-new-privileges:true
    logging:
      driver: json-file
      options:
        max-size: '10m'
        max-file: '3'
COMPOSE
mv "$_tmp" "$COMPOSE_FILE"
info "wrote $COMPOSE_FILE"
cd "$DIR"

# Compose prefers exported variables to .env. A caller's shell must never
# silently change an upgrade's bind, data directory or signing secret.
compose() (
  unset JWT_SECRET PUBLIC_HOST PORT_RANGE_START PORT_RANGE_END REGISTRATION_ENABLED LOG_LEVEL DATABASE_URL
  unset PLATTER_CS2_IMAGE_ID PLATTER_STORAGE_ID PLATTER_PORT PLATTER_BIND PLATTER_IMAGE PLATTER_DATA_DIR PLATTER_DOCKER_SOCKET DOCKER_GID
  docker compose --env-file .env -f docker-compose.yml "$@"
)

step "Starting Platter"
compose config --quiet || die "Check the settings in $ENV_FILE."
compose up --pull never -d || die "docker compose up failed." "Check the logs in $DIR with docker compose logs."

# --- wait -------------------------------------------------------------------

say ''
step "Waiting for Platter to answer"

READY_HOST=$PLATTER_BIND
[ "$READY_HOST" != 0.0.0.0 ] || READY_HOST=127.0.0.1
READY_URL="http://$READY_HOST:$PLATTER_PORT$READY_PATH"
deadline=$(( $(date +%s) + READY_TIMEOUT ))
ready=no
while [ "$(date +%s)" -lt "$deadline" ]; do
  if http_ok "$READY_URL"; then
    ready=yes
    break
  fi
  # A container that has exited cannot answer.
  if [ "$(docker inspect -f '{{.State.Status}}' "$CONTAINER_NAME" 2>/dev/null || echo missing)" = exited ]; then
    say ''
    compose logs --tail 40 2>&1 | sed 's/^/    /' || true
    die "The Platter container started and then exited." \
      "The last of its log is above. Full output:" \
      "  cd $DIR && docker compose logs"
  fi
  sleep 2
  printf '.'
done
printf '\n'

if [ "$ready" != yes ]; then
  say ''
  compose logs --tail 40 2>&1 | sed 's/^/    /' || true
  die "Platter did not become ready within ${READY_TIMEOUT}s." \
    "The last of its log is above. It may just be slow on first boot — check with:" \
    "  cd $DIR && docker compose logs -f" \
    "  curl $READY_URL"
fi

# A green HTTP probe alone cannot prove the panel has permission to manage games.
compose exec -T platter sh -ec 'test -S /var/run/docker.sock && test -w /var/run/docker.sock' ||
  die "Platter cannot access the Docker socket." "Check PLATTER_DOCKER_SOCKET and DOCKER_GID in $ENV_FILE."

say ''
printf '%s  Platter is running.%s\n' "$GRN$B" "$R"
say "  ${B}http://$READY_HOST:$PLATTER_PORT${R}"
if [ "$UPGRADE" = no ]; then
  say "  Open that address to claim the first administrator account."
fi
note "Installed in $DIR"
note "  docker compose logs -f     follow the log"
note "  docker compose restart     restart"
note "  docker compose down        stop and keep game data"
note "Run the original installer command again to upgrade."
note "Edit PUBLIC_HOST in $ENV_FILE to change the address shown to players."
