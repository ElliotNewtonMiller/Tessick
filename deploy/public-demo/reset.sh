#!/bin/sh
# Starts the public demo over: the latest published image, an empty database and no evidence.
# Tessick loads the Report Demo project and makes the shared demo account at startup.
# Run nightly by tessick-demo-reset.timer, or by hand: sudo /opt/tessick-demo/reset.sh
set -eu
cd /opt/tessick-demo
docker compose pull --quiet
docker compose down --volumes
docker compose up --detach --wait
docker image prune --force > /dev/null
