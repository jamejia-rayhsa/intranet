// Reproceso de quincenas CERRADAS tras cargar (o anular) histórico de vacaciones: para cada quincena, reabrir con un motivo
// automático (recalcula) y volver a cerrar (recalcula una última vez y congela). Reutiliza los servicios del motor
// (reabrirPeriodo / cerrarPeriodo) y por tanto su candado 4501 y su bitácora. Corre DESPUÉS del COMMIT del lote, nunca dentro de la
// transacción ni con los candados 4801/4217 tomados.
//
// REINTENTABLE: el estado de cada quincena por lote se guarda en `vacaciones_historico_quincenas` (migración 015) ANTES de actuar:
//   pendiente -> reabriendo -> reabierta -> cerrada            (camino feliz)
//   ocupado / cerrada_sin_tocar                                 (la quincena SIGUE cerrada, sin tocar)
//   abierta_recalculo / abierta_cierre / abierta_pendientes     (queda ABIERTA; nunca cerrada con datos a medias)
//   pendiente (con detalle)                                     (está ABIERTA por otra razón, p. ej. RH: no se toca ni se cierra; se reintenta)
//   omitida                                                     (la quincena ya no existe: único estado terminal además de 'cerrada')
// Todo lo que no es 'cerrada' ni 'omitida' se reintenta (POST /quincenas, POST /anular, banner de la vista previa) aunque el
// diálogo se haya cerrado o la conexión se haya cortado. Una quincena que la importación dejó abierta se retoma con cerrarPeriodo;
// una quincena abierta SIN el motivo automático de la importación (`reabierto_motivo`), p. ej. por RH, NUNCA se cierra desde aquí.
// Cada llamada procesa como máximo MAX_POR_LLAMADA quincenas (las de menos intentos primero) para acotar la duración de la petición: el llamador
// itera mientras queden pendientes. Una sola llamada a la vez en TODO el sistema (candado advisory de sesión), no solo por proceso. Al cerrar de nuevo se restaura
// `no_cerrar_automatico` al valor que tenía antes de la reapertura (reabrirPeriodo lo deja en true).
const Motor = require("./motorAsistencia");
const { grupo } = require("../../../../portal/backend/config/database");
const { MOTIVO_REAPERTURA } = require("../../utils/importarVacacionesHistorico");

// Espera máxima por el candado del motor (un ciclo del planificador puede tardar unos segundos)
const ESPERA_MOTOR_MS = 8000;
// Máximo de quincenas por petición (cada una son 2 pasadas completas de recálculo del motor); el cliente itera
const MAX_POR_LLAMADA = 3;
// Candado advisory de SESIÓN que serializa el reproceso entre procesos/réplicas (espacio 4801, clave 2; el lote de importación usa la clave 1)
const CLAVE_REPROCESO = 2;
const TERMINALES = ["cerrada", "omitida"];

const ESTADOS = {
  pendiente: "pendiente de reprocesar",
  reabriendo: "se estaba reabriendo (quedó a medias)",
  reabierta: "reabierta, falta volver a cerrarla",
  cerrada: "recalculada y cerrada de nuevo",
  ocupado: "sin tocar (sigue cerrada): el motor estaba ocupado",
  cerrada_sin_tocar: "sin tocar (sigue cerrada): falló la reapertura",
  abierta_recalculo: "queda ABIERTA: falló el recálculo",
  abierta_cierre: "queda ABIERTA: no se pudo volver a cerrar",
  abierta_pendientes: "queda ABIERTA: quedaron días pendientes de calificar",
  omitida: "omitida: ya no estaba cerrada",
};

class ErrorReprocesoEnCurso extends Error {
  constructor() {
    super("Ya hay un reproceso de quincenas en curso; espera a que termine y reintenta");
    this.name = "ErrorReprocesoEnCurso";
    this.estado = 409;
  }
}

const codigoSeguro = (e) => (e && e.code ? `codigo ${String(e.code).slice(0, 10)}` : (e && e.name) || "Error");

