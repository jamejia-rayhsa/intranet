-- Importación del histórico de vacaciones: marca el origen de cada solicitud y siembra los festivos oficiales de 2025.
-- Idempotente: se puede re-ejecutar sin efectos secundarios y no toca datos existentes (sin backfill: toda fila previa
-- queda con origen 'solicitud').
-- Depende de: init.sql (solicitudes_vacaciones) y 009-calendario-laboral.sql (calendario_laboral).
-- Replicado en config/database/init.sql y cableado en docker-compose.supabase.yml (supabase-db-init).

-- a) Origen de la solicitud y lote de importación (para anular un lote completo sin tocar solicitudes reales)
ALTER TABLE solicitudes_vacaciones
  ADD COLUMN IF NOT EXISTS origen VARCHAR(12) NOT NULL DEFAULT 'solicitud';
ALTER TABLE solicitudes_vacaciones
  ADD COLUMN IF NOT EXISTS lote_importacion UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'solicitudes_vacaciones_origen_check' AND conrelid = 'solicitudes_vacaciones'::regclass
  ) THEN
    ALTER TABLE solicitudes_vacaciones
      ADD CONSTRAINT solicitudes_vacaciones_origen_check CHECK (origen IN ('solicitud', 'historico'));
  END IF;
END $$;

-- Idempotencia: el mismo empleado y rango no se carga dos veces como histórico aprobado. Una fila histórica anulada
-- (estatus 'rechazado') sale del índice: se puede volver a cargar el rango corregido.
CREATE UNIQUE INDEX IF NOT EXISTS uq_sol_vac_historico
  ON solicitudes_vacaciones(empleado_id, fecha_inicial, fecha_final)
  WHERE origen = 'historico' AND estatus = 'aprobado';
CREATE INDEX IF NOT EXISTS idx_sol_vac_lote_importacion
  ON solicitudes_vacaciones(lote_importacion) WHERE lote_importacion IS NOT NULL;

-- b) Festivos oficiales de ley de México 2025 (1 ene, 1.er lunes de feb, 3.er lunes de mar, 1 may, 16 sep, 3.er lunes
--    de nov, 25 dic). Mismo criterio que la 009: solo se siembran si el año NO tiene NINGÚN festivo 'oficial'. Mientras quede
--    al menos uno, lo que RH editó o borró no reaparece al relanzar db-init, y ON CONFLICT DO NOTHING nunca pisa una fila
--    existente. OJO: si RH borra o mueve de año TODOS los oficiales de 2025, el siguiente db-init los vuelve a sembrar.
--    Los descansos otorgados por la empresa en 2025 (tipo 'otorgado') NO se siembran: los carga RH desde la pantalla de
--    Calendario antes de importar el histórico.
INSERT INTO calendario_laboral (fecha, tipo, nombre)
SELECT v.fecha::date, v.tipo, v.nombre
FROM (VALUES
  ('2025-01-01', 'oficial', 'Año Nuevo'),
  ('2025-02-03', 'oficial', 'Día de la Constitución'),
  ('2025-03-17', 'oficial', 'Natalicio de Benito Juárez'),
  ('2025-05-01', 'oficial', 'Día del Trabajo'),
  ('2025-09-16', 'oficial', 'Día de la Independencia'),
  ('2025-11-17', 'oficial', 'Día de la Revolución Mexicana'),
  ('2025-12-25', 'oficial', 'Navidad')
) AS v(fecha, tipo, nombre)
WHERE NOT EXISTS (
  SELECT 1 FROM calendario_laboral
  WHERE tipo = 'oficial' AND fecha >= DATE '2025-01-01' AND fecha <= DATE '2025-12-31'
)
ON CONFLICT (fecha, tipo) DO NOTHING;

-- c) Estado persistente del reproceso de quincenas cerradas por lote: permite REINTENTAR (desde /quincenas o /anular) lo que quedó
--    pendiente, ocupado o fallido, aunque se cierre el diálogo o se corte la conexión. 'no_cerrar_previo' guarda el valor que tenía
--    asistencia_periodos.no_cerrar_automatico antes de que la importación reabriera la quincena, para restaurarlo al volver a cerrarla.
CREATE TABLE IF NOT EXISTS vacaciones_historico_quincenas (
  lote_importacion UUID NOT NULL,
  periodo_id INT NOT NULL REFERENCES asistencia_periodos(id) ON DELETE CASCADE,
  estado VARCHAR(20) NOT NULL DEFAULT 'pendiente',
  no_cerrar_previo BOOLEAN,
  intentos INT NOT NULL DEFAULT 0,
  detalle VARCHAR(100),
  fecha_creacion TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  fecha_actualizacion TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (lote_importacion, periodo_id),
  CONSTRAINT vac_hist_quincenas_estado_check CHECK (estado IN (
    'pendiente', 'reabriendo', 'reabierta', 'cerrada', 'ocupado', 'cerrada_sin_tocar',
    'abierta_recalculo', 'abierta_cierre', 'abierta_pendientes', 'omitida'))
);
CREATE INDEX IF NOT EXISTS idx_vac_hist_quincenas_periodo ON vacaciones_historico_quincenas(periodo_id);
CREATE INDEX IF NOT EXISTS idx_vac_hist_quincenas_pendientes ON vacaciones_historico_quincenas(estado) WHERE estado NOT IN ('cerrada', 'omitida');

-- RLS deny-all (decisión 2026-10-08), igual que 012/013/014
ALTER TABLE vacaciones_historico_quincenas ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON vacaciones_historico_quincenas FROM anon, authenticated;
  END IF;
END $$;

-- d) Estado por lote: 'snapshots_pendientes' = falta recalcular dias_pendientes_* del lote (paso final, reintentable sin conocer el lote).
CREATE TABLE IF NOT EXISTS vacaciones_historico_lotes (
  lote_importacion UUID PRIMARY KEY,
  snapshots_pendientes BOOLEAN NOT NULL DEFAULT TRUE,
  fecha_creacion TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  fecha_actualizacion TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_vac_hist_lotes_pendientes ON vacaciones_historico_lotes(lote_importacion) WHERE snapshots_pendientes;
ALTER TABLE vacaciones_historico_lotes ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON vacaciones_historico_lotes FROM anon, authenticated;
  END IF;
END $$;
