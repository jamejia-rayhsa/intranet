// Modelo de "Importar histórico de vacaciones": vista previa (solo lectura), aplicación por lotes (transacción con candados
// 4801 -> 4217 por empleado), anulación de un lote y cálculo de las quincenas cerradas que toca. La decisión de cada fila
// la toma `planificar` (utils/importarVacacionesHistorico.js) con el estado leído aquí; la vista previa y la aplicación
// comparten ese camino. Nunca se devuelve texto de PostgreSQL.
const crypto = require("crypto");
const { grupo } = require("../config/database");
const { tomarCandadoVacacionesHistorico, tomarCupoImportacion } = require("../utils/candadosImportacion");
const { describirErrorSql } = require("../utils/logSeguro");
const { registrarQuincenas } = require("../services/asistencia/reprocesoQuincenas");
const { hoyMexico } = require("../services/asistencia/tiempo");
const {
  AUTORIZA_NOMBRE, sinCeros, planificar, resumirPlan, crearHuella, huellaValida, partirPorAnio,
} = require("../utils/importarVacacionesHistorico");

const ESPACIO_BLOQUEO_EMPLEADO = 4217; // el mismo de solicitudVacaciones.model.js (crear/aprobar)
const MOTIVO_ANULACION = "Importación histórica anulada";
const MENSAJE_EMPLEADO_OCUPADO = "Hay una operación de vacaciones en curso de uno de los empleados del lote (alta o aprobación); el lote no se aplicó. Espera unos segundos y reintenta";

class ErrorHistorico extends Error {
  constructor(estado, mensaje) {
    super(mensaje);
    this.name = "ErrorHistorico";
    this.estado = estado;
  }
}

const hoyDe = (ahora) => hoyMexico(ahora ? ahora() : new Date());

// Rango de fechas (y años) que cubren las filas VÁLIDAS
function rangoDe(filas) {
  let min = null;
  let max = null;
  for (const e of filas) {
    if (!e.fila) continue;
    if (min === null || e.fila.fecha_inicial < min) min = e.fila.fecha_inicial;
    if (max === null || e.fila.fecha_final > max) max = e.fila.fecha_final;
  }
  return { min, max };
}

const SELECT_EMPLEADOS = `
  SELECT e.id, e.numero_nomina, e.nombre, e.apellido_paterno, e.apellido_materno, e.estatus, e.usuario_id,
         to_char(e.fecha_ingreso, 'YYYY-MM-DD') AS fecha_ingreso, to_char(e.fecha_baja, 'YYYY-MM-DD') AS fecha_baja,
         to_char(e.fecha_imss, 'YYYY-MM-DD') AS fecha_imss, e.departamento_id, d.nombre AS departamento, ub.nombre AS ubicacion,
         e.jefe_inmediato_id, jefe.nombre AS jefe_nombre, jefe.apellido_paterno AS jefe_apellido,
         LOWER(e.curp) AS curp_l, LOWER(e.numero_nomina) AS nomina_l
  FROM empleados e
  LEFT JOIN departamentos d ON d.id = e.departamento_id
  LEFT JOIN ubicaciones ub ON ub.id = e.ubicacion_id
  LEFT JOIN empleados jefe ON jefe.id = e.jefe_inmediato_id`;

const nombreDe = (e) => [e.nombre, e.apellido_paterno, e.apellido_materno].filter(Boolean).join(" ");