// ------------------------------------------------------------------ persistencia (inyectable en pruebas)
const repoBD = (pool = grupo) => {
  let cliente = null;
  return {
  // Candado de sesión (4801, clave 2) en una conexión dedicada: un solo reproceso a la vez entre todos los procesos
  async bloquear() {
    cliente = await pool.connect();
    try {
      const r = await cliente.query("SELECT pg_try_advisory_lock(4801, $1::int) AS ok", [CLAVE_REPROCESO]);
      if (r.rows[0] && r.rows[0].ok) return true;
    } catch (e) {
      cliente.release(e);
      cliente = null;
      throw e;
    }
    cliente.release();
    cliente = null;
    return false;
  },
  async liberar() {
    if (!cliente) return;
    const c = cliente;
    cliente = null;
    let err;
    try { await c.query("SELECT pg_advisory_unlock(4801, $1::int)", [CLAVE_REPROCESO]); } catch (e) { err = e; }
    c.release(err);
  },
  async listar(loteId) {
    const r = await pool.query(
      `SELECT h.lote_importacion, h.periodo_id, h.estado, h.no_cerrar_previo, h.intentos,
              to_char(p.fecha_inicio, 'YYYY-MM-DD') AS fecha_inicio, to_char(p.fecha_fin, 'YYYY-MM-DD') AS fecha_fin
       FROM vacaciones_historico_quincenas h JOIN asistencia_periodos p ON p.id = h.periodo_id
       WHERE ($1::uuid IS NULL AND h.estado <> ALL($2::text[])) OR h.lote_importacion = $1::uuid
       ORDER BY h.intentos, p.fecha_inicio, h.lote_importacion`,
      [loteId || null, TERMINALES],
    );
    return r.rows;
  },
  async estadoPeriodo(id) {
    const r = await pool.query("SELECT estado, no_cerrar_automatico, reabierto_motivo FROM asistencia_periodos WHERE id = $1", [id]);
    return r.rows[0] || null;
  },
  async marcar(loteId, periodoId, estado, { noCerrarPrevio, detalle, intento } = {}) {
    await pool.query(
      `UPDATE vacaciones_historico_quincenas
       SET estado = $3, detalle = $4, no_cerrar_previo = COALESCE($5::boolean, no_cerrar_previo),
           intentos = intentos + $6::int, fecha_actualizacion = NOW()
       WHERE lote_importacion = $1 AND periodo_id = $2`,
      [loteId, periodoId, estado, detalle || null, noCerrarPrevio === undefined ? null : noCerrarPrevio, intento ? 1 : 0],
    );
  },
  async restaurarFlag(periodoId, valor) {
    await pool.query("UPDATE asistencia_periodos SET no_cerrar_automatico = $2 WHERE id = $1 AND estado = 'cerrado'", [periodoId, Boolean(valor)]);
  },
  };
};

/**
 * Registra (dentro de la transacción de quien llama) las quincenas cerradas que tocan unos segmentos: quedan 'pendiente'. Si ya
 * estaban registradas y terminadas se reabren para reprocesarse; las que están a medias conservan su estado.
 */
async function registrarQuincenas(cliente, loteId, quincenas) {
  if (!quincenas.length) return;
  await cliente.query(
    `INSERT INTO vacaciones_historico_quincenas (lote_importacion, periodo_id)
     SELECT $1::uuid, unnest($2::int[])
     ON CONFLICT (lote_importacion, periodo_id) DO UPDATE
       SET estado = 'pendiente', detalle = NULL, fecha_actualizacion = NOW()
       WHERE vacaciones_historico_quincenas.estado IN ('cerrada', 'omitida')`,
    [loteId, quincenas.map((q) => q.id)],
  );
}

/**
 * Reprocesa lo pendiente de un lote (o de TODOS los lotes si loteId es null). Devuelve TODAS las quincenas del alcance con su
 * estado final: [{ id, fecha_inicio, fecha_fin, resultado, detalle? }]. `motor`/`repo` se inyectan en las pruebas.
 */
