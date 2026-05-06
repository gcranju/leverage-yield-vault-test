#!/bin/bash
# Submit a spoke-chain tx hash to the Sodax cross-chain relay.
#
# Usage:
#   relay.sh <tx_hash> <chain_id> [env]
#
#   env (optional): "test" or "prod" (default: prod)
#
# The relay watches the spoke chain for the tx, decodes the cross-chain message,
# and replays it on the hub chain via the user's hub wallet.

set -e

if [ -z "$1" ] || [ -z "$2" ]; then
  echo "Usage: $0 <tx_hash> <chain_id> [test|prod]"
  exit 1
fi

TX_HASH="$1"
CHAIN_ID="$2"
ENVIRONMENT="${3:-prod}"

if [ "$ENVIRONMENT" = "test" ]; then
  URL="https://53naa6u2qd.execute-api.us-east-1.amazonaws.com/prod"
else
  URL="https://n7gem91bcb.execute-api.us-east-1.amazonaws.com/prod"
fi

echo "TX_HASH: $TX_HASH"
echo "CHAIN_ID: $CHAIN_ID"
echo "URL: $URL"

JSON=$(cat <<EOF
{
  "action": "submit",
  "params": {
    "chain_id": "$CHAIN_ID",
    "tx_hash": "$TX_HASH"
  }
}
EOF
)

RESPONSE=$(curl -s -w "\n%{http_code}" -X POST "$URL" \
  -H "Content-Type: application/json" \
  -d "$JSON")

BODY=$(echo "$RESPONSE" | sed '$d')
STATUS=$(echo "$RESPONSE" | tail -n1)

if [ "$STATUS" -ge 200 ] && [ "$STATUS" -lt 300 ]; then
  echo "Response: $BODY"
else
  echo "Error: HTTP $STATUS"
  echo "Response: $BODY"
  exit 1
fi
