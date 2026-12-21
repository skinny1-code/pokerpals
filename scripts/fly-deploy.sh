#!/bin/bash
# Run this from your local machine (not the cloud editor).
# It decrypts .env, sets Fly secrets, and deploys the WS game server.
#
# Usage:
#   ENV_PASSPHRASE="<your-passphrase-from-password-manager>" bash scripts/fly-deploy.sh
#
# First-time only: installs flyctl and creates the Fly app.
# Subsequent deploys: just runs `fly deploy`.

set -euo pipefail
cd "$(dirname "$0")/.."

# ── 1. flyctl ────────────────────────────────────────────────────────────────
if ! command -v fly &>/dev/null; then
  echo "Installing flyctl..."
  curl -fsSL https://fly.io/install.sh | sh
  export PATH="$HOME/.fly/bin:$PATH"
fi

# ── 2. Auth ──────────────────────────────────────────────────────────────────
if ! fly auth whoami &>/dev/null 2>&1; then
  echo "Not logged in — opening browser..."
  fly auth login
fi

# ── 3. Decrypt .env if needed ────────────────────────────────────────────────
if [ ! -f .env ] && [ -f .env.enc ]; then
  if [ -z "${ENV_PASSPHRASE:-}" ]; then
    echo "❌ ENV_PASSPHRASE is not set — copy it from your password manager"
    exit 1
  fi
  openssl enc -d -aes-256-cbc -pbkdf2 -pass env:ENV_PASSPHRASE -in .env.enc -out .env
  echo "✅ .env decrypted"
fi

[ -f .env ] || { echo "❌ .env not found — decrypt .env.enc first"; exit 1; }

# Source .env (strip comments and blank lines)
set -a
# shellcheck disable=SC1090
source <(grep -E '^[A-Z_]+=.+' .env | grep -v '^#')
set +a

# ── 4. Create app (first time only) ──────────────────────────────────────────
if ! fly status --app pokerpals-server &>/dev/null 2>&1; then
  echo "Creating Fly app pokerpals-server..."
  fly launch --no-deploy --name pokerpals-server --region iad --yes
fi

# ── 5. Chain selection ───────────────────────────────────────────────────────
# One value decides the RPC, the manifest and whether testnet bypasses may exist.
CHAIN_ID="${CHAIN_ID:-${NEXT_PUBLIC_CHAIN_ID:-}}"
[ -n "$CHAIN_ID" ] || { echo "❌ CHAIN_ID / NEXT_PUBLIC_CHAIN_ID not set in .env (4663 = Robinhood mainnet, 421614 = Arbitrum Sepolia)"; exit 1; }
case "$CHAIN_ID" in
  4663)   MANIFEST=robinhood;        RPC="${RPC_URL:-${ROBINHOOD_RPC:-https://rpc.mainnet.chain.robinhood.com}}"; MAINNET=1 ;;
  46630)  MANIFEST=robinhoodTestnet; RPC="${RPC_URL:-${ROBINHOOD_TESTNET_RPC:-https://rpc.testnet.chain.robinhood.com}}"; MAINNET=0 ;;
  421614) MANIFEST=arbitrumSepolia;  RPC="${RPC_URL:-${ARB_SEPOLIA_RPC:-https://sepolia-rollup.arbitrum.io/rpc}}"; MAINNET=0 ;;
  42161)  MANIFEST=arbitrum;         RPC="${RPC_URL:-${ARB_RPC:-https://arb1.arbitrum.io/rpc}}"; MAINNET=1 ;;
  *) echo "❌ Unknown CHAIN_ID $CHAIN_ID"; exit 1 ;;
esac
# The server reads contract addresses from the committed manifest for this chain
# (it wins over secrets, which rot across redeploys). It must exist and be committed.
[ -f "deployments/${MANIFEST}.json" ] || { echo "❌ deployments/${MANIFEST}.json missing — run the deploy for chain $CHAIN_ID and commit the manifest"; exit 1; }
git ls-files --error-unmatch "deployments/${MANIFEST}.json" >/dev/null 2>&1 || { echo "❌ deployments/${MANIFEST}.json is not committed — fly deploy ships the git tree"; exit 1; }

# Testnet bypasses: never on a real-money chain. The server also refuses to boot
# with them set on mainnet, but fail here first, before a machine is replaced.
if [ "$MAINNET" = "1" ]; then
  SKIP_CHAIN=false; SKIP_HUMAN=false
  for f in TESTNET_SKIP_CHAIN_VERIFY TESTNET_SKIP_HUMAN_CHECK ENABLE_WS_BOTS; do
    if [ "${!f:-}" = "true" ]; then echo "❌ $f=true in .env but CHAIN_ID $CHAIN_ID is a real-money chain. Unset it."; exit 1; fi
  done
else
  SKIP_CHAIN="${TESTNET_SKIP_CHAIN_VERIFY:-true}"; SKIP_HUMAN="${TESTNET_SKIP_HUMAN_CHECK:-true}"
fi
echo "Chain $CHAIN_ID → manifest deployments/${MANIFEST}.json, RPC ${RPC%%\?*}"

# ── 6. Set secrets ───────────────────────────────────────────────────────────
echo "Setting Fly secrets..."
fly secrets set \
  OPERATOR_PRIVATE_KEY="${OPERATOR_PRIVATE_KEY}" \
  ANTIBOT_ORACLE_KEY="${ANTIBOT_ORACLE_KEY:-}" \
  CHAIN_ID="${CHAIN_ID}" \
  RPC_URL="${RPC}" \
  FRONTEND_ORIGIN="${FRONTEND_ORIGIN:-}" \
  SPONSOR_CASHOUT="${SPONSOR_CASHOUT:-true}" \
  TESTNET_SKIP_CHAIN_VERIFY="${SKIP_CHAIN}" \
  TESTNET_SKIP_HUMAN_CHECK="${SKIP_HUMAN}" \
  --app pokerpals-server
# Stale per-contract address secrets from earlier generations would only produce
# "differs from manifest" warnings; clear them so the manifest is the one source.
fly secrets unset ARB_SEPOLIA_RPC NEXT_PUBLIC_CHIPS_TOKEN NEXT_PUBLIC_ESCROW NEXT_PUBLIC_STAKING \
  NEXT_PUBLIC_REFERRAL NEXT_PUBLIC_TOURNAMENT NEXT_PUBLIC_TABLE_REGISTRY OPS_WALLET_KEY \
  --app pokerpals-server 2>/dev/null || true

# ── 7. Deploy ─────────────────────────────────────────────────────────────────
echo "Deploying..."
fly deploy --app pokerpals-server

echo ""
echo "✅ Deploy complete!"
echo "   WS URL: wss://pokerpals-server.fly.dev"
echo ""
echo "Next: set in Vercel environment variables:"
echo "   NEXT_PUBLIC_WS_URL=wss://pokerpals-server.fly.dev"
