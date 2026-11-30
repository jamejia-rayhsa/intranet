// Pruebas por lectura de archivos: la migración 015 existe, es idempotente, no pisa datos, siembra los 7 festivos oficiales de 2025 con la misma
// política que la 009, y está replicada en init.sql y cableada en docker-compose.supabase.yml. También: app.js da 1 MB a la ruta del histórico
// ANTES del parser global, y el candado 4801 está registrado. (El comportamiento real contra Postgres lo cubre scripts/vacaciones/verificar-historico.js.)
const fs = require("fs");
const path = require("path");

const RAIZ = path.resolve(__dirname, "../../../..");
const leer = (...p) => fs.readFileSync(path.join(RAIZ, ...p), "utf8");
const MIGRACION = leer("modules/rh/backend/migrations/015-vacaciones-historico.sql");
const INIT_COMPLETO = leer("config/database/init.sql");
const MARCA_INIT = "MÓDULO RH: histórico de vacaciones";
// Solo la sección de la 015 (es el final del archivo)
const INIT = INIT_COMPLETO.slice(INIT_COMPLETO.indexOf(MARCA_INIT));
const COMPOSE = leer("docker-compose.supabase.yml");
const APP = leer("modules/portal/backend/app.js");
const sinComentarios = (sql) => sql.split("\n").map((l) => l.replace(/--.*$/, "")).join(" ").replace(/\s+/g, " ").trim();

