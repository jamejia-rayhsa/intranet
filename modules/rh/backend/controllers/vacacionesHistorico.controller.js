// POST /api/vacaciones/historico/{verificar,importar,quincenas,anular}. Todas exigen rh/Empleados:edicion (rh_admin y super_admin;
// portal_admin no) en la ruta. Auditoría IMPORTAR_VACACIONES / IMPORTAR_VAC_QUINC / ANULAR_VAC_HIST: SOLO conteos e ids (nunca nombres,
// nóminas, CURP ni fechas). Los 500 son genéricos.
const Historico = require("../models/vacacionesHistorico.model");
const { reprocesarQuincenas } = require("../services/asistencia/reprocesoQuincenas");
const { auditarImportacion } = require("../utils/auditoriaImportacion");
const { esImportacionEnCurso, responderImportacionEnCurso } = require("../utils/candadosImportacion");
const { describirErrorSql } = require("../utils/logSeguro");
const {
  MAX_FILAS_VERIFICAR, MAX_FILAS_APLICAR, MOTIVO_REAPERTURA, esUuid, prepararFilasHistorico, huellaValida, resumirPlan,
} = require("../utils/importarVacacionesHistorico");

const MAX_IDS_AUDITORIA = 2000;
const usuarioDe = (req) => req.user && (req.user.usuario_id || req.user.id);

function responderError(res, error, contexto) {
  if (error instanceof Historico.ErrorHistorico) return res.status(error.estado).json({ exito: false, mensaje: error.message });
  if (esImportacionEnCurso(error)) return responderImportacionEnCurso(res);
  console.error(`[vacaciones-historico] ${contexto}: ${describirErrorSql(error)}`);
  return res.status(500).json({ exito: false, mensaje: `Error al ${contexto}` });
}

// Auditoría del reproceso de quincenas: una entrada por reapertura/cierre real (mismas acciones que la pantalla de periodos) y el resumen
async function auditarQuincenas(req, loteId, resultados, accionResumen) {
  const origen = "importar_vacaciones";
  for (const q of resultados) {
    if (["cerrada", "abierta_recalculo", "abierta_cierre", "abierta_pendientes"].includes(q.resultado)) {
      await auditarImportacion(req, "asistencia_periodos", "REABRIR_PERIODO", { estado: "abierto", motivo: MOTIVO_REAPERTURA, origen, lote_id: loteId }, String(q.id));
    }
    if (q.resultado === "cerrada") {
      await auditarImportacion(req, "asistencia_periodos", "CERRAR_PERIODO", { estado: "cerrado", tipo_cierre: "manual", origen, lote_id: loteId }, String(q.id));
    }
  }
  const cuenta = (r) => resultados.filter((q) => q.resultado === r).length;
  await auditarImportacion(req, "asistencia_periodos", accionResumen, {
    lote_id: loteId,
    quincenas: resultados.length,
    cerradas_de_nuevo: cuenta("cerrada"),
    abiertas_por_fallo: resultados.filter((q) => q.resultado.startsWith("abierta_")).length,
    sin_tocar: resultados.filter((q) => ["ocupado", "cerrada_sin_tocar", "omitida"].includes(q.resultado)).length,
    quincena_ids: resultados.map((q) => q.id),
  }, loteId);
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

      const { plan, creadas } = await Historico.aplicar(filas, usuarioId, cuerpo.lote_id);
      const resumen = resumirPlan(plan);
      const negativos = [...new Set(plan.filter((r) => r.estado === "crear" && r.saldo_negativo).map((r) => r.empleado_id))];

      await auditarImportacion(req, "solicitudes_vacaciones", "IMPORTAR_VACACIONES", {
        lote_id: cuerpo.lote_id,
        filas_recibidas: filas.length,
        filas_creadas: resumen.crear,
        registros_creados: creadas.length,
        dias: resumen.dias,
        sin_cambios: resumen.omitir,
        errores: resumen.error,
        futuras: resumen.futuras,
        empleados_saldo_negativo: negativos.length,
        solicitud_ids: creadas.map((c) => c.id).slice(0, MAX_IDS_AUDITORIA),
      }, cuerpo.lote_id);

      // Forma compatible con el resumen de ImportadorArchivo (insertados/duplicados/errores/advertencias) más el detalle por fila
      const nombreDe = (r) => (r.empleado_nombre || "");
      res.json({
        exito: true,
        datos: {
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

  // Reabre, recalcula y vuelve a cerrar las quincenas cerradas que tocan los días del lote. Se llama UNA vez al terminar los lotes.
  async quincenas(req, res) {
    try {
      const loteId = req.body && req.body.lote_id;
      if (!esUuid(loteId)) return res.status(400).json({ exito: false, mensaje: "lote_id no válido" });
      const segmentos = await Historico.segmentosDeLote(loteId);
      const quincenas = await Historico.quincenasDeSegmentos(segmentos);
      const resultados = await reprocesarQuincenas({ quincenas, usuarioId: usuarioDe(req) });
      await auditarQuincenas(req, loteId, resultados, "IMPORTAR_VAC_QUINC");
      res.json({ exito: true, datos: { quincenas: resultados } });
    } catch (e) {
      responderError(res, e, "reprocesar las quincenas del histórico");
    }
  },

  // Anula un lote completo (filas origen='historico' aprobadas de ese lote -> 'rechazado') y reprocesa las quincenas que tocaban.
  async anular(req, res) {
    try {
      const cuerpo = req.body || {};
      if (cuerpo.confirmar !== true) return res.status(400).json({ exito: false, mensaje: "Falta la confirmación explícita de la anulación" });
      if (!esUuid(cuerpo.lote_id)) return res.status(400).json({ exito: false, mensaje: "lote_id no válido" });
      const anuladas = await Historico.anularLote(cuerpo.lote_id);
      await auditarImportacion(req, "solicitudes_vacaciones", "ANULAR_VAC_HIST", {
        lote_id: cuerpo.lote_id,
        anuladas: anuladas.length,
        dias: anuladas.reduce((t, r) => t + (r.dias_a_disfrutar || 0), 0),
        solicitud_ids: anuladas.map((r) => r.id).slice(0, MAX_IDS_AUDITORIA),
      }, cuerpo.lote_id);
      let quincenas = [];
      if (anuladas.length) {
        const cerradas = await Historico.quincenasDeSegmentos(anuladas.map((r) => ({ empleado_id: r.empleado_id, inicio: r.inicio, fin: r.fin })));
        quincenas = await reprocesarQuincenas({ quincenas: cerradas, usuarioId: usuarioDe(req) });
        await auditarQuincenas(req, cuerpo.lote_id, quincenas, "IMPORTAR_VAC_QUINC");
      }
      res.json({ exito: true, datos: { anuladas: anuladas.length, quincenas } });
    } catch (e) {
      responderError(res, e, "anular el lote de histórico");
    }
  },
};

module.exports = Controlador;
