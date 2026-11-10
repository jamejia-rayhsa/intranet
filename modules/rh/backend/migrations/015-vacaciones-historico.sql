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
--    de nov, 25 dic). Mismo criterio que la 009: solo se siembran si el año NO tiene ningún festivo 'oficial' (un festivo
--    editado o borrado por RH no reaparece al relanzar db-init) y ON CONFLICT DO NOTHING nunca pisa una fila existente.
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
