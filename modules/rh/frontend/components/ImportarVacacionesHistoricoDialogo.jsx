import { useRef, useState } from 'react';
import ImportadorArchivo from '../../../portal/frontend/components/ImportadorArchivo';
import { solicitar } from '../../../portal/frontend/utils/api';
import {
  COLUMNAS_HISTORICO, FILAS_EJEMPLO_HISTORICO, NOMBRE_PLANTILLA_HISTORICO, MAX_FILAS_HISTORICO, MAX_BYTES_ARCHIVO_HISTORICO,
  ETIQUETAS_RESULTADO_HISTORICO, AVISO_IMPORTACION_HISTORICO, ETIQUETAS_ESTADO_HISTORICO, TIPO_CHIP_ESTADO_HISTORICO, ETIQUETAS_QUINCENA,
  resumirVerificacion, detalleFilaVerificacion, rangoDeFila, textoBotonAplicar, filasParaServidor, huellasDeVerificacion,
  resumirQuincenas, sumarExtrasLote,
} from '../utils/importarVacacionesHistorico';

const chip = (tipo) => ({
  display: 'inline-block', padding: '0.15rem 0.55rem', borderRadius: '12px', fontSize: '0.75rem', fontWeight: 600,
  background: tipo === 'ok' ? 'var(--color-exito-suave)' : tipo === 'warn' ? 'var(--color-advertencia-suave)' : 'var(--color-error-suave)',
  color: 'var(--color-texto)',
  border: `1px solid ${tipo === 'ok' ? 'var(--color-exito)' : tipo === 'warn' ? 'var(--color-advertencia)' : 'var(--color-error)'}`,
});
const th = {
  fontSize: '0.75rem', fontWeight: 600, color: 'var(--color-texto)', textTransform: 'uppercase', letterSpacing: '0.04em',
  padding: '0.5rem 0.75rem', background: 'var(--color-fondo)', borderBottom: '2px solid var(--color-borde)', textAlign: 'left', whiteSpace: 'nowrap',
};
const td = { padding: '0.5rem 0.75rem', borderBottom: '1px solid var(--color-borde)', fontSize: '0.85rem', overflowWrap: 'anywhere' };
const nota = { padding: '0.6rem 0.9rem', background: 'var(--color-advertencia-suave)', borderLeft: '4px solid var(--color-advertencia)', color: 'var(--color-texto)', fontSize: '0.85rem', margin: '0 0 0.75rem', overflowWrap: 'anywhere' };

// Reproceso (o reintento) de quincenas: con lote_id = ese lote; sin él, lo pendiente de TODOS los lotes
async function reprocesarQuincenas(loteId) {
  const resp = await solicitar('/vacaciones/historico/quincenas', { method: 'POST', body: JSON.stringify(loteId ? { lote_id: loteId } : {}) });
  if (!resp || !resp.exito) throw new Error((resp && resp.mensaje) || 'Error al reprocesar las quincenas');
  return resp.datos.quincenas;
}
// El paso final no puede colgar el diálogo: pasado este tiempo se avisa y queda el botón de reintento (el servidor sigue y es idempotente)
const TIEMPO_MAXIMO_QUINCENAS_MS = 120000;
const conTiempo = (promesa, ms) => new Promise((resolver, rechazar) => {
  const t = setTimeout(() => rechazar(new Error('El reproceso de quincenas tarda más de lo esperado; puede seguir en el servidor. Usa "Reintentar quincenas pendientes" en unos minutos')), ms);
  promesa.then((v) => { clearTimeout(t); resolver(v); }, (e) => { clearTimeout(t); rechazar(e); });
});

const fmt = (t) => `${t.slice(8, 10)}/${t.slice(5, 7)}/${t.slice(0, 4)}`;

// Quincenas que una importación anterior dejó pendientes, ocupadas o abiertas: reintento sin importar nada
function BannerPendientes({ cuantas }) {
  const [estado, setEstado] = useState({ trabajando: false, quincenas: null, error: '' });
  async function reintentar() {
    setEstado({ trabajando: true, quincenas: null, error: '' });
    try {
      setEstado({ trabajando: false, quincenas: await conTiempo(reprocesarQuincenas(null), TIEMPO_MAXIMO_QUINCENAS_MS), error: '' });
    } catch (e) {
      setEstado({ trabajando: false, quincenas: null, error: e.message });
    }
  }
  const r = estado.quincenas ? resumirQuincenas(estado.quincenas) : null;
  return (
    <div role="note" style={nota}>
      Hay {cuantas} {cuantas === 1 ? 'quincena' : 'quincenas'} de asistencia que una importación anterior dejó pendientes, ocupadas o ABIERTAS.{' '}
      <button type="button" onClick={reintentar} disabled={estado.trabajando} style={{ cursor: 'pointer' }}>
        {estado.trabajando ? 'Reprocesando…' : 'Reintentar quincenas pendientes'}
      </button>
      {r && <div role="status">Resultado: {r.cerradas} cerradas de nuevo, {r.pendientes} siguen pendientes o abiertas.</div>}
      {estado.error && <div role="alert">{estado.error}</div>}
    </div>
  );
}

