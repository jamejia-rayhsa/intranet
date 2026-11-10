// Lógica PURA de "Importar histórico de vacaciones" (sin BD): validación de filas, huella de vista previa, partición por año
// natural y planificación (qué se crea, qué se omite y por qué, con saldos). La vista previa y la aplicación usan LA MISMA
// función `planificar` con el estado leído de la BD, así lo que se ve es lo que se escribe. Todos los mensajes son propios y
// en español (nunca texto de PostgreSQL) y NINGUNO lleva nómina ni CURP: la auditoría solo recibe conteos e ids.
const crypto = require("crypto");
const { esFechaValida, validarRango, listarDiasHabiles, anioDeFecha, aNumeroDia, deNumeroDia } = require("./diasHabiles");
const { problemaNominaTexto } = require("./importarEmpleados");

// La vista previa recibe el archivo completo (read-only; la ruta admite 1 MB de JSON) y la aplicación llega en lotes
// de ≤ 100 filas del front (tope duro 200 por petición).
const MAX_FILAS_VERIFICAR = 1000;
const MAX_FILAS_APLICAR = 200;
const MAX_OBSERVACIONES = 500;
const MAX_NOMINA = 50;
const AUTORIZA_NOMBRE = "Importación histórica";
const MOTIVO_REAPERTURA = "Importación de histórico de vacaciones";
const MAX_SEGMENTOS_DETALLE = 4;
// Alcance de la carga (decisión 2026-11-10: histórico desde 2025): una fila anterior es error aunque el calendario de ese año esté cargado
const FECHA_MINIMA = "2025-01-01";

const CURP_RE = /^[A-ZÑ0-9]{18}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PRECISION = "celda numérica de 16 o más dígitos: Excel perdió la precisión; guarda la columna como Texto";

const esObjeto = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

function textoSeguro(valor) {
  if (valor === undefined || valor === null) return "";
  if (typeof valor === "string") return valor.trim();
  if (typeof valor === "number" && Number.isFinite(valor)) return String(valor);
  return null;
}

// Minúsculas sin ceros a la izquierda ("0123" y "123" son la misma nómina para Excel); null si queda vacía.
const sinCeros = (n) => {
  const s = String(n).trim().toLowerCase().replace(/^0+/, "");
  return s === "" ? null : s;
};

const esUuid = (x) => typeof x === "string" && UUID_RE.test(x);

/**
 * Normaliza y valida UNA fila cruda. Devuelve { fila: { fila, numero_nomina, curp, fecha_inicial, fecha_final, observaciones } } o { error }.
 * El identificador (nómina o CURP, al menos uno) es obligatorio; un identificador inválido rechaza la fila (nunca se degrada
 * a "vacío": se cargaría a otra persona o a ninguna). Las fechas llegan ya normalizadas AAAA-MM-DD desde el navegador.
 */
