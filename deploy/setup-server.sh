#!/usr/bin/env bash
# Setup inicial para VPS Ubuntu 24.04 / Debian 12 o Raspberry Pi OS 64-bit.
# Ejecutar una sola vez con: sudo bash deploy/setup-server.sh
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "Ejecutá este script con sudo: sudo bash deploy/setup-server.sh"
  exit 1
fi

echo "==> 1/5 Actualizando paquetes base..."
apt-get update -y
apt-get install -y ca-certificates curl gnupg ufw fail2ban git

echo "==> 2/5 Instalando Docker + Docker Compose..."
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker

echo "==> 3/5 Instalando Tailscale (VPN privada para /admin y SSH)..."
if ! command -v tailscale >/dev/null 2>&1; then
  curl -fsSL https://tailscale.com/install.sh | sh
fi
systemctl enable --now tailscaled

echo "==> 4/5 Creando directorios /srv/releases y /srv/backups..."
mkdir -p /srv/releases /srv/backups
chmod 755 /srv/releases
chmod 700 /srv/backups

echo "==> 5/5 Configurando firewall UFW y Fail2ban..."
systemctl enable --now fail2ban
ufw default deny incoming
ufw default allow outgoing
ufw allow 80/tcp comment "HTTP Caddy"
ufw allow 443/tcp comment "HTTPS Caddy"
ufw allow 443/udp comment "HTTP/3 Caddy"
ufw allow in on tailscale0 comment "Red privada Tailscale (SSH + /admin)"
# Mantener SSH temporalmente hasta que verifiques que podés entrar por Tailscale:
ufw allow 22/tcp comment "SSH (cerrar luego de probar Tailscale)"
ufw --force enable

echo ""
echo "================================================================"
echo " Setup base terminado."
echo " Próximos pasos:"
echo "  1) Conectá Tailscale:   sudo tailscale up"
echo "  2) Mirá tu IP privada:  tailscale ip -4"
echo "  3) Copiá y editá:       cp deploy/.env.vps.example deploy/.env"
echo "     (poné tu DOMAIN, TAILSCALE_IP y contraseñas con openssl rand -hex 32)"
echo "  4) Subí los instaladores a /srv/releases/"
echo "  5) Levantá todo:        cd deploy && docker compose up -d --build"
echo "  6) Cuando verifiques SSH por Tailscale, cerrá el 22 público:"
echo "                          sudo ufw delete allow 22/tcp"
echo "================================================================"
