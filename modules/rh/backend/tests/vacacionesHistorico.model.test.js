// Modelo de "Importar histórico de vacaciones" con una BD simulada que registra cada sentencia: orden de candados (4801 -> 4217 ascendente),
// lectura DESPUÉS de los candados, SAVEPOINT por fila, idempotencia por la UNIQUE parcial, vista previa de solo lectura, 409 por lock_timeout,
// tope de lotes simultáneos y anulación. No toca Postgres (la verificación real va aparte: scripts/vacaciones/verificar-historico.js).
let mockCliente;
let mockPool;
jest.mock("../config/database", () => ({
  grupo: { connect: jest.fn(async () => mockCliente), query: jest.fn(async (...a) => mockPool(...a)) },
}));

const { grupo } = require("../config/database");
const Modelo = require("../models/vacacionesHistorico.model");
const { MAX_IMPORTACIONES_SIMULTANEAS } = require("../utils/candadosImportacion");
const { prepararFilasHistorico, crearHuella, esUuid } = require("../utils/importarVacacionesHistorico");

const LOTE = "33333333-3333-4333-8333-333333333333";
const EMPLEADOS = [
  { id: 7, numero_nomina: "7001", nombre: "Ana", apellido_paterno: "Prueba", apellido_materno: "Ejemplo", estatus: "activo", usuario_id: null, fecha_ingreso: "2020-01-01", fecha_baja: null, fecha_imss: "2020-01-15", departamento_id: 3, departamento: "Depto X", ubicacion: "Planta", jefe_inmediato_id: 9, jefe_nombre: "Jefe", jefe_apellido: "Ficticio", curp_l: "xxxx000101hdfxxx01", nomina_l: "7001" },
  { id: 3, numero_nomina: "7002", nombre: "Luis", apellido_paterno: "Demo", apellido_materno: null, estatus: "activo", usuario_id: null, fecha_ingreso: "2020-01-01", fecha_baja: null, fecha_imss: null, departamento_id: null, departamento: null, ubicacion: null, jefe_inmediato_id: null, jefe_nombre: null, jefe_apellido: null, curp_l: null, nomina_l: "7002" },
];

