// Lógica pura de la pantalla "Importar histórico de vacaciones" (sin imports: los tests evalúan el fuente). Todos los datos de
// ejemplo son ficticios.

export const MAX_FILAS_HISTORICO = 1000;
export const MAX_BYTES_ARCHIVO_HISTORICO = 1024 * 1024; // 1 MB
export const NOMBRE_PLANTILLA_HISTORICO = 'plantilla_vacaciones_historico.csv';

// El identificador del empleado es la nómina O la CURP (al menos una; si vienen las dos deben ser del mismo empleado): lo comprueba el servidor.
export const COLUMNAS_HISTORICO = [
  { clave: 'numero_nomina', etiqueta: 'Número de nómina', requerido: false, alias: ['nomina', 'No. nómina'] },
  { clave: 'curp', etiqueta: 'CURP', requerido: false },
  { clave: 'fecha_inicial', etiqueta: 'Fecha inicial', requerido: true, tipo: 'fecha', alias: ['inicio', 'desde'] },
  { clave: 'fecha_final', etiqueta: 'Fecha final', requerido: true, tipo: 'fecha', alias: ['fin', 'hasta'] },
  { clave: 'dias', etiqueta: 'Días', requerido: false, alias: ['dias habiles', 'días hábiles', 'dias disfrutados'] },
  { clave: 'observaciones', etiqueta: 'Observaciones', requerido: false, alias: ['comentarios', 'notas'] },
];

export const FILAS_EJEMPLO_HISTORICO = [
  { numero_nomina: '90001', curp: '', fecha_inicial: '2025-03-10', fecha_final: '2025-03-14', dias: '5', observaciones: 'EJEMPLO: borra esta fila' },
  { numero_nomina: '', curp: 'XXXX000101HDFXXX00', fecha_inicial: '2025-12-29', fecha_final: '2026-01-02', dias: '', observaciones: 'EJEMPLO: cruza el cambio de año' },
];

export const ETIQUETAS_RESULTADO_HISTORICO = {
  insertados: 'Registros cargados',
  duplicados: 'Ya cargadas (sin cambios)',
  contrasteAlto: true,
  interrupcion: 'Vuelve a importar el mismo archivo: lo ya cargado se omite (mismo empleado y fechas) y solo se cargan las filas que faltan.',
};

export const AVISO_IMPORTACION_HISTORICO =
  'Cada fila registra vacaciones YA APROBADAS (sin solicitud ni aviso al jefe). El servidor calcula los días hábiles (lunes a viernes, sin festivos oficiales ni descansos otorgados del Calendario) ' +
  'y descuenta el saldo del periodo = año natural; un rango que cruza el año se parte en dos registros. No cuenta contra el cupo del departamento. ' +
  'Si cambia días desde el 1 de septiembre de 2026, las quincenas ya cerradas de asistencia se reabren, se recalculan y se vuelven a cerrar. ' +
  'Antes de cargar un año, el Calendario debe tener sus descansos otorgados. Solo se carga el histórico desde el 1 de enero de 2025. ' +
  'La columna "Días" es opcional: si la llenas y no coincide con el cálculo del servidor, se avisa (siempre manda el servidor).';

export const ETIQUETAS_ESTADO_HISTORICO = { crear: 'Se cargará', omitir: 'Ya cargada', error: 'Error' };
export const TIPO_CHIP_ESTADO_HISTORICO = { crear: 'ok', omitir: 'warn', error: 'err' };

// Resumen de la vista previa a partir de las filas (no se fía de los contadores del servidor)
export function resumirVerificacion(filas) {
  const r = { total: 0, crear: 0, omitir: 0, error: 0, registros: 0, dias: 0, futuras: 0, saldoNegativo: 0 };
  (Array.isArray(filas) ? filas : []).forEach((f) => {
    r.total++;
    if (f && (f.estado === 'crear' || f.estado === 'omitir')) r[f.estado]++;
    else r.error++;
    if (f && f.estado === 'crear') {
      if (f.futura) r.futuras++;
      if (f.saldo_negativo) r.saldoNegativo++;
      (Array.isArray(f.segmentos) ? f.segmentos : []).forEach((s) => { if (s.estado === 'crear') { r.registros++; r.dias += Number(s.dias) || 0; } });
    }
  });
  return r;
}

