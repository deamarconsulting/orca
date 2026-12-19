#!/usr/bin/env bash
# Installs a locally built Linux package as the `orca-serve` user service and can switch back.
#
#   install-linux-serve.sh [--build] [--package DIR] [--name NAME] [--dry-run]
#   install-linux-serve.sh --to NAME        # point the service at an installed version (rollback)
#
# Steps: verify the package, copy it to ~/.local/opt/orca/NAME, back up the unit, repoint its
# ExecStart, restart, check the web page answers 200; on failure restore the previous unit.
# Never deletes an installed version, so a rollback is only a different path in the unit.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
package="$root/dist/linux-unpacked"
install_root="${ORCA_INSTALL_ROOT:-$HOME/.local/opt/orca}"
service="${ORCA_SERVICE:-orca-serve}"
unit="$HOME/.config/systemd/user/$service.service"
dropin_dir="$unit.d"
webhook_env="$HOME/.config/orca/context-work-webhook.env"
name=""
to=""
build=0
dry=0

usage() { sed -n '2,9p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
log() { printf '[install] %s\n' "$*"; }
die() { printf '[install] ERROR: %s\n' "$*" >&2; exit 1; }
run() { if [ "$dry" = 1 ]; then log "dry-run: $*"; else "$@"; fi; }

while [ $# -gt 0 ]; do
  case "$1" in
    --build) build=1 ;;
    --package) package="${2:?--package needs a directory}"; shift ;;
    --name) name="${2:?--name needs a value}"; shift ;;
    --to) to="${2:?--to needs an installed version name}"; shift ;;
    --dry-run) dry=1 ;;
    -h | --help) usage; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
  shift
done

[ -f "$unit" ] || die "unit not found: $unit"
exec_line="$(grep -m1 '^ExecStart=' "$unit")" || die "no ExecStart in $unit"
current="$(printf '%s' "$exec_line" | grep -oE '%h/\.local/opt/orca/[^/ ]+/orca-ide' | head -n1)" \
  || die "ExecStart does not run %h/.local/opt/orca/<version>/orca-ide"
bind="$(printf '%s' "$exec_line" | sed -n 's/.*--bind \([^ ]*\).*/\1/p')"
port="$(printf '%s' "$exec_line" | sed -n 's/.*--port \([^ ]*\).*/\1/p')"
[ -n "$bind" ] && [ -n "$port" ] || die "ExecStart has no --bind/--port to check"

repoint() { # $1 = version folder name
  local target="%h/.local/opt/orca/$1/orca-ide"
  [ -x "${target/\%h/$HOME}" ] || die "not installed: ${target/\%h/$HOME}"
  local tmp="$unit.new"
  # The pattern is fixed text, so a unit with one match is the only shape accepted.
  [ "$(grep -c "$current" "$unit")" = 1 ] || die "expected exactly one $current in $unit"
  sed "s#$current#$target#" "$unit" > "$tmp"
  mv "$tmp" "$unit"
  current="$target"
}

healthy() {
  local i code
  for i in $(seq 1 30); do
    code="$(curl -s -o /dev/null --max-time 3 -w '%{http_code}' "http://$bind:$port/" || true)"
    [ "$code" = 200 ] && return 0
    sleep 1
  done
  return 1
}

restart() {
  systemctl --user daemon-reload
  systemctl --user restart "$service"
}

if [ -n "$to" ]; then
  log "switching $service to $to (was $current)"
  if [ "$dry" = 1 ]; then log "dry-run: would repoint, restart and check http://$bind:$port/"; exit 0; fi
  cp -p "$unit" "$unit.bak-$(date +%Y%m%d-%H%M%S)"
  repoint "$to"
  restart
  healthy || die "$service did not answer 200 on http://$bind:$port/ after switching to $to"
  log "ok: $service runs $to"
  exit 0
fi

if [ "$build" = 1 ]; then
  log "building (node, cargo and Docker must be available)"
  export PATH="$HOME/.cargo/bin:${ORCA_NODE_BIN:-/mnt/datos/node24/bin}:${ORCA_NPM_BIN:-/mnt/datos/npm-global/bin}:$PATH"
  run pnpm --dir "$root" run build:desktop:assets
  run pnpm --dir "$root" exec electron-builder --config config/electron-builder.config.cjs --linux dir --x64
fi

if [ "$dry" = 0 ]; then
  [ -x "$package/orca-ide" ] || die "missing $package/orca-ide (run with --build, or pass --package)"
  [ -x "$package/AppRun" ] || die "missing $package/AppRun"
  [ -f "$package/resources/app.asar" ] || die "missing $package/resources/app.asar"
fi

version="$(sed -n 's/.*"version": "\([^"]*\)".*/\1/p' "$root/package.json" | head -n1)"
if [ -z "$name" ]; then
  rev="$(git -C "$root" rev-parse --short HEAD)"
  dirty=""
  [ -z "$(git -C "$root" status --porcelain)" ] || dirty="-dirty"
  name="$version-$rev$dirty"
fi
target_dir="$install_root/$name"
[ ! -e "$target_dir" ] || die "$target_dir already exists; choose another --name (installed versions are never overwritten)"

log "package:  $package"
log "install:  $target_dir"
log "service:  $service ($bind:$port), now on $current"
if [ "$dry" = 1 ]; then
  log "dry-run: would copy, back up the unit, repoint, restart and check http://$bind:$port/"
  exit 0
fi

mkdir -p "$install_root"
cp -a "$package" "$target_dir.partial"
mv "$target_dir.partial" "$target_dir"

# Optional webhook settings live outside git: create the env file by hand (chmod 600).
mkdir -p "$dropin_dir"
printf '[Service]\nEnvironmentFile=-%s\n' "${webhook_env/#$HOME/%h}" > "$dropin_dir/context-work-webhook.conf"
[ -f "$webhook_env" ] || log "no $webhook_env: webhook off (set CONTEXT_WORK_WEBHOOK_URL and CONTEXT_WORK_WEBHOOK_SECRET there to turn it on)"

previous="${current#%h/.local/opt/orca/}"
previous="${previous%/orca-ide}"
cp -p "$unit" "$unit.bak-$(date +%Y%m%d-%H%M%S)"
repoint "$name"
restart
if healthy; then
  log "ok: $service runs $name; to go back: $0 --to $previous"
else
  log "$service did not answer 200 on http://$bind:$port/; restoring $previous"
  repoint "$previous"
  restart
  healthy || die "rollback to $previous also failed; check journalctl --user -u $service"
  die "install of $name failed and $previous was restored"
fi