function prepararFilaHistorico(cruda) {
  if (!esObjeto(cruda)) return { error: "La fila no tiene el formato esperado" };
  const numero = Number.isInteger(cruda._fila) && cruda._fila > 0 ? cruda._fila : null;

  const perdioPrecision = new Set(Array.isArray(cruda._precision) ? cruda._precision.filter((k) => typeof k === "string") : []);
  const crudaCurp = textoSeguro(cruda.curp);
  if (crudaCurp === null || crudaCurp.includes("\u0000")) return { error: "CURP inválida: no se puede identificar al empleado" };
  let curp = "";
  if (crudaCurp) {
    curp = crudaCurp.replace(/\s/g, "").toUpperCase();
    if (perdioPrecision.has("curp") || !CURP_RE.test(curp)) return { error: "CURP inválida: no se puede identificar al empleado" };
  }
  const crudaNomina = textoSeguro(cruda.numero_nomina);
  if (crudaNomina === null) return { error: "Número de nómina tiene un valor no válido" };
  if (crudaNomina.includes("\u0000")) return { error: "Número de nómina contiene caracteres no permitidos" };
  if (perdioPrecision.has("numero_nomina")) return { error: `Número de nómina: ${PRECISION}` };
  const nomina = /^\d+\.0+$/.test(crudaNomina) ? crudaNomina.replace(/\.0+$/, "") : crudaNomina;
  if (nomina.length > MAX_NOMINA) return { error: `Número de nómina excede ${MAX_NOMINA} caracteres (tiene ${nomina.length})` };
  const problema = problemaNominaTexto(nomina);
  if (problema) return { error: `Número de nómina inválido: ${problema}` };
  if (!curp && !nomina) return { error: "Falta el identificador del empleado: número de nómina o CURP" };

  const inicio = textoSeguro(cruda.fecha_inicial);
  const fin = textoSeguro(cruda.fecha_final);
  if (inicio === null || fin === null) return { error: "Las fechas tienen un valor no válido" };
  if (!inicio) return { error: "Falta la fecha inicial" };
  if (!fin) return { error: "Falta la fecha final" };
  // Una fecha DD/MM ambigua o inválida ya la rechazó el navegador; aquí se exige AAAA-MM-DD real
  if (!esFechaValida(inicio) || !esFechaValida(fin)) return { error: "Las fechas deben ser válidas con formato AAAA-MM-DD" };
  const rango = validarRango(inicio, fin);
  if (!rango.ok) return { error: rango.mensaje };

  if (inicio < FECHA_MINIMA) return { error: `La fecha inicial es anterior al ${FECHA_MINIMA}: esta importación solo carga el histórico desde 2025` };

  // Columna opcional "Días" (hábiles según el archivo): solo se compara con el cálculo del servidor (advertencia si difiere)
  const crudaDias = textoSeguro(cruda.dias);
  if (crudaDias === null || crudaDias.includes("\u0000")) return { error: "Días tiene un valor no válido" };
  let dias = null;
  if (crudaDias) {
    const limpio = /^\d+\.0+$/.test(crudaDias) ? crudaDias.replace(/\.0+$/, "") : crudaDias;
    if (!/^\d{1,3}$/.test(limpio) || Number(limpio) > 366) return { error: "Días debe ser un número entero entre 0 y 366" };
    dias = Number(limpio);
  }

  const obs = textoSeguro(cruda.observaciones);
  if (obs === null || obs.includes("\u0000")) return { error: "Observaciones contiene un valor no válido" };
  if (obs.length > MAX_OBSERVACIONES) return { error: `Observaciones excede ${MAX_OBSERVACIONES} caracteres (tiene ${obs.length})` };

  return { fila: { fila: numero, numero_nomina: nomina, curp, fecha_inicial: inicio, fecha_final: fin, dias, observaciones: obs } };
}

/**
 * Prepara todas las filas de la petición. { error } = 400 de la petición (no es arreglo, vacío, sobre el tope); si no,
 * { filas: [{ indice, numero, fila?, error?, huella }] } en el mismo orden. El traslape entre filas del archivo NO se
 * decide aquí (necesita las fechas de la BD): lo decide `planificar`.
 */
function prepararFilasHistorico(filasCrudas, max) {
  if (!Array.isArray(filasCrudas) || filasCrudas.length === 0) return { error: "No se recibieron filas para importar" };
  if (filasCrudas.length > max) return { error: `Máximo ${max} filas por petición (se recibieron ${filasCrudas.length})` };
  const filas = filasCrudas.map((cruda, indice) => {
    const r = prepararFilaHistorico(cruda);
    const numero = esObjeto(cruda) && Number.isInteger(cruda._fila) && cruda._fila > 0 ? cruda._fila : indice + 2;
    const huella = esObjeto(cruda) && typeof cruda._huella === "string" ? cruda._huella : "";
    if (r.error) return { indice, numero, error: r.error, huella };
    r.fila.fila = numero;
    return { indice, numero, fila: r.fila, huella };
  });
  return { filas };
}

// ------------------------------------------------------------------------------------------------ huella de vista previa
// Prueba, firmada por el servidor (HMAC-SHA256 sin estado), de que cada fila pasó por la vista previa del MISMO usuario hace
// poco y dentro del MISMO lote. Mismo diseño que portal/backend/utils/huellaVistaPrevia.js (importar usuarios).
const VIGENCIA_MS = 30 * 60 * 1000;
const SECRETO_PROCESO = crypto.randomBytes(32);
const ETIQUETA = "importar-vacaciones-historico-v1";
// La clave se DERIVA con etiqueta propia (nunca se firma con el secreto crudo de GoTrue). Un secreto dedicado
// (VACACIONES_HISTORICO_HUELLA_SECRET) tiene prioridad; sin ninguno, el aleatorio del proceso (fail-closed entre réplicas).
const secreto = () =>
  crypto.createHmac("sha256", process.env.VACACIONES_HISTORICO_HUELLA_SECRET || process.env.SUPABASE_JWT_SECRET || SECRETO_PROCESO).update(ETIQUETA).digest();

const carga = (usuarioId, loteId, f) =>
  JSON.stringify([usuarioId, loteId, f.fila, f.numero_nomina, f.curp, f.fecha_inicial, f.fecha_final, f.dias === undefined || f.dias === null ? null : f.dias, f.observaciones]);
