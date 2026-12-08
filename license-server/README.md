# CineCast · Panel de cuentas

Servidor aparte que decide quién puede usar CineCast. Solo lo usás vos (el administrador), desde el navegador.

- **Panel:** `https://<tu-servicio>.onrender.com/admin/`
- **API para la app:** `/api/client/*` (login, estado, perfiles)

## Qué controla

| En el panel | Qué pasa en la app |
|---|---|
| **Bloquear acceso** | En la próxima verificación (al abrir, al volver a la app o cada 20 min) aparece “Acceso suspendido”. |
| **Pagado hasta** vencido | Aparece “Tu suscripción venció”. El día del vencimiento todavía puede entrar. |
| **+1 mes / +3 meses** | Suma desde el vencimiento actual, o desde hoy si ya venció, y desbloquea. Queda anotado en el historial de pagos. |
| **Máx. dispositivos** | Un dispositivo nuevo no puede iniciar sesión si ya se llegó al límite. |
| **Quitar dispositivo** | Ese dispositivo vuelve a la pantalla de login. |
| **Cambiar contraseña** | Cierra la sesión en todos sus dispositivos. |
| **Perfiles** | “¿Quién está mirando?” al abrir la app; el usuario también puede crear perfiles hasta el máximo. |

Sin conexión, la app sigue funcionando con el último estado conocido hasta 72 horas, para no cortarle el servicio a quien pagó si se le cae internet o si Render tarda en despertar.

## Puesta en marcha (una sola vez)

1. **Base de datos (Neon, gratis):** creá un proyecto en <https://neon.tech> y copiá el *connection string*
   (`postgresql://usuario:clave@ep-xxxx.neon.tech/neondb?sslmode=require`).
2. **Render:** en el dashboard, *New → Blueprint* sobre este repo (lee `render.yaml` y crea `cinecast-licencias`),
   o *New → Web Service* con *Root Directory* `license-server`, build `npm install --omit=optional`, start `npm start`.
3. **Variables de entorno** del servicio:
   - `ADMIN_PASSWORD`: tu contraseña del panel (mínimo 10 caracteres; usá una larga).
   - `DATABASE_URL`: el connection string de Neon.
   - `SESSION_SECRET`: cualquier texto largo y aleatorio (el blueprint lo genera solo).
   - `TZ_OFFSET_HOURS`: `-3` (Argentina). Define a qué hora “vence” un día.
4. Entrá a `https://cinecast-licencias.onrender.com/admin/` y creá la primera cuenta.
5. **Si Render te asignó otra URL** (por ejemplo con un sufijo), compilá la app con
   `VITE_LICENSE_SERVER_URL=https://esa-url.onrender.com` en el `.env` de CineCast.

> Las tablas se crean solas al arrancar.

## Probar en tu PC

```bash
cd license-server
npm install
ADMIN_PASSWORD=una-clave-larga npm run dev     # usa una base local en .data/ (sin Neon)
# Panel: http://localhost:4000/admin/
```

Y en CineCast, con `VITE_LICENSE_SERVER_URL=http://localhost:4000` en `.env`, la app usa este servidor.

Tests: `npm test`.

## Límites a tener en cuenta

- **Render gratis se duerme** a los 15 min sin uso: el primer login puede tardar hasta ~1 minuto. La app lo avisa.
  Quien ya inició sesión no lo nota, porque entra con el último estado guardado y verifica en segundo plano.
- **Es un control del lado de la app.** Alcanza para usuarios normales, pero alguien con conocimientos técnicos
  podría modificar el instalable para saltearlo. El control remoto (`?role=remote`) no pide cuenta, porque solo maneja
  una pantalla que ya está habilitada.