const diaMes = (t) => (typeof t === 'string' && t.length === 10 ? `${t.slice(8, 10)}/${t.slice(5, 7)}/${t.slice(0, 4)}` : '—');

// Detalle de una fila: motivo, o los tramos por año con su saldo, más los avisos
export function detalleFilaVerificacion(f) {
  const partes = [];
  if (f.motivo) partes.push(f.motivo);
  else {
    (Array.isArray(f.segmentos) ? f.segmentos : []).forEach((s) => {
      if (s.estado === 'crear') partes.push(`${s.periodo}: ${s.dias} ${s.dias === 1 ? 'día' : 'días'} (saldo ${s.saldo_antes} → ${s.saldo_despues})`);
      else if (s.estado === 'sin_cambios') partes.push(`${s.periodo}: ya cargado`);
    });
  }
  if (f.futura && f.estado === 'crear') partes.push('FUTURA');
  (Array.isArray(f.avisos) ? f.avisos : []).forEach((a) => partes.push(`Aviso: ${a}`));
  return partes.join(' · ');
}

export function rangoDeFila(f) {
  const seg = Array.isArray(f.segmentos) ? f.segmentos : [];
  if (!seg.length) return '—';
  return `${diaMes(seg[0].inicio)} – ${diaMes(seg[seg.length - 1].fin)}`;
}

export function textoBotonAplicar(resumen) {
  if (!resumen || resumen.crear === 0) return 'No hay vacaciones por cargar';
  return `Cargar ${resumen.registros} ${resumen.registros === 1 ? 'registro' : 'registros'} (${resumen.dias} días)`;
}

// Cuerpo de la vista previa y de la aplicación: solo las claves de las columnas (sin campos internos como __errores). `huellas`
// (Map fila -> huella de la vista previa del servidor) se adjunta como `_huella`: el servidor la exige para aplicar la fila.
export function filasParaServidor(filas, huellas) {
  const claves = COLUMNAS_HISTORICO.map((c) => c.clave);
  return (Array.isArray(filas) ? filas : []).map((f) => {
    const limpia = { _fila: f._fila };
    claves.forEach((k) => { if (f[k] !== undefined && f[k] !== '') limpia[k] = f[k]; });
    if (Array.isArray(f._precision) && f._precision.length) limpia._precision = f._precision;
    const h = huellas && typeof huellas.get === 'function' ? huellas.get(f._fila) : undefined;
    if (typeof h === 'string' && h) limpia._huella = h;
    return limpia;
  });
}

export function huellasDeVerificacion(datos) {
  const mapa = new Map();
  (datos && Array.isArray(datos.filas) ? datos.filas : []).forEach((f) => { if (f && typeof f.huella === 'string' && f.huella) mapa.set(f.fila, f.huella); });
  return mapa;
}

export const ETIQUETAS_QUINCENA = {
  pendiente: 'Pendiente de reprocesar',
  reabriendo: 'Quedó a medias (se estaba reabriendo)',
  reabierta: 'ABIERTA: falta volver a cerrarla',
  cerrada: 'Recalculada y cerrada de nuevo',
  ocupado: 'Sin tocar (sigue cerrada): el motor estaba ocupado; usa "Reintentar quincenas pendientes"',
  cerrada_sin_tocar: 'Sin tocar (sigue cerrada): falló la reapertura',
  abierta_recalculo: 'QUEDA ABIERTA: falló el recálculo; revísala en Periodos y ciérrala',
  abierta_cierre: 'QUEDA ABIERTA: no se pudo volver a cerrar; ciérrala en Periodos',
  abierta_pendientes: 'QUEDA ABIERTA: quedaron días pendientes de calificar; ciérrala en Periodos cuando se resuelvan',
  omitida: 'Omitida: ya no estaba cerrada',
};