// Empleados citados por el archivo (por nómina o CURP) en tres mapas de búsqueda
async function cargarEmpleados(cliente, filas) {
  const nominas = [...new Set(filas.filter((e) => e.fila && e.fila.numero_nomina).map((e) => e.fila.numero_nomina.toLowerCase()))];
  const curps = [...new Set(filas.filter((e) => e.fila && e.fila.curp).map((e) => e.fila.curp.toLowerCase()))];
  const nominasSC = [...new Set(nominas.map(sinCeros).filter(Boolean))];
  const porNomina = new Map();
  const porCurp = new Map();
  const porNominaSC = new Map();
  const porId = new Map();
  if (nominas.length || curps.length) {
    const r = await cliente.query(
      `${SELECT_EMPLEADOS}
       WHERE LOWER(e.curp) = ANY($1) OR LOWER(e.numero_nomina) = ANY($2) OR LTRIM(LOWER(e.numero_nomina), '0') = ANY($3)
       ORDER BY e.id`,
      [curps, nominas, nominasSC],
    );
    const agregar = (mapa, clave, emp) => {
      if (!clave) return;
      if (!mapa.has(clave)) mapa.set(clave, []);
      if (!mapa.get(clave).includes(emp)) mapa.get(clave).push(emp);
    };
    for (const row of r.rows) {
      const emp = { ...row, nombre_pila: row.nombre, nombre: nombreDe(row) };
      porId.set(emp.id, emp);
      agregar(porCurp, row.curp_l, emp);
      agregar(porNomina, row.nomina_l, emp);
      agregar(porNominaSC, row.nomina_l ? sinCeros(row.nomina_l) : "", emp);
    }
  }
  return { porNomina, porCurp, porNominaSC, porId };
}

// Resto del estado que decide la planificación; se lee DESPUÉS de tomar los candados en la aplicación
async function cargarContexto(cliente, filas, mapas, { usuarioId, ahora }) {
  const { min, max } = rangoDe(filas);
  const ids = [...mapas.porId.keys()];
  const ctx = {
    hoy: hoyDe(ahora), empleadoDelUsuario: null, ...mapas, existentes: new Map(), noHabiles: new Set(), actividades: new Map(),
    aniosConOficiales: new Set(), disfrutadosBase: new Map(), diasDelPeriodo: () => 0,
  };
  const propio = usuarioId ? await cliente.query("SELECT id FROM empleados WHERE usuario_id = $1", [usuarioId]) : { rows: [] };
  ctx.empleadoDelUsuario = propio.rows[0] ? propio.rows[0].id : null;
  if (min === null) return ctx;

  const anioMin = Number(min.slice(0, 4));
  const anioMax = Number(max.slice(0, 4));
  const anios = [];
  for (let a = anioMin; a <= anioMax; a++) anios.push(a);

  if (ids.length) {
    const ex = await cliente.query(
      `SELECT empleado_id, id, to_char(fecha_inicial, 'YYYY-MM-DD') AS inicio, to_char(fecha_final, 'YYYY-MM-DD') AS fin, origen, estatus
       FROM solicitudes_vacaciones
       WHERE empleado_id = ANY($1::int[]) AND estatus IN ('pendiente', 'aprobado')
         AND fecha_inicial <= $3::date AND fecha_final >= $2::date`,
      [ids, min, max],
    );
    for (const row of ex.rows) {
      if (!ctx.existentes.has(row.empleado_id)) ctx.existentes.set(row.empleado_id, []);
      ctx.existentes.get(row.empleado_id).push({ id: row.id, inicio: row.inicio, fin: row.fin, origen: row.origen, estatus: row.estatus });
    }
    const dis = await cliente.query(
      `SELECT empleado_id, periodo, COALESCE(SUM(dias_a_disfrutar), 0)::int AS total
       FROM solicitudes_vacaciones
       WHERE empleado_id = ANY($1::int[]) AND estatus = 'aprobado' AND periodo = ANY($2::int[])
       GROUP BY empleado_id, periodo`,
      [ids, anios],
    );
    for (const row of dis.rows) ctx.disfrutadosBase.set(`${row.empleado_id}:${row.periodo}`, row.total);
  }

  const cal = await cliente.query(
    `SELECT to_char(fecha, 'YYYY-MM-DD') AS fecha, tipo, nombre
     FROM calendario_laboral
     WHERE activo = true AND tipo IN ('oficial', 'otorgado', 'actividad') AND fecha BETWEEN $1::date AND $2::date`,
    [min, max],
  );
  for (const row of cal.rows) {
    if (row.tipo === "actividad") ctx.actividades.set(row.fecha, row.nombre);
    else ctx.noHabiles.add(row.fecha);
  }
  const of = await cliente.query(
    `SELECT DISTINCT EXTRACT(YEAR FROM fecha)::int AS anio
     FROM calendario_laboral
     WHERE activo = true AND tipo = 'oficial' AND fecha BETWEEN make_date($1::int, 1, 1) AND make_date($2::int, 12, 31)`,
    [anioMin, anioMax],
  );
  for (const row of of.rows) ctx.aniosConOficiales.add(row.anio);

  const tabla = await cliente.query("SELECT anios_inicio, anios_fin, dias_vacaciones FROM tabla_calculo_vacaciones ORDER BY anios_inicio");
  ctx.diasDelPeriodo = (antiguedad) => {
    const t = tabla.rows.find((x) => x.anios_inicio <= antiguedad && x.anios_fin >= antiguedad);
    return t ? t.dias_vacaciones : 0;
  };
  return ctx;
}

