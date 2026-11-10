import { solicitar } from "../../../portal/frontend/utils/api";
import { reprocesarHastaTerminar } from "../utils/importarVacacionesHistorico";

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

// Consulta ligera: { quincenas, snapshots } pendientes de importaciones anteriores (aviso persistente)
export async function consultarPendientes() {
  const resp = await solicitar("/vacaciones/historico/pendientes");
  if (!resp || !resp.exito) throw new Error((resp && resp.mensaje) || "No se pudo consultar los pendientes");
  return resp.datos;
}

// Una tanda (el servidor procesa pocas quincenas por petición). Sin loteId: lo pendiente de TODOS los lotes.
async function unaTanda(loteId) {
  const resp = await solicitar("/vacaciones/historico/quincenas", { method: "POST", body: JSON.stringify(loteId ? { lote_id: loteId } : {}) });
  if (!resp || !resp.exito) throw new Error((resp && resp.mensaje) || "Error al reprocesar las quincenas");
  return resp.datos;
}

// Itera las tandas mostrando progreso y tolerando 504/409/red. Devuelve los datos de la última tanda.
export function reprocesarQuincenasPendientes(loteId, alProgreso) {
  return reprocesarHastaTerminar({ llamar: () => unaTanda(loteId), esperar, alProgreso });
}