// Vista previa del servidor: una fila por fila del archivo (nada se ha cargado todavía).
function VistaVerificacion({ datos }) {
  const filas = Array.isArray(datos && datos.filas) ? datos.filas : [];
  const quincenas = Array.isArray(datos && datos.quincenas) ? datos.quincenas : [];
  const r = resumirVerificacion(filas);
  return (
    <div>
      <div role="status" style={{ display: 'flex', gap: '0.75rem', marginBottom: '0.75rem', flexWrap: 'wrap' }}>
        <span style={chip('ok')}>{r.crear} por cargar ({r.registros} registros, {r.dias} días)</span>
        <span style={chip(r.omitir ? 'warn' : 'ok')}>{r.omitir} ya cargadas</span>
        <span style={chip(r.error ? 'err' : 'ok')}>{r.error} con error</span>
        {r.futuras > 0 && <span style={chip('warn')}>{r.futuras} futuras</span>}
        {r.saldoNegativo > 0 && <span style={chip('warn')}>{datos.resumen ? datos.resumen.empleados_saldo_negativo : r.saldoNegativo} empleados con saldo negativo</span>}
      </div>
      {datos && datos.quincenas_pendientes > 0 && <BannerPendientes cuantas={datos.quincenas_pendientes} />}
      {quincenas.length > 0 && (
        <p role="note" style={nota}>
          Se reabrirán, recalcularán y volverán a cerrar {quincenas.length} {quincenas.length === 1 ? 'quincena cerrada' : 'quincenas cerradas'} de asistencia:{' '}
          {quincenas.map((q) => `${fmt(q.fecha_inicio)} – ${fmt(q.fecha_fin)}`).join('; ')}.
        </p>
      )}
      <p style={{ fontSize: '0.85rem', color: 'var(--color-texto)', margin: '0 0 0.5rem' }}>
        Vista previa del servidor: todavía no se cargó nada. Las filas con error no se cargarán; los datos del empleado son los actuales.
      </p>
      <div tabIndex={0} role="region" aria-label="Vista previa del histórico de vacaciones" style={{ maxHeight: '40vh', overflow: 'auto', borderRadius: '6px', border: '1px solid var(--color-borde)' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              <th style={th}>Fila</th>
              <th style={th}>Empleado</th>
              <th style={th}>Fechas</th>
              <th style={th}>Resultado</th>
              <th style={th}>Detalle</th>
            </tr>
          </thead>
          <tbody>
            {filas.map((f) => (
              <tr key={f.fila}>
                <td style={td}>{f.fila}</td>
                <td style={td}>{(f.empleado && f.empleado.nombre) || '—'}</td>
                <td style={td}>{rangoDeFila(f)}</td>
                <td style={td}><span style={chip(TIPO_CHIP_ESTADO_HISTORICO[f.estado] || 'err')}>{ETIQUETAS_ESTADO_HISTORICO[f.estado] || 'Error'}</span></td>
                <td style={{ ...td, minWidth: '14rem' }}>{detalleFilaVerificacion(f) || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function VistaExtra({ extra, loteId }) {
  const [quincenas, setQuincenas] = useState(extra.quincenas || []);
  const [error, setError] = useState(extra.error || '');
  const [trabajando, setTrabajando] = useState(false);
  async function reintentar() {
    setTrabajando(true);
    setError('');
    try {
      setQuincenas(await conTiempo(reprocesarQuincenas(loteId), TIEMPO_MAXIMO_QUINCENAS_MS));
    } catch (e) {
      setError(e.message);
    } finally {
      setTrabajando(false);
    }
  }
  const r = resumirQuincenas(quincenas);
  const boton = (r.pendientes > 0 || error) && (
    <button type="button" onClick={reintentar} disabled={trabajando} style={{ cursor: 'pointer', margin: '0.5rem 0' }}>
      {trabajando ? 'Reprocesando…' : 'Reintentar quincenas pendientes'}
    </button>
  );
  return (
    <div style={{ marginBottom: '1rem', fontSize: '0.875rem', color: 'var(--color-texto)', overflowWrap: 'anywhere' }}>
      {error && <p role="alert" style={{ ...nota, background: 'var(--color-error-suave)', borderLeftColor: 'var(--color-error)' }}>No se pudieron reprocesar las quincenas cerradas: {error}. Lo cargado quedó guardado y el reproceso se puede reintentar.</p>}
      {extra.dias > 0 && <p style={{ margin: '0 0 0.5rem' }}><strong>{extra.dias}</strong> días hábiles cargados{extra.futuras > 0 ? `, ${extra.futuras} filas con fechas futuras` : ''}{extra.negativos > 0 ? `, ${extra.negativos} empleados con saldo negativo` : ''}.</p>}
      {quincenas.length === 0 ? <p style={{ margin: 0 }}>Ninguna quincena cerrada de asistencia necesitó recalcularse.</p> : (
        <>
          <p role={r.pendientes ? 'alert' : undefined} style={{ margin: '0 0 0.25rem', fontWeight: 600 }}>
            Quincenas de asistencia: {r.cerradas} recalculadas y cerradas de nuevo{r.abiertas ? `, ${r.abiertas} ABIERTAS` : ''}{r.pendientes - r.abiertas > 0 ? `, ${r.pendientes - r.abiertas} sin tocar` : ''}.
          </p>
          <ul style={{ margin: 0, paddingLeft: '1.25rem' }}>
            {quincenas.map((q) => <li key={`${q.id}-${q.lote_id || ''}`}>{fmt(q.fecha_inicio)} – {fmt(q.fecha_fin)}: {ETIQUETAS_QUINCENA[q.resultado] || q.resultado}{q.detalle ? ` (${q.detalle})` : ''}</li>)}
          </ul>
        </>
      )}
      {boton}
    </div>
  );
}

/**
 * "Importar histórico de vacaciones" (RH: rh_admin y super_admin). Flujo: archivo -> vista previa del servidor (obligatoria, no escribe)
 * -> aplicar por lotes -> reproceso de las quincenas cerradas afectadas -> reporte por fila.
 */
export default function ImportarVacacionesHistoricoDialogo({ onCerrar, onImportado }) {
  // Huellas y lote de la vista previa: el servidor exige la huella de cada fila (atada al lote y al usuario) para aplicarla
  const huellas = useRef(new Map());
  const loteId = useRef(null);
  const extras = useRef(null);
  const verificar = {
    ejecutar: async (filas) => {
      const resp = await solicitar('/vacaciones/historico/verificar', { method: 'POST', body: JSON.stringify({ filas: filasParaServidor(filas) }) });
      if (!resp || !resp.exito) throw new Error((resp && resp.mensaje) || 'No se pudo verificar el archivo');
      huellas.current = huellasDeVerificacion(resp.datos);
      loteId.current = resp.datos.lote_id;
      extras.current = null;
      return resp.datos;
    },
    vista: (datos) => <VistaVerificacion datos={datos} />,
    puedeAplicar: (datos) => resumirVerificacion(datos && datos.filas).crear > 0,
    textoBoton: (datos) => textoBotonAplicar(resumirVerificacion(datos && datos.filas)),
  };
  return (
    <ImportadorArchivo
      titulo="Importar histórico de vacaciones"
      columnas={COLUMNAS_HISTORICO}
      filasEjemplo={FILAS_EJEMPLO_HISTORICO}
      nombreArchivo={NOMBRE_PLANTILLA_HISTORICO}
      maxFilas={MAX_FILAS_HISTORICO}
      maxBytesArchivo={MAX_BYTES_ARCHIVO_HISTORICO}
      etiquetasResultado={ETIQUETAS_RESULTADO_HISTORICO}
      aviso={AVISO_IMPORTACION_HISTORICO}
      verificar={verificar}
      onImportar={async (filas) => {
        const resp = await solicitar('/vacaciones/historico/importar', {
          method: 'POST',
          body: JSON.stringify({ filas: filasParaServidor(filas, huellas.current), lote_id: loteId.current, confirmar: true }),
        });
        if (resp && resp.exito) extras.current = sumarExtrasLote(extras.current, resp.datos);
        return resp;
      }}
      textoAlTerminar="Recalculando quincenas cerradas de asistencia…"
      alTerminar={async () => {
        const quincenas = await conTiempo(reprocesarQuincenas(loteId.current), TIEMPO_MAXIMO_QUINCENAS_MS);
        const e = extras.current || { dias: 0, futuras: 0, empleados_saldo_negativo: [] };
        return { quincenas, dias: e.dias, futuras: e.futuras, negativos: e.empleados_saldo_negativo.length };
      }}
      vistaExtra={(extra) => <VistaExtra extra={extra} loteId={loteId.current} />}
      onExito={() => { if (onImportado) onImportado(); }}
      onCancelar={onCerrar}
    />
  );
}
