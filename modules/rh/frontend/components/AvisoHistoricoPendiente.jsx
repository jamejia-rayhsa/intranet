import { useState, useEffect, useCallback } from 'react';
import { consultarPendientes, reprocesarQuincenasPendientes } from '../services/vacacionesHistorico.service';
import { resumirQuincenas, textoProgreso } from '../utils/importarVacacionesHistorico';

const estiloAviso = {
  padding: '0.75rem 1rem', margin: '0 0 1rem', borderRadius: '0.5rem', fontSize: '0.9rem', overflowWrap: 'anywhere',
  background: 'var(--color-advertencia-suave)', borderLeft: '4px solid var(--color-advertencia)', color: 'var(--color-texto)',
};

/**
 * Aviso PERSISTENTE (solo RH) en el listado de vacaciones: quincenas de asistencia o saldos que una importación de histórico dejó pendientes,
 * ocupados o ABIERTOS. Consulta ligera al cargar y tras cerrar el importador; el reintento corre por tandas con progreso y tolera 504/409/red.
 * `version` cambia cuando hay que volver a consultar.
 */
export default function AvisoHistoricoPendiente({ version }) {
  const [pendientes, setPendientes] = useState(null);
  const [estado, setEstado] = useState({ trabajando: false, progreso: null, error: '', resultado: null });

  const consultar = useCallback(async () => {
    try {
      setPendientes(await consultarPendientes());
    } catch {
      setPendientes(null); // el aviso es informativo: un fallo de la consulta no estorba al listado
    }
  }, []);
  useEffect(() => { consultar(); }, [consultar, version]);

  async function reintentar() {
    setEstado({ trabajando: true, progreso: null, error: '', resultado: null });
    try {
      const datos = await reprocesarQuincenasPendientes(null, (p) => setEstado((e) => ({ ...e, progreso: p })));
      setEstado({ trabajando: false, progreso: null, error: '', resultado: resumirQuincenas(datos.quincenas) });
    } catch (e) {
      setEstado({ trabajando: false, progreso: null, error: e.message, resultado: null });
    }
    await consultar();
  }

  const total = pendientes ? pendientes.quincenas + pendientes.snapshots : 0;
  if (!total && !estado.resultado && !estado.error) return null;
  return (
    <div role="note" style={estiloAviso}>
      {total > 0 && (
        <span>
          <strong>Quincenas pendientes de reproceso:</strong> hay {pendientes.quincenas} {pendientes.quincenas === 1 ? 'quincena' : 'quincenas'} de asistencia
          {pendientes.snapshots > 0 ? ` y ${pendientes.snapshots} ${pendientes.snapshots === 1 ? 'lote' : 'lotes'} con saldos por recalcular` : ''} que una importación de histórico dejó pendientes, ocupadas o abiertas.{' '}
          <button type="button" onClick={reintentar} disabled={estado.trabajando} style={{ cursor: 'pointer' }}>
            {estado.trabajando ? 'Reprocesando…' : 'Reintentar quincenas pendientes'}
          </button>
        </span>
      )}
      {estado.trabajando && <div role="status">{textoProgreso(estado.progreso)}</div>}
      {estado.resultado && !estado.trabajando && <div role="status">Resultado: {estado.resultado.cerradas} cerradas de nuevo, {estado.resultado.pendientes} siguen pendientes o abiertas (si una está abierta por RH, ciérrala en Periodos de asistencia).</div>}
      {estado.error && <div role="alert">{estado.error} Se puede reintentar: no se duplica nada.</div>}
    </div>
  );
}
