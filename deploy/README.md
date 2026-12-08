# Despliegue propio de CineCast (VPS Mediano o Raspberry Pi 400)

Este stack levanta **PostgreSQL 16 local + `license-server` + `cinecast-server` + Caddy (HTTPS automático)** en un único servidor Linux (tanto **VPS x86_64** como **Raspberry Pi 400 ARM64**).

## Qué incluye
- **HTTPS automático** en tu dominio propio (`tudominio.com`, `api.tudominio.com`, `auth.tudominio.com`).
- **Panel `/admin` invisible a internet:** solo se abre desde tu PC/celular conectados a **Tailscale** (`http://<TAILSCALE_IP>:4000/admin/`).
- **Landing temporal de descargas (15–60 min):** generás el link desde `/admin → Links de descarga`. Cuando vence (o si lo revocás), responde `404` y corta todas las descargas.
- **Sin pérdida de datos:** Postgres y los historiales por perfil viven en volúmenes persistentes con backup diario.

## Puesta en marcha rápida

1. **Apuntar DNS del dominio** (registros `A` hacia la IP pública del servidor, sin proxy naranja en Cloudflare):
   - `@` → `IP_SERVIDOR`
   - `api` → `IP_SERVIDOR`
   - `auth` → `IP_SERVIDOR`

2. **Clonar el repo y correr el setup (1 sola vez):**
   ```bash
   sudo mkdir -p /opt && sudo chown $USER:$USER /opt
   git clone -b fix/episode-lifecycle https://github.com/FacundoRomero1/cinecast.git /opt/cinecast
   cd /opt/cinecast
   sudo bash deploy/setup-server.sh
   sudo tailscale up
   tailscale ip -4
   ```

3. **Configurar variables:**
   ```bash
   cp deploy/.env.vps.example deploy/.env
   nano deploy/.env
   ```
   Generá claves largas con `openssl rand -hex 32`.

4. **Subir los instaladores compilados a `/srv/releases` (desde tu PC Windows):**
   ```powershell
   scp release\CineCast-Mobile.apk release\CineCast-TV.apk "release\CineCast TV Setup 1.0.0.exe" usuario@<TAILSCALE_IP>:/srv/releases/
   ```

5. **Encender todo:**
   ```bash
   cd /opt/cinecast/deploy
   docker compose up -d --build
   ```

6. **Migrar cuentas desde Neon (opcional, si ya creaste cuentas en Neon):**
   ```bash
   NEON_URL="postgresql://..." bash /opt/cinecast/deploy/migrate-from-neon.sh
   ```

7. **Activar backup diario automático (04:00 AM):**
   ```bash
   sudo chmod +x /opt/cinecast/deploy/backup-db.sh
   (sudo crontab -l 2>/dev/null; echo "0 4 * * * /opt/cinecast/deploy/backup-db.sh >> /var/log/cinecast-backup.log 2>&1") | sudo crontab -
   ```

8. **Compilar los instaladores finales apuntando a tu dominio propio (desde tu PC):**
   ```powershell
   $env:VITE_CLOUD_SERVER_URL = "https://api.tudominio.com"
   $env:VITE_LICENSE_SERVER_URL = "https://auth.tudominio.com"
   ```
   Luego volvés a subir los 3 archivos a `/srv/releases/`.

## Actualizar el servidor en 1 comando
```bash
cd /opt/cinecast && git pull && cd deploy && docker compose up -d --build
```