// Cliente simulado. `opciones.insertar(params)` decide el resultado de cada INSERT: { rows } o lanza.
function crearCliente({ existentes = [], insertar, fallaEn, quincenas = [] } = {}) {
  const sentencias = [];
  let siguienteId = 100;
  const cliente = {
    sentencias, liberado: 0, errorLiberacion: undefined,
    release(e) { cliente.liberado++; cliente.errorLiberacion = e; },
    async query(sql, params = []) {
      const q = sql.replace(/\s+/g, " ").trim();
      sentencias.push({ q, params });
      if (fallaEn && fallaEn(q, params)) throw fallaEn(q, params);
      if (/LTRIM\(LOWER\(e\.numero_nomina\)/.test(q)) return { rows: EMPLEADOS.filter((e) => params[1].includes(e.nomina_l)) };
      if (/^SELECT id FROM empleados WHERE usuario_id/.test(q)) return { rows: [] };
      if (/FROM solicitudes_vacaciones WHERE empleado_id = ANY\(\$1::int\[\]\) AND estatus IN \('pendiente', 'aprobado'\)/.test(q)) return { rows: existentes };
      if (/GROUP BY empleado_id, periodo/.test(q)) return { rows: [] };
      if (/FROM calendario_laboral WHERE activo = true AND tipo IN/.test(q)) return { rows: [{ fecha: "2025-12-25", tipo: "oficial", nombre: "Navidad" }] };
      if (/SELECT DISTINCT EXTRACT\(YEAR/.test(q)) return { rows: [{ anio: 2025 }, { anio: 2026 }] };
      if (/FROM tabla_calculo_vacaciones/.test(q)) return { rows: [{ anios_inicio: 1, anios_fin: 5, dias_vacaciones: 20 }] };
      if (/^INSERT INTO solicitudes_vacaciones/.test(q)) return insertar ? insertar(params) : { rows: [{ id: siguienteId++ }] };
      if (/FROM vacaciones_historico_quincenas/.test(q)) return { rows: [{ n: 3 }] };
      if (/FROM vacaciones_historico_lotes/.test(q)) return { rows: [{ n: 1 }] };
      if (/FROM asistencia_parametros/.test(q)) return { rows: [{ valor: "2026-09-01" }] };
      if (/FROM asistencia_periodos p/.test(q)) return { rows: quincenas };
      if (/^UPDATE solicitudes_vacaciones SET estatus = 'rechazado'/.test(q)) return { rows: [{ id: 5, empleado_id: 7, inicio: "2025-03-10", fin: "2025-03-14", dias_a_disfrutar: 5 }] };
      if (/SELECT DISTINCT empleado_id FROM solicitudes_vacaciones/.test(q)) return { rows: [{ empleado_id: 7 }, { empleado_id: 3 }].sort((a, b) => a.empleado_id - b.empleado_id) };
      return { rows: [] };
    },
  };
  return cliente;
}

const filas = (...defs) => prepararFilasHistorico(defs.map((d, i) => ({ _fila: i + 2, ...d })), 200).filas;
const normales = filas(
  { numero_nomina: "7002", fecha_inicial: "2025-03-10", fecha_final: "2025-03-14" },
  { numero_nomina: "7001", fecha_inicial: "2025-12-24", fecha_final: "2025-12-26", observaciones: "Obs ficticia" },
);
const AHORA = () => new Date("2026-11-10T18:00:00Z");

beforeEach(() => { grupo.connect.mockClear(); mockPool = async () => ({ rows: [] }); });

describe("aplicar", () => {
  it("toma 4801 y luego 4217 de cada empleado en orden ASCENDENTE, y lee el estado DESPUÉS de los candados", async () => {
    mockCliente = crearCliente();
    await Modelo.aplicar(normales, 1, LOTE, { ahora: AHORA });
    const qs = mockCliente.sentencias.map((s) => s.q);
    const locks = mockCliente.sentencias.filter((s) => /pg_advisory_xact_lock/.test(s.q)).map((s) => s.params);
    expect(locks).toEqual([[4801, 1], [4217, 3], [4217, 7]]);
    const iUltimoLock = qs.map((q, i) => (/pg_advisory_xact_lock/.test(q) ? i : -1)).reduce((a, b) => Math.max(a, b));
    const iExistentes = qs.findIndex((q) => /estatus IN \('pendiente', 'aprobado'\)/.test(q));
    expect(iExistentes).toBeGreaterThan(iUltimoLock);
    expect(qs[0]).toBe("BEGIN");
    expect(qs).toContain("SET LOCAL lock_timeout = '3s'");
    expect(qs[qs.length - 1]).toBe("COMMIT");
    expect(mockCliente.liberado).toBe(1);
  });

  it("inserta aprobado/histórico con snapshots de HOY, antigüedad del periodo, sin autoriza_id ni fecha_autoriza, con el lote", async () => {
    mockCliente = crearCliente();
    const { creadas, plan } = await Modelo.aplicar(normales, 1, LOTE, { ahora: AHORA });
    expect(creadas.map((c) => c.empleado_id).sort()).toEqual([3, 7]);
    const ins = mockCliente.sentencias.filter((s) => /^INSERT INTO solicitudes_vacaciones/.test(s.q));
    expect(ins).toHaveLength(2);
    for (const s of ins) {
      expect(s.q).toMatch(/'aprobado',NULL,\$22,NULL,'historico',\$23\)/);
      expect(s.q).toMatch(/ON CONFLICT \(empleado_id, fecha_inicial, fecha_final\) WHERE origen = 'historico' AND estatus = 'aprobado' DO NOTHING/);
      expect(s.q).not.toMatch(/notific/i);
    }
    const ana = ins.find((s) => s.params[0] === 7).params;
    // [empleado, nómina, nombre, paterno, materno, imss, antigüedad, ubicación, depto, depto_id, jefe_id, jefe_nombre, ini, fin, periodo, dias_periodo, disfrutados, inicial, dias, final, obs, autoriza, lote]
    expect(ana.slice(0, 12)).toEqual([7, "7001", "Ana", "Prueba", "Ejemplo", "2020-01-15", 5, "Planta", "Depto X", 3, 9, "Jefe Ficticio"]);
    expect(ana.slice(12)).toEqual(["2025-12-24", "2025-12-26", 2025, 20, 0, 20, 2, 18, "Obs ficticia", "Importación histórica", LOTE]);
    expect(plan.every((r) => r.estado === "crear")).toBe(true);
  });

  it("un SAVEPOINT por fila: si una falla se revierte SOLO esa fila, con mensaje genérico (sin texto de PostgreSQL)", async () => {
    let n = 0;
    mockCliente = crearCliente({ insertar: () => { if (n++ === 0) throw Object.assign(new Error("duplicate key value (secreto 7001)"), { code: "23505", constraint: "x" }); return { rows: [{ id: 200 }] }; } });
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    const { plan, creadas } = await Modelo.aplicar(normales, 1, LOTE, { ahora: AHORA });
    spy.mockRestore();
    const qs = mockCliente.sentencias.map((s) => s.q);
    expect(qs.filter((q) => /^SAVEPOINT/.test(q))).toHaveLength(2);
    expect(qs.filter((q) => /^ROLLBACK TO SAVEPOINT/.test(q))).toHaveLength(1);
    expect(qs[qs.length - 1]).toBe("COMMIT");
    expect(plan.map((r) => r.estado).sort()).toEqual(["crear", "error"]);
    expect(plan.find((r) => r.estado === "error").motivo).toBe("No se pudo guardar la fila");
    expect(JSON.stringify(plan)).not.toMatch(/duplicate key|secreto/);
    expect(creadas).toHaveLength(1);
  });

  it("ON CONFLICT sin fila devuelta (otro lote la cargó antes) = 'omitir', sin ids creados", async () => {
    mockCliente = crearCliente({ insertar: () => ({ rows: [] }) });
    const { plan, creadas } = await Modelo.aplicar(normales, 1, LOTE, { ahora: AHORA });
    expect(plan.every((r) => r.estado === "omitir")).toBe(true);
    expect(creadas).toEqual([]);
  });

  it("idempotencia: lo ya cargado se planifica como omitir y no se inserta", async () => {
    mockCliente = crearCliente({ existentes: [{ empleado_id: 3, id: 1, inicio: "2025-03-10", fin: "2025-03-14", origen: "historico", estatus: "aprobado" }] });
    const { plan } = await Modelo.aplicar(normales.slice(0, 1), 1, LOTE, { ahora: AHORA });
    expect(plan[0].estado).toBe("omitir");
    expect(mockCliente.sentencias.some((s) => /^INSERT INTO solicitudes_vacaciones/.test(s.q))).toBe(false);
  });

  it("lock_timeout (55P03) esperando el candado: ROLLBACK, la conexión se libera y se relanza el error (el controlador responde 409)", async () => {
    mockCliente = crearCliente({ fallaEn: (q) => (/pg_advisory_xact_lock/.test(q) ? Object.assign(new Error("lock timeout"), { code: "55P03" }) : null) });
    await expect(Modelo.aplicar(normales, 1, LOTE, { ahora: AHORA })).rejects.toMatchObject({ code: "55P03" });
    expect(mockCliente.sentencias.map((s) => s.q)).toContain("ROLLBACK");
    expect(mockCliente.liberado).toBe(1);
    // el cupo se liberó: otra importación puede entrar
    mockCliente = crearCliente();
    await expect(Modelo.aplicar(normales, 1, LOTE, { ahora: AHORA })).resolves.toBeTruthy();
  });

  it(`como máximo ${MAX_IMPORTACIONES_SIMULTANEAS} lotes a la vez: el siguiente recibe 409 inmediato SIN pedir conexión`, async () => {
    const liberadores = [];
    const bloqueado = () => new Promise((r) => liberadores.push(r));
    mockCliente = crearCliente();
    grupo.connect.mockImplementation(async () => { await bloqueado(); return crearCliente(); });
    const en_curso = [Modelo.aplicar(normales, 1, LOTE, { ahora: AHORA }), Modelo.aplicar(normales, 1, LOTE, { ahora: AHORA })];
    await new Promise((r) => setImmediate(r));
    const llamadas = grupo.connect.mock.calls.length;
    await expect(Modelo.aplicar(normales, 1, LOTE, { ahora: AHORA })).rejects.toMatchObject({ estado: 409, name: "ErrorImportacionEnCurso" });
    expect(grupo.connect.mock.calls.length).toBe(llamadas);
    liberadores.forEach((l) => l());
    await Promise.all(en_curso);
    grupo.connect.mockImplementation(async () => mockCliente);
  });
});


describe("aplicar: quincenas, auditoría y bloqueos", () => {
  it("registra las quincenas cerradas afectadas y ejecuta la auditoría DENTRO de la transacción, antes del COMMIT", async () => {
    mockCliente = crearCliente({ quincenas: [{ id: 4, fecha_inicio: "2026-10-01", fecha_fin: "2026-10-15" }] });
    const auditar = jest.fn(async (cliente, r) => { await cliente.query("INSERT INTO auditoria (x) VALUES (1)"); expect(r.creadas).toHaveLength(2); });
    await Modelo.aplicar(normales, 1, LOTE, { ahora: AHORA, auditar });
    const qs = mockCliente.sentencias.map((x) => x.q);
    const iReg = qs.findIndex((q) => /^INSERT INTO vacaciones_historico_quincenas/.test(q));
    const iAud = qs.findIndex((q) => /^INSERT INTO auditoria/.test(q));
    expect(iReg).toBeGreaterThan(-1);
    expect(iAud).toBeGreaterThan(iReg);
    expect(qs.indexOf("COMMIT")).toBeGreaterThan(iAud);
    expect(mockCliente.sentencias[iReg].params).toEqual([LOTE, [4]]);
  });
  it("deja el paso de snapshots del lote como PENDIENTE (persistido) dentro de la misma transacción", async () => {
    mockCliente = crearCliente();
    await Modelo.aplicar(normales, 1, LOTE, { ahora: AHORA });
    const qs = mockCliente.sentencias;
    const i = qs.findIndex((x) => /^INSERT INTO vacaciones_historico_lotes/.test(x.q));
    expect(i).toBeGreaterThan(-1);
    expect(qs[i].q).toMatch(/DO UPDATE SET snapshots_pendientes = TRUE/);
    expect(qs.findIndex((x) => x.q === "COMMIT")).toBeGreaterThan(i);
  });
  it("si la auditoría falla, ROLLBACK de todo el lote y se relanza el error (falla ruidosa)", async () => {
    mockCliente = crearCliente();
    await expect(Modelo.aplicar(normales, 1, LOTE, { ahora: AHORA, auditar: async () => { throw new Error("auditoria rota"); } })).rejects.toThrow("auditoria rota");
    const qs = mockCliente.sentencias.map((x) => x.q);
    expect(qs).toContain("ROLLBACK");
    expect(qs).not.toContain("COMMIT");
    expect(mockCliente.liberado).toBe(1);
  });
  it("lock_timeout esperando el candado de UN empleado = 409 con mensaje propio (no 'otra importación'); el del lote (4801) sigue siendo el genérico", async () => {
    mockCliente = crearCliente({ fallaEn: (q, p) => (/pg_advisory_xact_lock/.test(q) && p[0] === 4217 ? Object.assign(new Error("t"), { code: "55P03" }) : null) });
    await expect(Modelo.aplicar(normales, 1, LOTE, { ahora: AHORA })).rejects.toMatchObject({ estado: 409, message: Modelo.MENSAJE_EMPLEADO_OCUPADO });
    expect(Modelo.MENSAJE_EMPLEADO_OCUPADO).not.toMatch(/otra importación/);
    mockCliente = crearCliente({ fallaEn: (q, p) => (/pg_advisory_xact_lock/.test(q) && p[0] === 4801 ? Object.assign(new Error("t"), { code: "55P03" }) : null) });
    await expect(Modelo.aplicar(normales, 1, LOTE, { ahora: AHORA })).rejects.toMatchObject({ code: "55P03" });
  });
});

describe("recalcularSnapshots (paso final, M-3)", () => {
  it("con 4801 y 4217 por empleado recalcula en orden cronológico por empleado/periodo sobre TODO el lote, partiendo de lo aprobado fuera del lote", async () => {
    mockCliente = crearCliente();
    await Modelo.recalcularSnapshots(LOTE);
    expect(mockCliente.sentencias.some((x) => /^INSERT INTO vacaciones_historico_lotes[\s\S]*FALSE\)/.test(x.q))).toBe(true); // marca el lote como resuelto en la misma tx
    const upd = mockCliente.sentencias.find((x) => /^WITH l AS/.test(x.q));
    expect(upd.params).toEqual([LOTE]);
    expect(upd.q).toMatch(/PARTITION BY l\.empleado_id, l\.periodo ORDER BY l\.fecha_inicial, l\.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING/);
    expect(upd.q).toMatch(/s\.lote_importacion IS DISTINCT FROM \$1::uuid/);
    expect(upd.q).toMatch(/lote_importacion = \$1 AND origen = 'historico' AND estatus = 'aprobado'/);
    const locks = mockCliente.sentencias.filter((x) => /pg_advisory_xact_lock/.test(x.q)).map((x) => x.params);
    expect(locks).toEqual([[4801, 1], [4217, 3], [4217, 7]]);
    expect(mockCliente.sentencias.at(-1).q).toBe("COMMIT");
  });
});