// Resumen del paso de quincenas: { total, cerradas, abiertas, sinTocar, pendientes }. `pendientes` = lo que se puede REINTENTAR
// (todo menos cerrada y omitida): el botón de reintento aparece cuando es > 0.
export function resumirQuincenas(quincenas) {
  const r = { total: 0, cerradas: 0, abiertas: 0, sinTocar: 0, pendientes: 0 };
  (Array.isArray(quincenas) ? quincenas : []).forEach((q) => {
    r.total++;
    const e = q.resultado;
    if (e === 'cerrada') r.cerradas++;
    else if (e === 'omitida') r.sinTocar++;
    else {
      r.pendientes++;
      if (typeof e === 'string' && (e.indexOf('abierta_') === 0 || e === 'reabierta' || e === 'reabriendo')) r.abiertas++;
      else r.sinTocar++;
    }
  });
  return r;
}

// Une los extras que devuelve cada lote (empleados con saldo negativo, filas futuras, días) para el reporte final
export function sumarExtrasLote(acumulado, datos) {
  const a = acumulado || { dias: 0, futuras: 0, empleados_saldo_negativo: [] };
  const d = datos || {};
  const vistos = new Set(a.empleados_saldo_negativo);
  (Array.isArray(d.empleados_saldo_negativo) ? d.empleados_saldo_negativo : []).forEach((id) => vistos.add(id));
  return { dias: a.dias + (Number(d.dias) || 0), futuras: a.futuras + (Number(d.futuras) || 0), empleados_saldo_negativo: Array.from(vistos) };
}

// ---------------------------------------------------------------- reproceso de quincenas por tandas (cada petición procesa unas pocas)
export const ESPERA_TRANSITORIO_MS = 5000;
export const MAX_FALLOS_SEGUIDOS = 4;
export const MAX_ITERACIONES = 40;

// Fallos que NO significan que el reproceso falló: el servidor sigue (504/502/503 del proxy, 409 por reproceso en curso, red cortada, cuerpo HTML).
// Es seguro reintentar: el servidor usa estado persistido y no duplica nada.
export function esErrorTransitorio(e) {
  if (!e) return false;
  if (e.name === 'SyntaxError' || e.name === 'TypeError') return true;
  return e.status === 409 || e.status === 502 || e.status === 503 || e.status === 504;
}

// ¿La tanda avanzó? (alguna quincena se cerró en ESTA llamada). Sin avance no se insiste: lo pendiente pide acción (motor ocupado, quincena abierta por RH...).
export function huboAvance(datos) {
  return Boolean(datos && Array.isArray(datos.quincenas) && datos.quincenas.some((q) => q.actuada && q.resultado === 'cerrada'));
}

/**
 * Llama a `llamar()` (una tanda) hasta que no queden pendientes, no haya avance o se agoten las iteraciones, tolerando 504/409/red: espera y reintenta
 * (hasta MAX_FALLOS_SEGUIDOS seguidos). `alProgreso({ iteracion, pendientes, cerradas, esperando })`. Devuelve el último `datos` del servidor.
 */
export async function reprocesarHastaTerminar({ llamar, esperar, alProgreso, maxIteraciones }) {
  const tope = maxIteraciones || MAX_ITERACIONES;
  let fallos = 0;
  let ultimo = null;
  let cerradas = 0;
  for (let i = 1; i <= tope; i++) {
    let datos;
    try {
      datos = await llamar();
      fallos = 0;
    } catch (e) {
      fallos++;
      if (!esErrorTransitorio(e) || fallos > MAX_FALLOS_SEGUIDOS) throw e;
      if (alProgreso) alProgreso({ iteracion: i, esperando: true, pendientes: ultimo ? resumirQuincenas(ultimo.quincenas).pendientes : null, cerradas });
      await esperar(ESPERA_TRANSITORIO_MS);
      continue;
    }
    ultimo = datos;
    cerradas += (datos.quincenas || []).filter((q) => q.actuada && q.resultado === 'cerrada').length;
    if (alProgreso) alProgreso({ iteracion: i, esperando: false, pendientes: resumirQuincenas(datos.quincenas).pendientes, cerradas });
    if (!datos.pendientes || !huboAvance(datos)) break;
  }
  if (!ultimo) throw new Error('No se pudo reprocesar: el servidor no respondió');
  return ultimo;
}

export function textoProgreso(p) {
  if (!p) return 'Reprocesando…';
  if (p.esperando) return 'El servidor tarda en responder; esperando para reintentar (no se duplica nada)…';
  return `Reprocesando quincenas… ${p.cerradas} cerradas de nuevo, ${p.pendientes == null ? '?' : p.pendientes} pendientes`;
}
