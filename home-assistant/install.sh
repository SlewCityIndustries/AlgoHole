#!/bin/sh
# Adds AlgoHole to a Home Assistant that runs in Docker on this machine. Safe to run again: it replaces its own lines.
# Run it again after changing the AlgoHole password. It does not restart Home Assistant.   Usage: sh home-assistant/install.sh NAME_OF_THE_HOME_ASSISTANT_CONTAINER
set -eu
container=${1:?Usage: sh home-assistant/install.sh NAME_OF_THE_HOME_ASSISTANT_CONTAINER}
cd "$(dirname "$0")/.."

ip=$(sed -n 's/^LAN_IP=//p' .env)
[ -n "$ip" ] || { echo "Could not find LAN_IP in .env" >&2; exit 1; }
printf 'AlgoHole admin password (not shown): '
[ ! -t 0 ] || { trap 'stty echo' EXIT; stty -echo; }
IFS= read -r password
[ ! -t 0 ] || { stty echo; trap - EXIT; }
echo
printf %s "$password" | docker compose exec -T admin node -e '
  const password = require("node:fs").readFileSync(0, "utf8");
  fetch("http://127.0.0.1:8403/api/status", { headers: { authorization: "Bearer " + password } }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1));
' || { echo "AlgoHole did not accept that password. Nothing was changed." >&2; exit 1; }
docker exec "$container" test -f /config/configuration.yaml || { echo "No /config/configuration.yaml in $container" >&2; exit 1; }

# Home Assistant ignores all but one of two equal keys, so stop rather than break something that works.
if docker exec "$container" sed '/^# AlgoHole begin/,/^# AlgoHole end/d' /config/configuration.yaml | grep -E '^(rest|rest_command):'; then
  echo "configuration.yaml already has the key above. Add the lines from home-assistant/algohole.yaml by hand." >&2; exit 1
fi

# Only the first time, so the backup stays the version without AlgoHole.
docker exec "$container" sh -c '[ -e /config/configuration.yaml.before-algohole ] || cp -p /config/configuration.yaml /config/configuration.yaml.before-algohole'
docker exec "$container" sh -c 'touch /config/secrets.yaml
  sed -i "/^# AlgoHole begin/,/^# AlgoHole end/d" /config/configuration.yaml
  sed -i "/^algohole_authorization:/d" /config/secrets.yaml
  for f in configuration secrets; do [ -z "$(tail -c1 /config/$f.yaml)" ] || echo >> /config/$f.yaml; done'
sed "s/ALGOHOLE_IP/$ip/" home-assistant/algohole.yaml | docker exec -i "$container" sh -c 'cat >> /config/configuration.yaml'
quoted=$(printf %s "$password" | sed "s/'/''/g")   # how YAML writes a quote inside quotes
printf "algohole_authorization: 'Bearer %s'\n" "$quoted" | docker exec -i "$container" sh -c 'cat >> /config/secrets.yaml'
echo "Done. Now check the configuration in Home Assistant and restart it."
echo "Previous version: /config/configuration.yaml.before-algohole"