const firmar = (usuarioId, loteId, f, vence) => crypto.createHmac("sha256", secreto()).update(`${vence}|${carga(usuarioId, loteId, f)}`).digest("hex");

function crearHuella(usuarioId, loteId, fila, ahora = Date.now()) {
  const vence = ahora + VIGENCIA_MS;
  return `${vence}.${firmar(usuarioId, loteId, fila, vence)}`;
}

function huellaValida(usuarioId, loteId, fila, huella, ahora = Date.now()) {
  if (typeof huella !== "string" || huella.length > 120 || !esUuid(loteId)) return false;
  const [venceTexto, firma] = huella.split(".");
  const vence = Number(venceTexto);
  if (!Number.isSafeInteger(vence) || vence < ahora || typeof firma !== "string") return false;
  const esperada = Buffer.from(firmar(usuarioId, loteId, fila, vence), "hex");
  const recibida = Buffer.from(firma, "hex");
  return esperada.length === recibida.length && crypto.timingSafeEqual(esperada, recibida);
}

// ------------------------------------------------------------------------------------------------ fechas
/**
 * Parte un rango por año natural: [{ inicio, fin, periodo }]. El periodo de cada pedazo es SU año (decisión 2026-11-10).
 * Un rango dentro de un año devuelve un solo pedazo.
 */
function partirPorAnio(inicio, fin) {
  const piezas = [];
  let desde = inicio;
  while (desde <= fin) {
    const anio = anioDeFecha(desde);
    const finAnio = `${String(anio).padStart(4, "0")}-12-31`;
    const hasta = fin < finAnio ? fin : finAnio;
    piezas.push({ inicio: desde, fin: hasta, periodo: anio });
    desde = deNumeroDia(aNumeroDia(hasta) + 1);
  }
  return piezas;
}

const traslapan = (a, b) => a.inicio <= b.fin && a.fin >= b.inicio;
const diaMes = (t) => `${t.slice(8, 10)}/${t.slice(5, 7)}/${t.slice(0, 4)}`;

// Antigüedad del periodo como la calcula el sistema (solicitudVacaciones.model.js calcularSaldo): año del periodo menos año de ingreso, mínimo 1;
// 0 si no hay fecha de ingreso (los días del periodo salen de la tabla con ese valor).
function antiguedadDelPeriodo(fechaIngreso, periodo) {
  const anio = fechaIngreso ? anioDeFecha(String(fechaIngreso).slice(0, 10)) : null;
  if (anio === null) return 0;
  return Math.max(1, periodo - anio);
}

/**
 * Decide qué hace cada fila. `ctx` (todo leído de la BD por el modelo):
 *   hoy               'AAAA-MM-DD' (America/Mexico_City)
 *   empleadoDelUsuario id del empleado del usuario que importa (o null): no se importa lo propio
 *   porNomina / porCurp / porNominaSC   Map clave minúscula -> [empleado]; empleado = { id, nombre, fecha_ingreso, fecha_baja, estatus }
 *   existentes        Map empleadoId -> [{ id, inicio, fin, origen, estatus }] pendientes y aprobadas que tocan el rango del archivo
 *   noHabiles         Set de fechas oficiales/otorgadas activas
 *   actividades       Map fecha -> nombre (Día Actividad Empresa)
 *   aniosConOficiales Set de años con al menos un festivo oficial activo
 *   disfrutadosBase   Map `${empleadoId}:${periodo}` -> días aprobados del periodo (lo que ya hay en la BD)
 *   diasDelPeriodo    (antigüedad) => días de vacaciones de la tabla
 * Devuelve un resultado por fila, en el mismo orden: { numero, estado: 'crear'|'omitir'|'error', motivo?, empleado_id?,
 * empleado_nombre?, segmentos, avisos, futura, saldo_negativo }.
 */