describe("vistaPrevia", () => {
  it("es de SOLO LECTURA (transacción READ ONLY con ROLLBACK, ni un INSERT/UPDATE/DELETE ni candados) y devuelve lote, huella por fila y quincenas", async () => {
    mockCliente = crearCliente({ quincenas: [{ id: 4, fecha_inicio: "2026-10-01", fecha_fin: "2026-10-15" }] });
    const r = await Modelo.vistaPrevia(normales, 1, { ahora: AHORA });
    const qs = mockCliente.sentencias.map((s) => s.q);
    expect(qs[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(qs[qs.length - 1]).toBe("ROLLBACK");
    expect(qs.some((q) => /^(INSERT|UPDATE|DELETE)/.test(q) || /advisory/.test(q))).toBe(false);
    expect(esUuid(r.lote_id)).toBe(true);
    expect(r.filas.map((f) => f.estado)).toEqual(["crear", "crear"]);
    expect(r.filas.every((f) => typeof f.huella === "string")).toBe(true);
    expect(r.quincenas).toEqual([{ id: 4, fecha_inicio: "2026-10-01", fecha_fin: "2026-10-15" }]);
    expect(r.resumen).toMatchObject({ crear: 2, quincenas_a_reabrir: 1, registros: 2 });
    expect(r.snapshots_pendientes).toBe(1);
    expect(r.quincenas_pendientes).toBe(3); // quincenas de importaciones anteriores por reintentar (banner de la pantalla)
    expect(r.analisis_desde).toBe("2026-09-01");
    expect(mockCliente.liberado).toBe(1);
  });

  it("las huellas de la vista previa son las que acepta la aplicación (mismo usuario, lote y fila)", async () => {
    mockCliente = crearCliente();
    const r = await Modelo.vistaPrevia(normales, 1, { ahora: AHORA });
    const { huellaValida } = require("../utils/importarVacacionesHistorico");
    r.filas.forEach((f, i) => expect(huellaValida(1, r.lote_id, normales[i].fila, f.huella)).toBe(true));
    expect(huellaValida(2, r.lote_id, normales[0].fila, r.filas[0].huella)).toBe(false);
    void crearHuella;
  });

  it("las filas con error de formato no llevan huella y la respuesta no trae nómina ni CURP", async () => {
    mockCliente = crearCliente();
    const mixtas = filas({ numero_nomina: "7001", fecha_inicial: "2025-12-24", fecha_final: "2025-12-26" }, { numero_nomina: "", fecha_inicial: "2025-12-24", fecha_final: "2025-12-26" });
    const r = await Modelo.vistaPrevia(mixtas, 1, { ahora: AHORA });
    expect(r.filas[1].huella).toBeUndefined();
    expect(r.filas[1].estado).toBe("error");
    expect(JSON.stringify(r)).not.toMatch(/7001|xxxx000101/i);
  });

  it("la quincena se calcula contra asistencia_diaria de los empleados afectados desde analisis_desde (solo ids y fechas)", async () => {
    mockCliente = crearCliente();
    await Modelo.vistaPrevia(normales, 1, { ahora: AHORA });
    const q = mockCliente.sentencias.find((s) => /FROM asistencia_periodos p/.test(s.q));
    expect(q.q).toMatch(/p\.estado = 'cerrado'/);
    expect(q.q).toMatch(/EXISTS \( SELECT 1 FROM asistencia_diaria d/);
    expect(q.params[3]).toBe("2026-09-01");
    expect(q.params[0]).toEqual([3, 7]);
  });
});

describe("R2-9 y pendientes", () => {
  it("anularLote traduce el 55P03 de un empleado ocupado a 409 con el mensaje de empleado (no 'otra importación')", async () => {
    mockCliente = crearCliente({ fallaEn: (q, p) => (/pg_advisory_xact_lock/.test(q) && p[0] === 4217 ? Object.assign(new Error("t"), { code: "55P03" }) : null) });
    await expect(Modelo.anularLote(LOTE)).rejects.toMatchObject({ estado: 409, message: Modelo.MENSAJE_EMPLEADO_OCUPADO });
    expect(mockCliente.sentencias.map((x) => x.q)).toContain("ROLLBACK");
  });
  it("lotesConSnapshotsPendientes y pendientes() son consultas ligeras de solo lectura", async () => {
    mockPool = async (sql) => (/lote_importacion FROM vacaciones_historico_lotes/.test(sql) ? { rows: [{ lote_importacion: LOTE }] } : { rows: [{ n: 4 }] });
    await expect(Modelo.lotesConSnapshotsPendientes()).resolves.toEqual([LOTE]);
    await expect(Modelo.pendientes()).resolves.toEqual({ quincenas: 4, snapshots: 4 });
  });
});

describe("anularLote", () => {
  it("toma 4801 y 4217 por empleado (ascendente), pasa a rechazado SOLO las históricas aprobadas del lote y no borra nada", async () => {
    mockCliente = crearCliente();
    const filasAnuladas = await Modelo.anularLote(LOTE);
    const locks = mockCliente.sentencias.filter((s) => /pg_advisory_xact_lock/.test(s.q)).map((s) => s.params);
    expect(locks).toEqual([[4801, 1], [4217, 3], [4217, 7]]);
    const upd = mockCliente.sentencias.find((s) => /^UPDATE solicitudes_vacaciones/.test(s.q));
    expect(upd.q).toMatch(/lote_importacion = \$1 AND origen = 'historico' AND estatus = 'aprobado'/);
    expect(mockCliente.sentencias.some((s) => /^DELETE/.test(s.q))).toBe(false);
    expect(upd.params).toEqual([LOTE, "Importación histórica anulada"]);
    expect(filasAnuladas).toHaveLength(1);
    expect(mockCliente.sentencias.some((x) => /^INSERT INTO vacaciones_historico_quincenas/.test(x.q) || /FROM asistencia_periodos p/.test(x.q))).toBe(true);
    expect(mockCliente.sentencias[mockCliente.sentencias.length - 1].q).toBe("COMMIT");
  });
});
