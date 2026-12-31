#!/bin/sh
# Installs AlgoHole on this machine, or updates it after "git pull". Safe to run again: it keeps your .env and all data.
#   ./deploy.sh                          asks for anything it cannot find out
#   LAN_IP=192.168.1.10 ./deploy.sh      uses this address for a new installation
set -eu
cd "$(dirname "$0")"

say() { printf '%s\n' "$*"; }
stop() { printf '\n%s\n' "$*" >&2; exit 1; }
ask() { # ask "question" "default": prints the answer, or the default when nobody is there to answer
  answer=
  if [ -t 0 ]; then printf '%s [%s]: ' "$1" "$2" >&2; read -r answer || true; fi
  printf '%s' "${answer:-$2}"
}
get() { sed -n "s/^$1=//p" .env | tail -n 1; }
put() { # put NAME value: change the line in .env, or add it
  if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else printf '%s=%s\n' "$1" "$2" >> .env; fi
}

# ---- This machine ----
[ "$(uname -s)" = Linux ] || stop "AlgoHole needs Linux. On Docker Desktop all devices would look like one."
case "$(uname -m)" in x86_64 | aarch64 | arm64) ;; *) stop "AlgoHole needs a 64-bit x86 or ARM machine, this one is $(uname -m)." ;; esac
[ "$(getconf LONG_BIT)" = 64 ] || stop "This is a 32-bit system. Install the 64-bit version of it, such as 64-bit Raspberry Pi OS."
command -v ip > /dev/null && command -v ss > /dev/null || stop "The commands ip and ss are missing. Install the package iproute2."

# ---- Docker ----
if ! command -v docker > /dev/null; then
  [ "$(ask 'Docker is not installed. Install it now with the official script from get.docker.com? yes/no' no)" = yes ] ||
    stop "Install Docker first: https://docs.docker.com/engine/install/"
  command -v curl > /dev/null || stop "The command curl is missing. Install it first."
  script=$(mktemp)
  curl -fsSL https://get.docker.com -o "$script"
  sh "$script"
  rm -f "$script"
fi
docker=docker
if ! docker info > /dev/null 2>&1; then
  say "Docker needs administrator rights here, so you may be asked for your password."
  docker="sudo docker"
  $docker info > /dev/null || stop "Docker is not running. Try: sudo systemctl start docker"
fi
$docker compose version > /dev/null 2>&1 || stop "Docker is too old or lacks Compose: https://docs.docker.com/compose/install/"

# ---- Settings ----
new=no
if [ ! -f .env ]; then
  new=yes
  found=$(ip -4 route get 1.1.1.1 2> /dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p')
  address=${LAN_IP:-$(ask "This machine's address on your network" "$found")}
  case "$address" in "" | *[!0-9.]*) stop "Give this machine's address, for example: LAN_IP=192.168.1.10 ./deploy.sh" ;; esac
  zone=$(timedatectl show -p Timezone --value 2> /dev/null || cat /etc/timezone 2> /dev/null || true)
  (umask 077 && cp .env.example .env)
  put LAN_IP "$address"
  put TZ "$zone"
fi
unset LAN_IP     # from here on, .env decides
ip=$(get LAN_IP)
if ! ip -4 -o addr show | grep -qF " $ip/"; then
  [ $new = no ] || rm .env
  stop "This machine does not have the address $ip. It has: $(ip -4 -o addr show scope global | sed 's/.* inet \([0-9.]*\).*/\1/' | tr '\n' ' ')
Correct LAN_IP in .env, or for a new installation run this again."
fi

# ---- Ports ----
running() { [ -n "$($docker compose ps -q --status running "$1" 2> /dev/null)" ]; }
taken() { # taken PORT: does something listen on it, at our address or at every address?
  ss -Hltnu "sport = :$1" | awk '{print $5}' | grep -qE "^($(printf %s "$ip" | sed 's/\./\\./g')|0\.0\.0\.0|\*|\[::\])(%[^:]*)?:$1\$"
}
port=$(get DNS_HOST_PORT)
port=${port:-53}
if ! running dns && taken "$port"; then
  stop "Port $port is already in use on $ip, so another DNS server is running here. To see which: sudo ss -lpnu 'sport = :$port'
Stop it and run this again. To try AlgoHole next to it first, add the line DNS_HOST_PORT=5300 to .env."
fi

# Without the collector blocking is just as good, but only lookups are recorded.
services="dns pay admin"
if [ "$(get BLOCK_MODE)" = null ]; then
  say "Without the collector, because .env says BLOCK_MODE=null."
elif [ -n "$(get COMPOSE_FILE)" ] || [ -n "$(get SINK_IP)" ] || running collector || { ! taken 80 && ! taken 443; }; then
  services="$services collector"
else
  put BLOCK_MODE null
  say "Port 80 or 443 is used by another program, so the collector stays off (BLOCK_MODE=null in .env)."
  say "Blocking works the same, but only lookups are recorded. See \"Ports already in use\" in the README."
fi

# ---- Start ----
say "Building and starting: $services"
# shellcheck disable=SC2086  # one word per service
$docker compose up -d --build --wait --wait-timeout 180 $services || {
  $docker compose logs --tail 20 $services
  stop "AlgoHole did not start. The lines above should say why."
}

say ""
say "AlgoHole is running: http://$ip:8403"
[ "$port" = 53 ] || say "It answers DNS on port $port only, for trying it out. Devices need port 53: remove DNS_HOST_PORT from .env and run this again."
# Still the default password? Then this is a first installation, or one that was never finished.
if $docker compose exec -T admin node -e '
  fetch("http://127.0.0.1:8403/api/status", { headers: { authorization: "Bearer AlgoHole" } }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1));
' > /dev/null 2>&1; then
  say ""
  say "  1. Sign in with the password AlgoHole and change it under Settings."
  say "  2. Selling the recorded lookups is on, and sales go to SlewCity until you enter your own payment"
  say "     addresses under Settings. You can switch selling off there too."
  say "  3. Wait a few minutes for the blocklists, then set $ip as the DNS server in your router."
  say "     Give this machine a fixed address there as well."
fi
