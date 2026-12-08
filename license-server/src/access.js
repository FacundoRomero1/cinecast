// Reglas de acceso: única fuente de verdad sobre si una cuenta puede usar la app.

const TZ_OFFSET_HOURS = Number(process.env.TZ_OFFSET_HOURS ?? -3); // Argentina por defecto

/** Fecha de hoy ('YYYY-MM-DD') en la zona horaria del negocio. */
export function todayLocal(now = Date.now()) {
  return new Date(now + TZ_OFFSET_HOURS * 3600_000).toISOString().slice(0, 10);
}

/** Días que faltan para el vencimiento (0 = vence hoy, negativo = vencido). null si no vence. */
export function daysLeft(paidUntil, now = Date.now()) {
  if (!paidUntil) return null;
  const a = Date.parse(`${todayLocal(now)}T00:00:00Z`);
  const b = Date.parse(`${paidUntil}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

/**
 * Devuelve { allowed, reason }:
 *  - ACTIVE     puede usar la app
 *  - SUSPENDED  bloqueada a mano desde el panel
 *  - PENDING    se registró sola y todavía no pagó
 *  - EXPIRED    pasó la fecha "pagado hasta"
 */
export function evaluateAccess(account, now = Date.now()) {
  if (!account) return { allowed: false, reason: 'NOT_FOUND' };
  if (account.status === 'suspended') return { allowed: false, reason: 'SUSPENDED' };
  if (account.status === 'pending') return { allowed: false, reason: 'PENDING' };
  const left = daysLeft(account.paid_until, now);
  if (left !== null && left < 0) return { allowed: false, reason: 'EXPIRED' };
  return { allowed: true, reason: 'ACTIVE' };
}

/** Estado para mostrar en el panel. */
export function displayState(account, now = Date.now()) {
  const { reason } = evaluateAccess(account, now);
  if (reason !== 'ACTIVE') return reason;
  const left = daysLeft(account.paid_until, now);
  if (left !== null && left <= 5) return 'EXPIRING';
  return 'ACTIVE';
}

export const isValidDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