async function reprocesarPendientes({ loteId = null, usuarioId, motor = Motor, esperaMs = ESPERA_MOTOR_MS, repo = repoBD(), maximo = MAX_POR_LLAMADA }) {
  if (!(await repo.bloquear())) throw new ErrorReprocesoEnCurso();
  try {
    const filas = await repo.listar(loteId);
    // Solo las primeras `maximo` pendientes (menos intentos primero): el resto queda para la siguiente llamada
    const aTrabajar = new Set(filas.filter((f) => !TERMINALES.includes(f.estado)).slice(0, maximo).map((f) => `${f.lote_importacion}|${f.periodo_id}`));
    const salida = [];
    const hecho = (x) => salida.push({ ...x, actuada: true });
    for (const f of filas) {
      const base = { id: f.periodo_id, lote_id: f.lote_importacion, fecha_inicio: f.fecha_inicio, fecha_fin: f.fecha_fin };
      const L = f.lote_importacion;
      if (TERMINALES.includes(f.estado) || !aTrabajar.has(`${L}|${f.periodo_id}`)) { salida.push({ ...base, resultado: f.estado, detalle: f.detalle || undefined, actuada: false }); continue; }
      const periodo = await repo.estadoPeriodo(f.periodo_id);
      if (!periodo) { await repo.marcar(L, f.periodo_id, "omitida"); hecho({ ...base, resultado: "omitida" }); continue; }
      let previo = f.no_cerrar_previo === null || f.no_cerrar_previo === undefined ? false : f.no_cerrar_previo;

      if (periodo.estado === "cerrado") {
        // 1. Reabrir (recalcula con los datos nuevos). Se anota ANTES: si el proceso muere a medias la quincena se retoma.
        previo = f.no_cerrar_previo === null || f.no_cerrar_previo === undefined ? Boolean(periodo.no_cerrar_automatico) : f.no_cerrar_previo;
        await repo.marcar(L, f.periodo_id, "reabriendo", { noCerrarPrevio: previo, intento: true });
        try {
          const r = await motor.reabrirPeriodo({ id: f.periodo_id, usuarioId, motivo: MOTIVO_REAPERTURA, esperaMs });
          if (r.codigo === "ocupado") { await repo.marcar(L, f.periodo_id, "ocupado"); hecho({ ...base, resultado: "ocupado" }); continue; }
          if (r.codigo === "no_cerrado" || r.codigo === "no_existe") { await repo.marcar(L, f.periodo_id, "pendiente", { detalle: "otro proceso la abrió; se reintenta" }); hecho({ ...base, resultado: "pendiente", detalle: "otro proceso la abrió; se reintenta" }); continue; }
          await repo.marcar(L, f.periodo_id, "reabierta");
        } catch (error) {
          // reabrirPeriodo confirma la reapertura ANTES de recalcular: si el recálculo lanzó, la quincena ya está abierta.
          console.error(`[vacaciones-historico] reabrir quincena ${f.periodo_id}: ${codigoSeguro(error)}`);
          const actual = await repo.estadoPeriodo(f.periodo_id).catch(() => null);
          const resultado = actual && actual.estado === "abierto" ? "abierta_recalculo" : "cerrada_sin_tocar";
          await repo.marcar(L, f.periodo_id, resultado, { detalle: codigoSeguro(error) });
          hecho({ ...base, resultado, detalle: codigoSeguro(error) });
          continue;
        }
      } else if (periodo.reabierto_motivo !== MOTIVO_REAPERTURA) {
        // ABIERTA sin el motivo automático de la importación (la abrió RH u otro proceso): nunca se cierra desde aquí. Queda pendiente (no
        // terminal): el motor la recalcula mientras está abierta y, si RH la cierra, el reintento la reabre y la recalcula con los datos nuevos.
        const detalle = "abierta por otra razón (no por la importación): ciérrala en Periodos; después se reprocesa";
        await repo.marcar(L, f.periodo_id, "pendiente", { detalle, intento: true }); // el intento rota la cola: no acapara las N de cada llamada
        hecho({ ...base, resultado: "pendiente", detalle });
        continue;
      }
      // (abierta con el motivo de la importación: se retoma sin reabrir)
      else await repo.marcar(L, f.periodo_id, f.estado, { intento: true });

      // 2. Volver a cerrar (recalcula una última vez; no cierra con días pendientes)
      try {
        const c = await motor.cerrarPeriodo({ id: f.periodo_id, usuarioId, esperaMs });
        if (c.codigo === "ok" || c.codigo === "ya_cerrado") {
          await repo.restaurarFlag(f.periodo_id, previo);
          await repo.marcar(L, f.periodo_id, "cerrada");
          hecho({ ...base, resultado: "cerrada" });
        } else if (c.codigo === "con_pendientes") {
          const detalle = `${c.pendientes} día(s) pendientes`;
          await repo.marcar(L, f.periodo_id, "abierta_pendientes", { detalle });
          hecho({ ...base, resultado: "abierta_pendientes", detalle });
        } else {
          // 'ocupado' (candado del motor) o 'no_terminado': sigue ABIERTA y se reintenta
          await repo.marcar(L, f.periodo_id, "abierta_cierre", { detalle: c.codigo });
          hecho({ ...base, resultado: "abierta_cierre", detalle: c.codigo });
        }
      } catch (error) {
        console.error(`[vacaciones-historico] cerrar quincena ${f.periodo_id}: ${codigoSeguro(error)}`);
        const actual = await repo.estadoPeriodo(f.periodo_id).catch(() => null);
        if (actual && actual.estado === "cerrado") {
          await repo.restaurarFlag(f.periodo_id, previo).catch(() => {});
          await repo.marcar(L, f.periodo_id, "cerrada");
          hecho({ ...base, resultado: "cerrada" });
        } else {
          await repo.marcar(L, f.periodo_id, "abierta_cierre", { detalle: codigoSeguro(error) });
          hecho({ ...base, resultado: "abierta_cierre", detalle: codigoSeguro(error) });
        }
      }
    }
    return salida;
  } finally {
    await repo.liberar();
  }
}

// Compatibilidad con el resumen del controlador: ¿quedó algo por reintentar?
const quedanPendientes = (resultados) => resultados.some((q) => !TERMINALES.includes(q.resultado));

module.exports = { reprocesarPendientes, registrarQuincenas, repoBD, quedanPendientes, ErrorReprocesoEnCurso, ESTADOS, TERMINALES, ESPERA_MOTOR_MS, MAX_POR_LLAMADA };
