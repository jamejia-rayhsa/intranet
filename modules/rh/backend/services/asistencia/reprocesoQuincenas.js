// Reproceso de quincenas CERRADAS tras cargar (o anular) histórico de vacaciones: para cada quincena, reabrir con un motivo
// automático (recalcula), y volver a cerrar (recalcula una última vez y congela). Reutiliza los servicios del motor
// (reabrirPeriodo / cerrarPeriodo) y por tanto su candado 4501 y su bitácora. REGLA: si el recálculo o el cierre falla, la
// quincena se deja ABIERTA (nunca cerrada con datos a medias) y se reporta; si el motor está ocupado no se toca la quincena.
// Corre DESPUÉS del COMMIT del lote: nunca dentro de la transacción ni con los candados 4801/4217 tomados.
const Motor = require("./motorAsistencia");
const { grupo } = require("../../../../portal/backend/config/database");
const { MOTIVO_REAPERTURA } = require("../../utils/importarVacacionesHistorico");

// Espera máxima por el candado del motor (un ciclo del planificador puede tardar unos segundos)
const ESPERA_MOTOR_MS = 8000;

// Resultados por quincena (solo ids, fechas y códigos; nunca datos de empleados)
const ESTADOS = {
  cerrada: "recalculada y cerrada de nuevo",
  ocupado: "sin tocar (cerrada): el motor estaba ocupado",
  cerrada_sin_tocar: "sin tocar (cerrada): falló la reapertura",
  abierta_recalculo: "queda ABIERTA: falló el recálculo",
  abierta_cierre: "queda ABIERTA: no se pudo volver a cerrar",
  abierta_pendientes: "queda ABIERTA: quedaron días pendientes de calificar",
  omitida: "omitida: ya no estaba cerrada",
};

const codigoSeguro = (e) => (e && e.code ? `codigo ${String(e.code).slice(0, 10)}` : (e && e.name) || "Error");

async function estadoDe(id) {
  try {
    const r = await grupo.query("SELECT estado FROM asistencia_periodos WHERE id = $1", [id]);
    return r.rows[0] ? r.rows[0].estado : null;
  } catch {
    return null;
  }
}

/**
 * quincenas: [{ id, fecha_inicio, fecha_fin }] cerradas. `motor` se inyecta en las pruebas.
 * Devuelve [{ id, fecha_inicio, fecha_fin, resultado, detalle }] en el mismo orden.
 */
async function reprocesarQuincenas({ quincenas, usuarioId, motor = Motor, esperaMs = ESPERA_MOTOR_MS }) {
  const salida = [];
  for (const q of quincenas) {
    const base = { id: q.id, fecha_inicio: q.fecha_inicio, fecha_fin: q.fecha_fin };
    // 1. Reabrir (recalcula con los datos nuevos)
    try {
      const r = await motor.reabrirPeriodo({ id: q.id, usuarioId, motivo: MOTIVO_REAPERTURA, esperaMs });
      if (r.codigo === "ocupado") { salida.push({ ...base, resultado: "ocupado" }); continue; }
      if (r.codigo === "no_cerrado" || r.codigo === "no_existe") { salida.push({ ...base, resultado: "omitida" }); continue; }
    } catch (error) {
      // reabrirPeriodo confirma la reapertura ANTES de recalcular: si el recálculo falló la quincena ya está abierta.
      console.error(`[vacaciones-historico] reabrir quincena ${q.id}: ${codigoSeguro(error)}`);
      const estado = await estadoDe(q.id);
      salida.push({ ...base, resultado: estado === "abierto" ? "abierta_recalculo" : "cerrada_sin_tocar", detalle: codigoSeguro(error) });
      continue;
    }
    // 2. Volver a cerrar (recalcula una última vez; no cierra con días pendientes)
    try {
      const c = await motor.cerrarPeriodo({ id: q.id, usuarioId, esperaMs });
      if (c.codigo === "ok") salida.push({ ...base, resultado: "cerrada" });
      else if (c.codigo === "con_pendientes") salida.push({ ...base, resultado: "abierta_pendientes", detalle: `${c.pendientes} día(s) pendientes` });
      else salida.push({ ...base, resultado: "abierta_cierre", detalle: c.codigo });
    } catch (error) {
      console.error(`[vacaciones-historico] cerrar quincena ${q.id}: ${codigoSeguro(error)}`);
      const estado = await estadoDe(q.id);
      salida.push({ ...base, resultado: estado === "cerrado" ? "cerrada" : "abierta_cierre", detalle: codigoSeguro(error) });
    }
  }
  return salida;
}

module.exports = { reprocesarQuincenas, ESTADOS, ESPERA_MOTOR_MS };
