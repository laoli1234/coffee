#!/usr/bin/env bash
set -e

DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"

PM=""
if command -v apt-get >/dev/null 2>&1; then PM="apt"; fi
if command -v yum >/dev/null 2>&1; then PM="yum"; fi
if command -v dnf >/dev/null 2>&1; then PM="dnf"; fi

if [[ "$PM" == "apt" ]]; then
  sudo apt-get update
  sudo apt-get install -y python3 python3-venv python3-pip
elif [[ "$PM" == "yum" ]]; then
  sudo yum install -y python3 python3-pip
elif [[ "$PM" == "dnf" ]]; then
  sudo dnf install -y python3 python3-pip
fi

if [[ ! -d venv ]]; then
  python3 -m venv venv
fi

source venv/bin/activate
pip install -U pip
pip install -r requirements.txt

HOST="${HOST:-0.0.0.0}"
PORT="${PORT:-5000}"

if [[ "${1:-run}" == "run" ]]; then
  nohup "$DIR/venv/bin/python" "$DIR/app.py" > "$DIR/app.log" 2>&1 &
  echo "CoffeeManager started on ${HOST}:${PORT}"
  exit 0
fi

if [[ "${1:-}" == "systemd" ]]; then
  SERVICE_PATH="/etc/systemd/system/coffeemanager.service"
  WORKDIR="$DIR"
  sudo bash -c "cat > \"$SERVICE_PATH\" <<'EOF'
[Unit]
Description=CoffeeManager
After=network.target

[Service]
Type=simple
WorkingDirectory=WORKDIR_PLACEHOLDER
Environment=HOST=HOST_PLACEHOLDER
Environment=PORT=PORT_PLACEHOLDER
ExecStart=WORKDIR_PLACEHOLDER/venv/bin/python WORKDIR_PLACEHOLDER/app.py
Restart=on-failure

[Install]
WantedBy=multi-user.target
EOF"
  sudo sed -i "s|WORKDIR_PLACEHOLDER|$WORKDIR|g" "$SERVICE_PATH"
  sudo sed -i "s|HOST_PLACEHOLDER|$HOST|g" "$SERVICE_PATH"
  sudo sed -i "s|PORT_PLACEHOLDER|$PORT|g" "$SERVICE_PATH"
  sudo systemctl daemon-reload
  sudo systemctl enable coffeemanager
  sudo systemctl restart coffeemanager
  sudo systemctl status coffeemanager --no-pager || true
  exit 0
fi

echo "Usage:"
echo "  ./install.sh run        # install deps and start in background"
echo "  HOST=0.0.0.0 PORT=5000 ./install.sh systemd  # install as systemd service"