function planificar(filas, ctx) {
  const aceptados = new Map(); // empleadoId -> [{ inicio, fin, numero }] de filas ya aceptadas de ESTE archivo/lote
  const resultados = [];

  for (const entrada of filas) {
    const base = { numero: entrada.numero, estado: "error", segmentos: [], avisos: [], futura: false, saldo_negativo: false };
    if (!entrada.fila) { resultados.push({ ...base, motivo: entrada.error }); continue; }
    const f = entrada.fila;
    const falla = (motivo, extra = {}) => resultados.push({ ...base, ...extra, motivo });

    // 1. Empleado: nómina y CURP (una basta; si vienen las dos deben apuntar al MISMO empleado)
    const nominaL = f.numero_nomina ? f.numero_nomina.toLowerCase() : null;
    const curpL = f.curp ? f.curp.toLowerCase() : null;
    const candN = nominaL ? ctx.porNomina.get(nominaL) || [] : [];
    const candC = curpL ? ctx.porCurp.get(curpL) || [] : [];
    if (candN.length > 1) { falla(`El número de nómina coincide con ${candN.length} empleados; resuelve el duplicado antes de importar`); continue; }
    if (candC.length > 1) { falla(`La CURP coincide con ${candC.length} empleados; resuelve el duplicado antes de importar`); continue; }
    if (nominaL && candN.length === 0) {
      const sc = sinCeros(nominaL);
      if (sc && (ctx.porNominaSC.get(sc) || []).length) {
        falla("Posible duplicado: el número de nómina coincide con el de un empleado ignorando los ceros a la izquierda; corrígelo en el archivo");
        continue;
      }
    }
    const porN = candN[0] || null;
    const porC = candC[0] || null;
    if (nominaL && !porN && !porC) { falla("No se encontró un empleado con ese número de nómina"); continue; }
    if (!nominaL && curpL && !porC) { falla("No se encontró un empleado con esa CURP"); continue; }
    if (nominaL && !porN) { falla("No se encontró un empleado con ese número de nómina"); continue; }
    if (curpL && !porC) { falla("No se encontró un empleado con esa CURP"); continue; }
    if (porN && porC && porN.id !== porC.id) { falla("Conflicto: la nómina y la CURP corresponden a empleados distintos; no se cargó nada"); continue; }
    const emp = porN || porC;
    const ident = { empleado_id: emp.id, empleado_nombre: emp.nombre };
    const avisos = [];

    if (ctx.empleadoDelUsuario && emp.id === ctx.empleadoDelUsuario) {
      falla("No se puede cargar el histórico de vacaciones propio: pide a otra persona de RH que lo cargue", ident);
      continue;
    }

    // 2. Vigencia del empleado (el de baja se permite DENTRO de su vigencia)
    if (emp.fecha_ingreso) {
      if (f.fecha_inicial < emp.fecha_ingreso) { falla(`La fecha inicial es anterior a la fecha de ingreso del empleado (${diaMes(emp.fecha_ingreso)})`, ident); continue; }
    } else {
      avisos.push("el empleado no tiene fecha de ingreso: no se pudo comprobar que las vacaciones sean posteriores a su ingreso y la antigüedad del periodo queda en 0");
    }
    if (emp.fecha_baja) {
      if (f.fecha_final > emp.fecha_baja) { falla(`La fecha final es posterior a la fecha de baja del empleado (${diaMes(emp.fecha_baja)})`, ident); continue; }
    } else if (emp.estatus === "baja") {
      avisos.push("el empleado está dado de baja sin fecha de baja: no se pudo comprobar la vigencia");
    }

    // 3. Partir por año natural y evaluar cada pedazo
    const piezas = partirPorAnio(f.fecha_inicial, f.fecha_final);
    const existentes = ctx.existentes.get(emp.id) || [];
    const previos = aceptados.get(emp.id) || [];
    const segmentos = [];
    let motivoError = null;
    for (const pz of piezas) {
      if (!ctx.aniosConOficiales.has(pz.periodo)) {
        motivoError = `El calendario laboral no tiene festivos oficiales de ${pz.periodo}: cárgalos en Calendario antes de importar`;
        break;
      }
      const iguales = existentes.find((x) => x.origen === "historico" && x.estatus === "aprobado" && x.inicio === pz.inicio && x.fin === pz.fin);
      const choque = iguales ? null : existentes.find((x) => traslapan(x, pz));
      if (choque) { motivoError = "Se traslapa con una solicitud de vacaciones existente (pendiente o aprobada) del empleado"; break; }
      const previo = previos.find((x) => traslapan(x, pz));
      if (previo) { motivoError = `Se traslapa con la fila ${previo.numero} del archivo (mismo empleado)`; break; }
      const habiles = listarDiasHabiles(pz.inicio, pz.fin, ctx.noHabiles);
      const estado = iguales ? "sin_cambios" : habiles.length === 0 ? "sin_habiles" : "crear";
      for (const dia of habiles) if (ctx.actividades.has(dia)) { avisos.push(`el ${diaMes(dia)} es Día Actividad Empresa (${ctx.actividades.get(dia)}): se carga igual porque es histórico`); }
      const antiguedad = antiguedadDelPeriodo(emp.fecha_ingreso, pz.periodo);
      segmentos.push({
        inicio: pz.inicio, fin: pz.fin, periodo: pz.periodo, antiguedad, dias_periodo: ctx.diasDelPeriodo(antiguedad), dias: habiles.length,
        dias_disfrutados: 0, saldo_antes: null, saldo_despues: null, estado,
      });
    }
    if (motivoError) { falla(motivoError, ident); continue; }
    if (piezas.length > 1) avisos.push(`el rango cruza el cambio de año: se carga en ${piezas.length} registros, uno por año natural`);
    for (const s of segmentos) if (s.estado === "sin_habiles") avisos.push(`el tramo ${diaMes(s.inicio)} a ${diaMes(s.fin)} no tiene días hábiles (fin de semana, festivo o descanso): no se carga`);

    if (f.dias !== null && f.dias !== undefined) {
      const calculados = segmentos.reduce((t, s) => t + s.dias, 0);
      if (calculados !== f.dias) avisos.push(`el archivo dice ${f.dias} ${f.dias === 1 ? "día" : "días"} y el servidor calculó ${calculados} (festivos y descansos del Calendario): se usa el cálculo del servidor`);
    }
    const aCrear = segmentos.filter((s) => s.estado === "crear");
    const futura = f.fecha_final > ctx.hoy;
    if (futura) avisos.push(f.fecha_inicial > ctx.hoy ? "fecha futura: se carga como aprobada" : "el rango termina en una fecha futura: se carga como aprobado");
    let estado = null;
    if (aCrear.length) estado = "crear";
    else if (segmentos.some((s) => s.estado === "sin_cambios")) estado = "omitir";
    if (!estado) { falla("El rango no incluye ningún día hábil (lunes a viernes sin festivos ni descansos)", ident); continue; }

    if (aCrear.length) aceptados.set(emp.id, previos.concat(aCrear.map((s) => ({ inicio: s.inicio, fin: s.fin, numero: entrada.numero }))));
    resultados.push({ ...base, ...ident, estado, segmentos, avisos, futura, observaciones: f.observaciones });
  }

  // 4. Saldos en orden cronológico por empleado y periodo (incluye lo ya aprobado en la BD y las demás filas del lote)
  const porClave = new Map();
  for (const r of resultados) {
    if (r.estado !== "crear") continue;
    for (const s of r.segmentos) if (s.estado === "crear") {
      const k = `${r.empleado_id}:${s.periodo}`;
      if (!porClave.has(k)) porClave.set(k, []);
      porClave.get(k).push({ r, s });
    }
  }
  for (const [k, lista] of porClave) {
    lista.sort((a, b) => (a.s.inicio < b.s.inicio ? -1 : a.s.inicio > b.s.inicio ? 1 : 0));
    let acumulado = ctx.disfrutadosBase.get(k) || 0;
    for (const { r, s } of lista) {
      s.dias_disfrutados = acumulado;
      s.saldo_antes = s.dias_periodo - acumulado;
      s.saldo_despues = s.saldo_antes - s.dias;
      acumulado += s.dias;
      if (s.saldo_despues < 0) {
        r.saldo_negativo = true;
        r.avisos.push(`saldo negativo en ${s.periodo}: quedan ${s.saldo_despues} días (se carga igual)`);
      }
    }
  }
  return resultados;
}