// Segmentos [{ empleado_id, inicio, fin }] que el plan va a escribir (para calcular las quincenas que se tocan)
const segmentosDelPlan = (plan) =>
  plan.filter((r) => r.estado === "crear").flatMap((r) => r.segmentos.filter((s) => s.estado === "crear").map((s) => ({ empleado_id: r.empleado_id, inicio: s.inicio, fin: s.fin })));

/**
 * Quincenas CERRADAS (con resultados de asistencia calculados de esos empleados) que cubren días afectados desde
 * `analisis_desde`: las únicas que el motor volvería a calcular. Solo ids y fechas (nada de empleados).
 */
async function quincenasAfectadas(cliente, segmentos, analisisDesde) {
  if (!segmentos.length) return [];
  const r = await cliente.query(
    `WITH s AS (SELECT * FROM unnest($1::int[], $2::date[], $3::date[]) AS t(empleado_id, ini, fin))
     SELECT DISTINCT p.id, to_char(p.fecha_inicio, 'YYYY-MM-DD') AS fecha_inicio, to_char(p.fecha_fin, 'YYYY-MM-DD') AS fecha_fin
     FROM asistencia_periodos p
     JOIN s ON s.ini <= p.fecha_fin AND s.fin >= p.fecha_inicio
     WHERE p.estado = 'cerrado' AND p.fecha_fin >= $4::date
       AND EXISTS (
         SELECT 1 FROM asistencia_diaria d
         WHERE d.empleado_id = s.empleado_id
           AND d.fecha >= GREATEST(s.ini, p.fecha_inicio, $4::date) AND d.fecha <= LEAST(s.fin, p.fecha_fin)
       )
     ORDER BY 2`,
    [segmentos.map((x) => x.empleado_id), segmentos.map((x) => x.inicio), segmentos.map((x) => x.fin), analisisDesde],
  );
  return r.rows;
}

async function analisisDesde(cliente) {
  const r = await cliente.query("SELECT valor FROM asistencia_parametros WHERE clave = 'analisis_desde'");
  return r.rows[0] && /^\d{4}-\d{2}-\d{2}$/.test(String(r.rows[0].valor)) ? String(r.rows[0].valor) : "2026-09-01";
}

// Fila para el cliente (vista previa y reporte): sin nómina ni CURP
function filaPublica(r, entrada) {
  return {
    fila: r.numero,
    estado: r.estado,
    motivo: r.motivo || null,
    empleado: r.empleado_nombre ? { nombre: r.empleado_nombre } : null,
    segmentos: r.segmentos.map((s) => ({
      inicio: s.inicio, fin: s.fin, periodo: s.periodo, dias: s.dias, estado: s.estado, dias_periodo: s.dias_periodo,
      saldo_antes: s.saldo_antes, saldo_despues: s.saldo_despues,
    })),
    avisos: r.avisos,
    futura: r.futura,
    saldo_negativo: r.saldo_negativo,
    huella: entrada && entrada.fila ? crearHuella(entrada.usuarioId, entrada.loteId, entrada.fila, entrada.ahoraMs) : undefined,
  };
}