// Fechas por regla (LFT art. 74): 1.er lunes de febrero, 3.er lunes de marzo y 3.er lunes de noviembre
const nesimoLunes = (anio, mes, n) => {
  const dia1 = new Date(Date.UTC(anio, mes - 1, 1)).getUTCDay();
  return 1 + ((8 - dia1) % 7) + 7 * (n - 1);
};
const iso = (a, m, d) => `${a}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
const FESTIVOS_2025 = [iso(2025, 1, 1), iso(2025, 2, nesimoLunes(2025, 2, 1)), iso(2025, 3, nesimoLunes(2025, 3, 3)), iso(2025, 5, 1), iso(2025, 9, 16), iso(2025, 11, nesimoLunes(2025, 11, 3)), iso(2025, 12, 25)];

describe("migración 015: origen y lote", () => {
  it("init.sql tiene la sección de la 015 (con su origen documentado)", () => {
    expect(INIT_COMPLETO).toContain(MARCA_INIT);
    expect(INIT_COMPLETO).toContain("migrations/015-vacaciones-historico.sql");
  });
  it.each([["la migración", MIGRACION], ["init.sql", INIT]])("%s agrega origen, lote e índices de forma idempotente y sin backfill", (_n, sql) => {
    const s = sinComentarios(sql);
    expect(s).toMatch(/ADD COLUMN IF NOT EXISTS origen VARCHAR\(12\) NOT NULL DEFAULT 'solicitud'/);
    expect(s).toMatch(/ADD COLUMN IF NOT EXISTS lote_importacion UUID/);
    expect(s).toMatch(/CHECK \(origen IN \('solicitud', 'historico'\)\)/);
    expect(s).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS uq_sol_vac_historico ON solicitudes_vacaciones\(empleado_id, fecha_inicial, fecha_final\) WHERE origen = 'historico' AND estatus = 'aprobado'/);
    expect(s).toMatch(/CREATE INDEX IF NOT EXISTS idx_sol_vac_lote_importacion/);
    expect(s).not.toMatch(/UPDATE solicitudes_vacaciones/); // sin backfill
    expect(s).not.toMatch(/DROP |DELETE FROM|TRUNCATE/);
  });
  it("la restricción solo se crea si no existe (re-ejecutable)", () => {
    expect(MIGRACION).toMatch(/IF NOT EXISTS \(\s*SELECT 1 FROM pg_constraint\s*WHERE conname = 'solicitudes_vacaciones_origen_check'/);
  });
});

describe("migración 015: estado persistente de quincenas por lote (A-1)", () => {
  it.each([["la migración", MIGRACION], ["init.sql", INIT]])("%s crea vacaciones_historico_quincenas idempotente, con estados acotados y RLS deny-all", (_n, sql) => {
    const s = sinComentarios(sql);
    expect(s).toMatch(/CREATE TABLE IF NOT EXISTS vacaciones_historico_quincenas/);
    expect(s).toMatch(/PRIMARY KEY \(lote_importacion, periodo_id\)/);
    expect(s).toMatch(/periodo_id INT NOT NULL REFERENCES asistencia_periodos\(id\) ON DELETE CASCADE/);
    expect(s).toMatch(/no_cerrar_previo BOOLEAN/);
    for (const e of ["pendiente", "reabriendo", "reabierta", "cerrada", "ocupado", "cerrada_sin_tocar", "abierta_recalculo", "abierta_cierre", "abierta_pendientes", "omitida"]) expect(s).toContain(`'${e}'`);
    expect(s).toMatch(/ALTER TABLE vacaciones_historico_quincenas ENABLE ROW LEVEL SECURITY/);
    expect(s).toMatch(/REVOKE ALL ON vacaciones_historico_quincenas FROM anon, authenticated/);
  });
  it.each([["la migración", MIGRACION], ["init.sql", INIT]])("%s crea vacaciones_historico_lotes (snapshots pendientes por lote) con RLS deny-all", (_n, sql) => {
    const s = sinComentarios(sql);
    expect(s).toMatch(/CREATE TABLE IF NOT EXISTS vacaciones_historico_lotes \( lote_importacion UUID PRIMARY KEY, snapshots_pendientes BOOLEAN NOT NULL DEFAULT TRUE/);
    expect(s).toMatch(/ALTER TABLE vacaciones_historico_lotes ENABLE ROW LEVEL SECURITY/);
    expect(s).toMatch(/REVOKE ALL ON vacaciones_historico_lotes FROM anon, authenticated/);
  });
  it("los estados de la migración son exactamente los que escribe el servicio de reproceso", () => {
    const { ESTADOS } = require("../services/asistencia/reprocesoQuincenas");
    const enSql = [...sinComentarios(MIGRACION).match(/CHECK \(estado IN \(([^)]*)\)/)[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort();
    expect(enSql).toEqual(Object.keys(ESTADOS).sort());
  });
});

describe("migración 015: festivos oficiales 2025", () => {
  it.each([["la migración", MIGRACION], ["init.sql", INIT]])("%s siembra exactamente los 7 festivos calculados por regla, sin pisar datos", (_n, sql) => {
    const bloque = sinComentarios(sql).split("INSERT INTO calendario_laboral")[1];
    const fechas = [...bloque.matchAll(/\('(2025-\d{2}-\d{2})', 'oficial'/g)].map((m) => m[1]);
    expect(fechas).toEqual(FESTIVOS_2025);
    expect(bloque).toMatch(/ON CONFLICT \(fecha, tipo\) DO NOTHING/);
    expect(bloque).toMatch(/WHERE NOT EXISTS \( SELECT 1 FROM calendario_laboral WHERE tipo = 'oficial' AND fecha >= DATE '2025-01-01' AND fecha <= DATE '2025-12-31' \)/);
    expect(bloque).not.toMatch(/'otorgado'/); // los descansos otorgados los carga RH
  });
  it("las fechas esperadas son las de la decisión (3-feb, 17-mar, 17-nov)", () => {
    expect(FESTIVOS_2025).toEqual(["2025-01-01", "2025-02-03", "2025-03-17", "2025-05-01", "2025-09-16", "2025-11-17", "2025-12-25"]);
  });
});

describe("cableado", () => {
  it("el compose monta y aplica la 015 después de la 014 con ON_ERROR_STOP", () => {
    expect(COMPOSE).toMatch(/015-vacaciones-historico\.sql:\/sql\/015-vacaciones-historico\.sql:ro/);
    expect(COMPOSE).toMatch(/psql -v ON_ERROR_STOP=1 -f \/sql\/015-vacaciones-historico\.sql/);
    expect(COMPOSE.indexOf("014-asistencia-motor.sql\n")).toBeLessThan(COMPOSE.indexOf("015-vacaciones-historico.sql\n"));
  });
  it("app.js da 1 MB a /api/vacaciones/historico ANTES del parser global", () => {
    const i = APP.indexOf('app.use("/api/vacaciones/historico", express.json({ limit: "1mb" }))');
    expect(i).toBeGreaterThan(-1);
    expect(i).toBeLessThan(APP.indexOf("app.use(express.json());"));
  });
  it("el candado 4801 está registrado y no choca con los espacios en uso", () => {
    const c = require("../utils/candadosImportacion");
    expect(c.ESPACIO_VACACIONES_HISTORICO).toBe(4801);
    expect([4217, 4301, 4302, 4410, 4501, 4601, 4701]).not.toContain(c.ESPACIO_VACACIONES_HISTORICO);
  });
});
