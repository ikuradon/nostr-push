#!/bin/sh
# How the image starts. As `node` it only starts the program. A host that mounts volumes for root alone
# starts it as root (START_AS in the Dockerfile): then the volume is given to `node` first, and the
# rights go before the program begins.
set -eu
if [ "$(id -u)" != 0 ]; then
  exec node dist/main.js "$@"
fi
# Not what DB_PATH says: a slip there would give away more than the volume.
chown -Rh node:node /data
exec setpriv --reuid=node --regid=node --init-groups --no-new-privs node dist/main.js "$@"