const HistoricoModel = {
  ErrorHistorico,
  MOTIVO_ANULACION,
  MENSAJE_EMPLEADO_OCUPADO,

  /** Vista previa: no escribe nada. Devuelve { lote_id, resumen, filas, quincenas }. Una huella por fila bien formada. */
  async vistaPrevia(filas, usuarioId, { ahora } = {}) {
    const cliente = await grupo.connect();
    let errorLiberar;
    try {
      // Una sola foto de la BD para toda la vista previa
      await cliente.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      try {
        const mapas = await cargarEmpleados(cliente, filas);
        const ctx = await cargarContexto(cliente, filas, mapas, { usuarioId, ahora });
        const plan = planificar(filas, ctx);
        const desde = await analisisDesde(cliente);
        const quincenas = await quincenasAfectadas(cliente, segmentosDelPlan(plan), desde);
        const loteId = crypto.randomUUID();
        const ahoraMs = Date.now();
        const pend = await cliente.query("SELECT COUNT(*)::int AS n FROM vacaciones_historico_quincenas WHERE estado <> ALL($1::text[])", [["cerrada", "omitida"]]);
        const pendSnap = await cliente.query("SELECT COUNT(*)::int AS n FROM vacaciones_historico_lotes WHERE snapshots_pendientes");
        return {
          lote_id: loteId,
          quincenas_pendientes: pend.rows[0].n,
          snapshots_pendientes: pendSnap.rows[0] ? pendSnap.rows[0].n : 0,
          analisis_desde: desde,
          resumen: { ...resumirPlan(plan), quincenas_a_reabrir: quincenas.length },
          filas: plan.map((r, i) => filaPublica(r, { fila: filas[i].fila, usuarioId, loteId, ahoraMs })),
          quincenas,
        };
      } finally {
        await cliente.query("ROLLBACK").catch((e) => { errorLiberar = e; });
      }
    } finally {
      cliente.release(errorLiberar);
    }
  },

  /**
   * Aplica UN lote (≤ 200 filas) en una transacción. Candados: 4801 (lote) y luego 4217 de cada empleado en orden ascendente.
   * Todo lo que decide se lee DESPUÉS de los candados. Un SAVEPOINT por fila: una fila que falla no tira al resto.
   * `liberarCupo`: ya reservado por el controlador (409 inmediato sin pedir conexión). Devuelve { plan, creadas: [{ id, empleado_id }] }.
   */
  async aplicar(filas, usuarioId, loteId, { ahora, auditar } = {}) {
    const liberarCupo = tomarCupoImportacion();
    let cliente;
    try {
      cliente = await grupo.connect();
    } catch (e) {
      liberarCupo();
      throw e;
    }
    let transaccion = false;
    let errorLiberar;
    try {
      await cliente.query("BEGIN");
      transaccion = true;
      await tomarCandadoVacacionesHistorico(cliente);
      const mapas = await cargarEmpleados(cliente, filas);
      // Candado por empleado (el de crear/aprobar), en orden ascendente: dos lotes con los mismos empleados no se interbloquean
      for (const id of [...mapas.porId.keys()].sort((a, b) => a - b)) {
        try {
          await cliente.query("SELECT pg_advisory_xact_lock($1::int, $2::int)", [ESPACIO_BLOQUEO_EMPLEADO, id]);
        } catch (e) {
          // lock_timeout esperando a UN empleado: otra operación de vacaciones suya (alta, aprobación) está en curso, no otra importación
          if (e && e.code === "55P03") throw new ErrorHistorico(409, MENSAJE_EMPLEADO_OCUPADO);
          throw e;
        }
      }
      // Con los candados tomados se vuelve a leer TODO (una alta manual concurrente ya está confirmada)
      const mapasBloqueados = await cargarEmpleados(cliente, filas);
      const ctx = await cargarContexto(cliente, filas, mapasBloqueados, { usuarioId, ahora });
      const plan = planificar(filas, ctx);

      const creadas = [];
      let n = 0;
      for (const r of plan) {
        if (r.estado !== "crear") continue;
        const emp = mapasBloqueados.porId.get(r.empleado_id);
        const punto = `hist_${n++}`;
        await cliente.query(`SAVEPOINT ${punto}`);
        try {
          const nuevas = [];
          for (const s of r.segmentos) {
            if (s.estado !== "crear") continue;
            const res = await cliente.query(
              `INSERT INTO solicitudes_vacaciones (
                 empleado_id, numero_nomina, nombre, apellido_paterno, apellido_materno, fecha_imss, antiguedad, ubicacion,
                 departamento, departamento_id, jefe_inmediato_id, jefe_nombre, fecha_inicial, fecha_final, fecha_regreso,
                 periodo, dias_periodo, dias_disfrutados, dias_pendientes_inicial, dias_a_disfrutar, dias_pendientes_final,
                 observaciones, estatus, autoriza_id, autoriza_nombre, fecha_autoriza, origen, lote_importacion
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NULL,$15,$16,$17,$18,$19,$20,$21,'aprobado',NULL,$22,NULL,'historico',$23)
               ON CONFLICT (empleado_id, fecha_inicial, fecha_final) WHERE origen = 'historico' AND estatus = 'aprobado' DO NOTHING
               RETURNING id`,
              [
                emp.id, emp.numero_nomina || null, emp.nombre_pila || emp.nombre, emp.apellido_paterno, emp.apellido_materno || null,
                emp.fecha_imss || null, s.antiguedad, emp.ubicacion || null, emp.departamento || null, emp.departamento_id || null,
                emp.jefe_inmediato_id || null, emp.jefe_nombre ? `${emp.jefe_nombre} ${emp.jefe_apellido || ""}`.trim() : null,
                s.inicio, s.fin, s.periodo, s.dias_periodo, s.dias_disfrutados, s.saldo_antes, s.dias, s.saldo_despues,
                r.observaciones || null, AUTORIZA_NOMBRE, loteId,
              ],
            );
            if (res.rows[0]) nuevas.push({ id: res.rows[0].id, empleado_id: emp.id });
            else s.estado = "sin_cambios"; // otro lote lo cargó entre la lectura y el INSERT (la UNIQUE parcial es la última palabra)
          }
          await cliente.query(`RELEASE SAVEPOINT ${punto}`);
          creadas.push(...nuevas);
          if (!r.segmentos.some((s) => s.estado === "crear")) r.estado = "omitir";
        } catch (e) {
          await cliente.query(`ROLLBACK TO SAVEPOINT ${punto}`);
          console.error(`[vacaciones-historico] fila ${r.numero}: ${describirErrorSql(e)}`);
          r.estado = "error";
          r.motivo = "No se pudo guardar la fila";
        }
      }
      // Quincenas cerradas que tocan lo recién cargado: se registran DENTRO de la transacción (si se confirma el lote, queda el pendiente)
      const desde = await analisisDesde(cliente);
      await registrarQuincenas(cliente, loteId, await quincenasAfectadas(cliente, segmentosDelPlan(plan), desde));
      // El paso final de snapshots del lote queda pendiente (persistido: se repara sin conocer el lote)
      await cliente.query(
        `INSERT INTO vacaciones_historico_lotes (lote_importacion) VALUES ($1::uuid)
         ON CONFLICT (lote_importacion) DO UPDATE SET snapshots_pendientes = TRUE, fecha_actualizacion = NOW()`,
        [loteId],
      );
      // Auditoría en la MISMA transacción: si falla, el lote entero se deshace (no hay altas aprobadas sin traza)
      if (auditar) await auditar(cliente, { plan, creadas });
      await cliente.query("COMMIT");
      transaccion = false;
      return { plan, creadas };
    } catch (error) {
      if (transaccion) await cliente.query("ROLLBACK").catch((e) => { errorLiberar = e; });
      throw error;
    } finally {
      cliente.release(errorLiberar);
      liberarCupo();
    }
  },

  /**
   * Paso final del lote (M-3): recalcula dias_disfrutados / dias_pendientes_inicial / dias_pendientes_final de las filas del lote en
   * orden cronológico (fecha_inicial) por empleado y periodo, sobre el ARCHIVO COMPLETO (todos los lotes de 100) y partiendo de lo
   * aprobado fuera del lote. Es lo mismo que calcula la vista previa. Idempotente; mismos candados que la aplicación.
   */
  async recalcularSnapshots(loteId) {
    const liberarCupo = tomarCupoImportacion();
    let cliente;
    try {
      cliente = await grupo.connect();
    } catch (e) {
      liberarCupo();
      throw e;
    }
    let transaccion = false;
    let errorLiberar;
    try {
      await cliente.query("BEGIN");
      transaccion = true;
      await tomarCandadoVacacionesHistorico(cliente);
      const emps = await cliente.query(
        "SELECT DISTINCT empleado_id FROM solicitudes_vacaciones WHERE lote_importacion = $1 AND origen = 'historico' AND estatus = 'aprobado' ORDER BY empleado_id",
        [loteId],
      );
      for (const { empleado_id: id } of emps.rows) {
        try {
          await cliente.query("SELECT pg_advisory_xact_lock($1::int, $2::int)", [ESPACIO_BLOQUEO_EMPLEADO, id]);
        } catch (e) {
          if (e && e.code === "55P03") throw new ErrorHistorico(409, MENSAJE_EMPLEADO_OCUPADO);
          throw e;
        }
      }
      const r = await cliente.query(
        `WITH l AS (
           SELECT id, empleado_id, periodo, dias_periodo, dias_a_disfrutar, fecha_inicial
           FROM solicitudes_vacaciones WHERE lote_importacion = $1 AND origen = 'historico' AND estatus = 'aprobado'
         ), base AS (
           SELECT s.empleado_id, s.periodo, SUM(s.dias_a_disfrutar)::int AS dias
           FROM solicitudes_vacaciones s
           JOIN (SELECT DISTINCT empleado_id, periodo FROM l) k ON k.empleado_id = s.empleado_id AND k.periodo = s.periodo
           WHERE s.estatus = 'aprobado' AND s.lote_importacion IS DISTINCT FROM $1::uuid
           GROUP BY s.empleado_id, s.periodo
         ), calc AS (
           SELECT l.id, l.dias_periodo, l.dias_a_disfrutar,
                  COALESCE(b.dias, 0) + COALESCE(SUM(l.dias_a_disfrutar) OVER (
                    PARTITION BY l.empleado_id, l.periodo ORDER BY l.fecha_inicial, l.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)::int AS disfrutados
           FROM l LEFT JOIN base b ON b.empleado_id = l.empleado_id AND b.periodo = l.periodo
         )
         UPDATE solicitudes_vacaciones s
         SET dias_disfrutados = c.disfrutados,
             dias_pendientes_inicial = c.dias_periodo - c.disfrutados,
             dias_pendientes_final = c.dias_periodo - c.disfrutados - c.dias_a_disfrutar
         FROM calc c
         WHERE s.id = c.id AND (s.dias_disfrutados, s.dias_pendientes_inicial, s.dias_pendientes_final)
           IS DISTINCT FROM (c.disfrutados, c.dias_periodo - c.disfrutados, c.dias_periodo - c.disfrutados - c.dias_a_disfrutar)`,
        [loteId],
      );
      await cliente.query(
        `INSERT INTO vacaciones_historico_lotes (lote_importacion, snapshots_pendientes) VALUES ($1::uuid, FALSE)
         ON CONFLICT (lote_importacion) DO UPDATE SET snapshots_pendientes = FALSE, fecha_actualizacion = NOW()`,
        [loteId],
      );
      await cliente.query("COMMIT");
      transaccion = false;
      return r.rowCount;
    } catch (error) {
      if (transaccion) await cliente.query("ROLLBACK").catch((e) => { errorLiberar = e; });
      throw error;
    } finally {
      cliente.release(errorLiberar);
      liberarCupo();
    }
  },

  /** Lotes con el paso de snapshots pendiente (uno dado, o todos): ids. */
  async lotesConSnapshotsPendientes(loteId = null) {
    const r = await grupo.query(
      "SELECT lote_importacion FROM vacaciones_historico_lotes WHERE snapshots_pendientes AND ($1::uuid IS NULL OR lote_importacion = $1::uuid) ORDER BY fecha_creacion",
      [loteId],
    );
    return r.rows.map((x) => x.lote_importacion);
  },

  /** Consulta ligera para el aviso persistente de la pantalla: quincenas por reintentar y lotes con snapshots pendientes. */
  async pendientes() {
    const q = await grupo.query("SELECT COUNT(*)::int AS n FROM vacaciones_historico_quincenas WHERE estado <> ALL($1::text[])", [["cerrada", "omitida"]]);
    const s = await grupo.query("SELECT COUNT(*)::int AS n FROM vacaciones_historico_lotes WHERE snapshots_pendientes");
    return { quincenas: q.rows[0].n, snapshots: s.rows[0].n };
  },

  /** Quincenas cerradas que tocan unos segmentos ya guardados (lote o anulación). */
  async quincenasDeSegmentos(segmentos) {
    return quincenasAfectadas(grupo, segmentos, await analisisDesde(grupo));
  },

  /** Segmentos aprobados de un lote (para el reproceso de quincenas). */
  async segmentosDeLote(loteId) {
    const r = await grupo.query(
      `SELECT empleado_id, to_char(fecha_inicial, 'YYYY-MM-DD') AS inicio, to_char(fecha_final, 'YYYY-MM-DD') AS fin
       FROM solicitudes_vacaciones WHERE lote_importacion = $1 AND origen = 'historico' AND estatus = 'aprobado'`,
      [loteId],
    );
    return r.rows;
  },

  /**
   * Anula un lote: las filas origen='historico' aprobadas de ese lote pasan a 'rechazado' (conservan su rastro; dejan de
   * restar saldo y de contar para el motor, y su rango puede volver a cargarse). Nunca toca solicitudes reales.
   */
  async anularLote(loteId, { auditar } = {}) {
    const liberarCupo = tomarCupoImportacion();
    let cliente;
    try {
      cliente = await grupo.connect();
    } catch (e) {
      liberarCupo();
      throw e;
    }
    let transaccion = false;
    let errorLiberar;
    try {
      await cliente.query("BEGIN");
      transaccion = true;
      await tomarCandadoVacacionesHistorico(cliente);
      const emps = await cliente.query(
        "SELECT DISTINCT empleado_id FROM solicitudes_vacaciones WHERE lote_importacion = $1 AND origen = 'historico' AND estatus = 'aprobado' ORDER BY empleado_id",
        [loteId],
      );
      for (const { empleado_id: id } of emps.rows) {
        try {
          await cliente.query("SELECT pg_advisory_xact_lock($1::int, $2::int)", [ESPACIO_BLOQUEO_EMPLEADO, id]);
        } catch (e) {
          if (e && e.code === "55P03") throw new ErrorHistorico(409, MENSAJE_EMPLEADO_OCUPADO);
          throw e;
        }
      }
      const r = await cliente.query(
        `UPDATE solicitudes_vacaciones
         SET estatus = 'rechazado', motivo_rechazo = $2
         WHERE lote_importacion = $1 AND origen = 'historico' AND estatus = 'aprobado'
         RETURNING id, empleado_id, to_char(fecha_inicial, 'YYYY-MM-DD') AS inicio, to_char(fecha_final, 'YYYY-MM-DD') AS fin, dias_a_disfrutar`,
        [loteId, MOTIVO_ANULACION],
      );
      // Las quincenas cerradas que esas filas tocaban quedan pendientes de reprocesar (reintentable aunque no haya filas)
      const desde = await analisisDesde(cliente);
      await registrarQuincenas(cliente, loteId, await quincenasAfectadas(cliente, r.rows.map((x) => ({ empleado_id: x.empleado_id, inicio: x.inicio, fin: x.fin })), desde));
      if (auditar) await auditar(cliente, r.rows);
      await cliente.query("COMMIT");
      transaccion = false;
      return r.rows;
    } catch (error) {
      if (transaccion) await cliente.query("ROLLBACK").catch((e) => { errorLiberar = e; });
      throw error;
    } finally {
      cliente.release(errorLiberar);
      liberarCupo();
    }
  },

  // expuestos para pruebas y el controlador
  segmentosDelPlan, filaPublica, huellaValida, partirPorAnio,
};

module.exports = HistoricoModel;