/** Totales de un plan (solo conteos). `negativos` = empleados distintos con saldo negativo en algún periodo. */
function resumirPlan(resultados) {
  const r = { filas: resultados.length, crear: 0, omitir: 0, error: 0, registros: 0, dias: 0, futuras: 0, con_avisos: 0, empleados_saldo_negativo: 0 };
  const negativos = new Set();
  for (const x of resultados) {
    r[x.estado]++;
    if (x.avisos && x.avisos.length) r.con_avisos++;
    if (x.estado === "crear") {
      if (x.futura) r.futuras++;
      for (const s of x.segmentos) if (s.estado === "crear") { r.registros++; r.dias += s.dias; }
      if (x.saldo_negativo) negativos.add(x.empleado_id);
    }
  }
  r.empleados_saldo_negativo = negativos.size;
  return r;
}

module.exports = {
  MAX_FILAS_VERIFICAR, MAX_FILAS_APLICAR, MAX_OBSERVACIONES, FECHA_MINIMA, MAX_SEGMENTOS_DETALLE, AUTORIZA_NOMBRE, MOTIVO_REAPERTURA, VIGENCIA_MS,
  esUuid, sinCeros, prepararFilaHistorico, prepararFilasHistorico, crearHuella, huellaValida, partirPorAnio, antiguedadDelPeriodo,
  planificar, resumirPlan,
};
