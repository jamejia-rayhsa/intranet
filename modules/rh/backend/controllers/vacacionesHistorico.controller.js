// POST /api/vacaciones/historico/{verificar,importar,quincenas,anular}. Todas exigen rh/Empleados:edicion (rh_admin y super_admin;
// portal_admin no) en la ruta. Auditoría IMPORTAR_VACACIONES / IMPORTAR_VAC_QUINC / ANULAR_VAC_HIST: SOLO conteos e ids (nunca nombres,
// nóminas, CURP ni fechas). Los 500 son genéricos.
const Historico = require("../models/vacacionesHistorico.model");
const { reprocesarPendientes, quedanPendientes, ErrorReprocesoEnCurso } = require("../services/asistencia/reprocesoQuincenas");
const { auditarImportacion, auditarImportacionTx } = require("../utils/auditoriaImportacion");
const { esImportacionEnCurso, responderImportacionEnCurso } = require("../utils/candadosImportacion");
const { describirErrorSql } = require("../utils/logSeguro");
const {
  MAX_FILAS_VERIFICAR, MAX_FILAS_APLICAR, MOTIVO_REAPERTURA, esUuid, prepararFilasHistorico, huellaValida, resumirPlan,
} = require("../utils/importarVacacionesHistorico");

const MAX_IDS_AUDITORIA = 2000;
const usuarioDe = (req) => req.user && (req.user.usuario_id || req.user.id);

function responderError(res, error, contexto) {
  if (error instanceof Historico.ErrorHistorico) return res.status(error.estado).json({ exito: false, mensaje: error.message });
  if (error instanceof ErrorReprocesoEnCurso) return res.status(error.estado).json({ exito: false, mensaje: error.message });
  if (esImportacionEnCurso(error)) return responderImportacionEnCurso(res);
  console.error(`[vacaciones-historico] ${contexto}: ${describirErrorSql(error)}`);
  return res.status(500).json({ exito: false, mensaje: `Error al ${contexto}` });
}

// Auditoría del reproceso de quincenas: una entrada por reapertura/cierre real (mismas acciones que la pantalla de periodos) y el resumen
async function auditarQuincenas(req, loteId, resultados, accionResumen) {
  const origen = "importar_vacaciones";
  const hechas = resultados.filter((q) => q.actuada);
  for (const q of hechas) {
    if (["cerrada", "abierta_recalculo", "abierta_cierre", "abierta_pendientes"].includes(q.resultado)) {
      await auditarImportacion(req, "asistencia_periodos", "REABRIR_PERIODO", { estado: "abierto", motivo: MOTIVO_REAPERTURA, origen, lote_id: loteId }, String(q.id));
    }
    if (q.resultado === "cerrada") {
      await auditarImportacion(req, "asistencia_periodos", "CERRAR_PERIODO", { estado: "cerrado", tipo_cierre: "manual", origen, lote_id: loteId }, String(q.id));
    }
  }
  const cuenta = (r) => hechas.filter((q) => q.resultado === r).length;
  await auditarImportacion(req, "asistencia_periodos", accionResumen, {
    lote_id: loteId || "todos",
    quincenas: hechas.length,
    cerradas_de_nuevo: cuenta("cerrada"),
    abiertas_por_fallo: hechas.filter((q) => q.resultado.startsWith("abierta_")).length,
    sin_tocar: hechas.filter((q) => ["ocupado", "cerrada_sin_tocar", "omitida"].includes(q.resultado)).length,
    quincena_ids: hechas.map((q) => q.id),
  }, loteId || "todos");
}

