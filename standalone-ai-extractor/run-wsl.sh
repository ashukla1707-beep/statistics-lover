#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [[ ! -d .venv ]]; then
  echo "Environment missing. Run ./setup-wsl.sh first."
  exit 1
fi
source .venv/bin/activate
streamlit run app.py --server.address 127.0.0.1 --server.port 8501
