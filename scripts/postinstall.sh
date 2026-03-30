#!/bin/sh
# Patch Telegraf's redactToken to handle Bun's readonly Error.message
FILE="node_modules/telegraf/lib/core/network/client.js"
if [ -f "$FILE" ]; then
  sed -i.bak 's/    error\.message = error\.message\.replace/    try { error.message = error.message.replace/' "$FILE"
  sed -i.bak '/try { error\.message = error\.message\.replace/s/$/; } catch {}/' "$FILE"
  rm -f "${FILE}.bak"
fi
