#!/bin/bash
# Submit intent tx hash to solver
# Usage: solver <tx_hash>

if [ -z "$1" ]; then
  echo "Usage: solver <tx_hash>"
  exit 1
fi

curl -s -X POST "https://api.sodax.com/v1/intent/execute" \
  -H "Content-Type: application/json" \
  -d "{\"intent_tx_hash\": \"$1\"}"
echo