const Controlador = {
  // Vista previa: no escribe nada. Devuelve una fila por fila del archivo, el resumen, las quincenas que se reabrirían,
  // el `lote_id` y una huella firmada por fila (el servidor la exige para aplicar).
  async verificar(req, res) {
    try {
      const { error, filas } = prepararFilasHistorico(req.body && req.body.filas, MAX_FILAS_VERIFICAR);
      if (error) return res.status(400).json({ exito: false, mensaje: error });
      const datos = await Historico.vistaPrevia(filas, usuarioDe(req));
      res.json({ exito: true, datos });
    } catch (e) {
      responderError(res, e, "verificar el histórico de vacaciones");
    }
  },

  // Aplica UN lote. La vista previa es obligatoria TAMBIÉN en el servidor: cada fila bien formada debe traer la huella de ESTE usuario y ESTE lote.
  async importar(req, res) {
    try {
      const cuerpo = req.body || {};
      if (cuerpo.confirmar !== true) return res.status(400).json({ exito: false, mensaje: "Falta la confirmación explícita de la importación" });
      if (!esUuid(cuerpo.lote_id)) return res.status(400).json({ exito: false, mensaje: "Falta el identificador de la vista previa (lote_id): vuelve a verificar el archivo" });
      const { error, filas } = prepararFilasHistorico(cuerpo.filas, MAX_FILAS_APLICAR);
      if (error) return res.status(400).json({ exito: false, mensaje: error });
      const usuarioId = usuarioDe(req);
      const sinVistaPrevia = filas.filter((f) => f.fila && !huellaValida(usuarioId, cuerpo.lote_id, f.fila, f.huella));
      if (sinVistaPrevia.length) {
        return res.status(400).json({
          exito: false,
          mensaje: `${sinVistaPrevia.length} fila(s) no pasaron por la vista previa (o esta venció, pasan más de 30 minutos): vuelve a verificar el archivo. No se aplicó nada`,
        });
      }

      // Auditoría DENTRO de la transacción del lote (falla ruidosa: si no se puede registrar, el lote no se aplica)
      const auditar = async (cliente, { plan: p, creadas: c }) => {
        const r = resumirPlan(p);
        const neg = new Set(p.filter((x) => x.estado === "crear" && x.saldo_negativo).map((x) => x.empleado_id));
        await auditarImportacionTx(cliente, req, "solicitudes_vacaciones", "IMPORTAR_VACACIONES", {
          lote_id: cuerpo.lote_id,
          filas_recibidas: filas.length,
          filas_creadas: r.crear,
          registros_creados: c.length,
          dias: r.dias,
          sin_cambios: r.omitir,
          errores: r.error,
          futuras: r.futuras,
          empleados_saldo_negativo: neg.size,
          solicitud_ids: c.map((x) => x.id).slice(0, MAX_IDS_AUDITORIA),
        }, cuerpo.lote_id);
      };
      const { plan, creadas } = await Historico.aplicar(filas, usuarioId, cuerpo.lote_id, { auditar });
      const resumen = resumirPlan(plan);
      const negativos = [...new Set(plan.filter((r) => r.estado === "crear" && r.saldo_negativo).map((r) => r.empleado_id))];

      // Forma compatible con el resumen de ImportadorArchivo (insertados/duplicados/errores/advertencias) más el detalle por fila
      const nombreDe = (r) => (r.empleado_nombre || "");
      res.json({
        exito: true,
        datos: {
          lote_id: cuerpo.lote_id,
          insertados: creadas.length,
          duplicados: resumen.omitir,
          filas_creadas: resumen.crear,
          dias: resumen.dias,
          futuras: resumen.futuras,
          empleados_saldo_negativo: negativos,
          errores: plan.filter((r) => r.estado === "error").map((r) => ({ fila: r.numero, nombre: nombreDe(r), error: r.motivo })),
          duplicados_detalle: plan.filter((r) => r.estado === "omitir").map((r) => ({ fila: r.numero, nombre: nombreDe(r), motivo: "ya estaba cargada (mismo empleado y fechas)" })),
          advertencias: plan.filter((r) => r.estado === "crear").flatMap((r) => r.avisos.map((motivo) => ({ fila: r.numero, nombre: nombreDe(r), campo: "fechas", valor_recibido: null, motivo }))),
        },
      });
    } catch (e) {
      responderError(res, e, "importar el histórico de vacaciones");
    }
  },

  // Consulta ligera (aviso persistente de la pantalla de vacaciones): ¿hay quincenas por reintentar o snapshots pendientes de importaciones anteriores?
  async pendientes(_req, res) {
    try {
      res.json({ exito: true, datos: await Historico.pendientes() });
    } catch (e) {
      responderError(res, e, "consultar los pendientes del histórico");
    }
  },

  // Paso final de un lote (o reintento): recalcula los snapshots de saldo del archivo completo y reprocesa las quincenas PENDIENTES
  // (reabrir -> recalcular -> cerrar) con el estado persistente. Sin lote_id reintenta lo pendiente de TODOS los lotes.
  async quincenas(req, res) {
    try {
      const loteId = req.body && req.body.lote_id;
      if (loteId !== undefined && loteId !== null && !esUuid(loteId)) return res.status(400).json({ exito: false, mensaje: "lote_id no válido" });
      const lote = loteId || null;
      // 1. Snapshots pendientes (del lote, o de todos): un fallo (p. ej. empleado ocupado) NO impide reprocesar las quincenas y queda pendiente
      let snapshotsFallidos = 0;
      for (const l of await Historico.lotesConSnapshotsPendientes(lote)) {
        try {
          await Historico.recalcularSnapshots(l);
        } catch (e) {
          snapshotsFallidos++;
          console.error(`[vacaciones-historico] snapshots del lote: ${describirErrorSql(e)}`);
        }
      }
      const snapshotsPendientes = (await Historico.lotesConSnapshotsPendientes(lote)).length;
      // 2. Quincenas: como máximo MAX_POR_LLAMADA por petición; el cliente itera mientras `pendientes`
      const quincenas = await reprocesarPendientes({ loteId: lote, usuarioId: usuarioDe(req) });
      await auditarQuincenas(req, lote, quincenas, "IMPORTAR_VAC_QUINC");
      res.json({ exito: true, datos: { quincenas, pendientes: quedanPendientes(quincenas) || snapshotsPendientes > 0, snapshots_pendientes: snapshotsPendientes, snapshots_fallidos: snapshotsFallidos } });
    } catch (e) {
      responderError(res, e, "reprocesar las quincenas del histórico");
    }
  },

  // Anula un lote completo (filas origen='historico' aprobadas de ese lote -> 'rechazado') y reprocesa las quincenas que tocaban.
  // El reproceso se ejecuta SIEMPRE (también con anuladas = 0): es el reintento de lo que quedó pendiente.
  async anular(req, res) {
    try {
      const cuerpo = req.body || {};
      if (cuerpo.confirmar !== true) return res.status(400).json({ exito: false, mensaje: "Falta la confirmación explícita de la anulación" });
      if (!esUuid(cuerpo.lote_id)) return res.status(400).json({ exito: false, mensaje: "lote_id no válido" });
      const auditar = async (cliente, anuladas) => {
        await auditarImportacionTx(cliente, req, "solicitudes_vacaciones", "ANULAR_VAC_HIST", {
          lote_id: cuerpo.lote_id,
          anuladas: anuladas.length,
          dias: anuladas.reduce((t, r) => t + (r.dias_a_disfrutar || 0), 0),
          solicitud_ids: anuladas.map((r) => r.id).slice(0, MAX_IDS_AUDITORIA),
        }, cuerpo.lote_id);
      };
      const anuladas = await Historico.anularLote(cuerpo.lote_id, { auditar });
      const quincenas = await reprocesarPendientes({ loteId: cuerpo.lote_id, usuarioId: usuarioDe(req) });
      await auditarQuincenas(req, cuerpo.lote_id, quincenas, "IMPORTAR_VAC_QUINC");
      res.json({ exito: true, datos: { anuladas: anuladas.length, quincenas, pendientes: quedanPendientes(quincenas) } });
    } catch (e) {
      responderError(res, e, "anular el lote de histórico");
    }
  },
};

module.exports = Controlador;
