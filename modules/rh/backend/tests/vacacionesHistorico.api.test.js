// API de "Importar histórico de vacaciones": matriz de permisos con verificarPermiso REAL (rh_admin y super_admin sí; portal_admin, rh_empleado
// y otros no), validaciones de petición, huella obligatoria, forma de la respuesta, errores genéricos (409 / 500) y auditoría SOLO con conteos e ids.
// El modelo y el reproceso de quincenas se simulan (su lógica se prueba en sus propios archivos y contra Postgres real en scripts/vacaciones).
const request = require("supertest");
const express = require("express");

const USUARIOS_TOKEN = {
  "token-rh_admin": { usuario_id: 1, rol_id: 10, rol_nombre: "rh_admin" },
  "token-super_admin": { usuario_id: 2, rol_id: 11, rol_nombre: "super_admin" },
  "token-portal_admin": { usuario_id: 3, rol_id: 12, rol_nombre: "portal_admin" },
  "token-rh_empleado": { usuario_id: 4, rol_id: 13, rol_nombre: "rh_empleado" },
  "token-jefe": { usuario_id: 5, rol_id: 14, rol_nombre: "jefe" },
};
const EMPLEADOS_POR_ROL = { 10: ["consulta", "edicion"], 12: [], 13: ["consulta"], 14: [] };

jest.mock("../../../portal/backend/middleware/auth.middleware", () => ({
  authenticateJWT: (req, res, next) => {
    const t = (req.headers.authorization || "").replace("Bearer ", "");
    const u = USUARIOS_TOKEN[t];
    if (!u) return res.status(401).json({ exito: false, mensaje: "No autenticado" });
    req.user = u;
    next();
  },
}));
jest.mock("../../../portal/backend/config/database", () => ({
  grupo: {
    query: jest.fn(async (_sql, [rolId, , opcion, tipos]) => {
      // super_admin (rol 11) pasa por el cortocircuito de tienePermiso; el resto consulta la matriz
      const tiene = opcion === "Empleados" && (EMPLEADOS_POR_ROL[rolId] || []).some((t) => tipos.includes(t));
      return { rows: tiene ? [{ existe: 1 }] : [] };
    }),
  },
}));
jest.mock("../models/vacacionesHistorico.model", () => {
  class ErrorHistorico extends Error { constructor(estado, m) { super(m); this.estado = estado; } }
  return { ErrorHistorico, vistaPrevia: jest.fn(), aplicar: jest.fn(), recalcularSnapshots: jest.fn(), lotesConSnapshotsPendientes: jest.fn(), pendientes: jest.fn(), anularLote: jest.fn() };
});
jest.mock("../services/asistencia/reprocesoQuincenas", () => {
  class ErrorReprocesoEnCurso extends Error { constructor() { super("Ya hay un reproceso de quincenas en curso"); this.estado = 409; } }
  return {
    reprocesarPendientes: jest.fn(), ErrorReprocesoEnCurso,
    quedanPendientes: (r) => r.some((q) => !["cerrada", "omitida"].includes(q.resultado)),
  };
});
jest.mock("../utils/auditoriaImportacion", () => ({ auditarImportacion: jest.fn(async () => {}), auditarImportacionTx: jest.fn(async () => {}) }));
jest.mock("../controllers/vacaciones.controller", () => {
  const f = (_req, res) => res.json({ exito: true });
  return { obtenerSaldo: f, disponibilidad: f, ocupacion: f, listar: f, obtener: f, crear: f, responder: f, MSG_PROPIA: "x", MSG_SIN_AUTORIDAD: "y" };
});
jest.mock("../models/solicitudVacaciones.model", () => ({ obtenerPorId: jest.fn() }));
jest.mock("../models/empleado.model", () => ({}));

const Modelo = require("../models/vacacionesHistorico.model");
const { reprocesarPendientes: reprocesarQuincenas, ErrorReprocesoEnCurso } = require("../services/asistencia/reprocesoQuincenas");
const { auditarImportacion, auditarImportacionTx } = require("../utils/auditoriaImportacion");
const { crearHuella } = require("../utils/importarVacacionesHistorico");

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use("/api/vacaciones", require("../routes/vacaciones.routes"));

const LOTE = "44444444-4444-4444-8444-444444444444";
const con = (rol) => (req) => (rol ? req.set("Authorization", `Bearer token-${rol}`) : req);
const fila = { _fila: 2, numero_nomina: "7001", fecha_inicial: "2025-03-10", fecha_final: "2025-03-14" };
const normal = { fila: 2, numero_nomina: "7001", curp: "", fecha_inicial: "2025-03-10", fecha_final: "2025-03-14", observaciones: "" };
const huella = (usuario = 1) => crearHuella(usuario, LOTE, normal);

const ENDPOINTS = [
  ["/api/vacaciones/historico/verificar", { filas: [fila] }],
  ["/api/vacaciones/historico/importar", { filas: [fila], lote_id: LOTE, confirmar: true }],
  ["/api/vacaciones/historico/quincenas", { lote_id: LOTE }],
  ["/api/vacaciones/historico/anular", { lote_id: LOTE, confirmar: true }],
];
const RUTA_PENDIENTES = "/api/vacaciones/historico/pendientes";

const planCreado = [{ numero: 2, estado: "crear", empleado_id: 7, empleado_nombre: "Ana Prueba", segmentos: [{ estado: "crear", dias: 5 }], avisos: ["saldo negativo en 2025: quedan -2 días (se carga igual)"], futura: true, saldo_negativo: true }];

beforeEach(() => {
  jest.clearAllMocks();
  Modelo.vistaPrevia.mockResolvedValue({ lote_id: LOTE, resumen: {}, filas: [], quincenas: [] });
  Modelo.aplicar.mockResolvedValue({ plan: planCreado, creadas: [{ id: 41, empleado_id: 7 }] });
  Modelo.recalcularSnapshots.mockResolvedValue(1);
  Modelo.lotesConSnapshotsPendientes.mockReset();
  Modelo.lotesConSnapshotsPendientes.mockResolvedValue([]);
  Modelo.pendientes.mockResolvedValue({ quincenas: 2, snapshots: 1 });
  Modelo.anularLote.mockResolvedValue([{ id: 41, empleado_id: 7, inicio: "2025-03-10", fin: "2025-03-14", dias_a_disfrutar: 5 }]);
  reprocesarQuincenas.mockResolvedValue([{ id: 4, fecha_inicio: "2026-10-01", fecha_fin: "2026-10-15", resultado: "cerrada", actuada: true }]);
});

describe("permisos (rh/Empleados:edición: rh_admin y super_admin)", () => {
  it.each(ENDPOINTS)("%s: 401 sin token", async (ruta, cuerpo) => {
    expect((await request(app).post(ruta).send(cuerpo)).status).toBe(401);
  });
  it.each(ENDPOINTS.flatMap(([ruta, cuerpo]) => ["portal_admin", "rh_empleado", "jefe"].map((rol) => [ruta, rol, cuerpo])))(
    "%s: 403 para %s y no llega al modelo", async (ruta, rol, cuerpo) => {
      expect((await con(rol)(request(app).post(ruta)).send(cuerpo)).status).toBe(403);
      expect(Modelo.vistaPrevia).not.toHaveBeenCalled();
      expect(Modelo.aplicar).not.toHaveBeenCalled();
      expect(Modelo.anularLote).not.toHaveBeenCalled();
      expect(reprocesarQuincenas).not.toHaveBeenCalled();
    },
  );
  it.each(ENDPOINTS.flatMap(([ruta, cuerpo]) => ["rh_admin", "super_admin"].map((rol) => [ruta, rol, cuerpo])))(
    "%s: 200 para %s", async (ruta, rol, cuerpo) => {
      const usuario = rol === "rh_admin" ? 1 : 2;
      const b = ruta.endsWith("importar") ? { ...cuerpo, filas: [{ ...fila, _huella: huella(usuario) }] } : cuerpo;
      const r = await con(rol)(request(app).post(ruta)).send(b);
      expect(r.status).toBe(200);
    },
  );
});

describe("verificar", () => {
  it("400 sin filas o sobre el tope de 1 000", async () => {
    expect((await con("rh_admin")(request(app).post(ENDPOINTS[0][0])).send({})).status).toBe(400);
    expect((await con("rh_admin")(request(app).post(ENDPOINTS[0][0])).send({ filas: new Array(1001).fill(fila) })).status).toBe(400);
    expect(Modelo.vistaPrevia).not.toHaveBeenCalled();
  });
  it("devuelve la vista previa del modelo para el usuario que la pide", async () => {
    const r = await con("rh_admin")(request(app).post(ENDPOINTS[0][0])).send({ filas: [fila] });
    expect(r.body.datos.lote_id).toBe(LOTE);
    expect(Modelo.vistaPrevia.mock.calls[0][1]).toBe(1);
    expect(auditarImportacion).not.toHaveBeenCalled(); // solo lectura
  });
  it("un fallo interno es un 500 genérico sin texto de PostgreSQL", async () => {
    Modelo.vistaPrevia.mockRejectedValue(Object.assign(new Error("relation x does not exist 7001"), { code: "42P01" }));
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    const r = await con("rh_admin")(request(app).post(ENDPOINTS[0][0])).send({ filas: [fila] });
    spy.mockRestore();
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toMatch(/relation|7001/);
  });
});

describe("importar: la vista previa es obligatoria TAMBIÉN en el servidor", () => {
  const post = (cuerpo, rol = "rh_admin") => con(rol)(request(app).post(ENDPOINTS[1][0])).send(cuerpo);
  it("sin confirmar, sin lote_id o sin filas = 400", async () => {
    expect((await post({ filas: [{ ...fila, _huella: huella() }], lote_id: LOTE })).status).toBe(400);
    expect((await post({ filas: [{ ...fila, _huella: huella() }], confirmar: true })).status).toBe(400);
    expect((await post({ lote_id: LOTE, confirmar: true })).status).toBe(400);
    expect((await post({ filas: new Array(201).fill(fila), lote_id: LOTE, confirmar: true })).status).toBe(400);
    expect(Modelo.aplicar).not.toHaveBeenCalled();
  });
  it("sin huella, con huella de otro usuario, de otro lote o de una fila alterada = 400 y no se escribe nada", async () => {
    const casos = [
      { ...fila },
      { ...fila, _huella: huella(99) },
      { ...fila, _huella: crearHuella(1, "55555555-5555-4555-8555-555555555555", normal) },
      { ...fila, fecha_final: "2025-03-21", _huella: huella() },
    ];
    for (const f of casos) {
      const r = await post({ filas: [f], lote_id: LOTE, confirmar: true });
      expect(r.status).toBe(400);
      expect(r.body.mensaje).toMatch(/vista previa/);
    }
    expect(Modelo.aplicar).not.toHaveBeenCalled();
  });
  it("una fila con error de formato no necesita huella (no escribe) pero las bien formadas sí", async () => {
    const r = await post({ filas: [{ _fila: 3, numero_nomina: "" }, { ...fila, _huella: huella() }], lote_id: LOTE, confirmar: true });
    expect(r.status).toBe(200);
    expect(Modelo.aplicar).toHaveBeenCalledTimes(1);
  });
  // El modelo simulado ejecuta el `auditar` que le pasa el controlador (como hace la transacción real, antes del COMMIT)
  const aplicarConAuditoria = () => Modelo.aplicar.mockImplementation(async (_f, _u, _l, opciones) => {
    await opciones.auditar({ cliente: true }, { plan: planCreado, creadas: [{ id: 41, empleado_id: 7 }] });
    return { plan: planCreado, creadas: [{ id: 41, empleado_id: 7 }] };
  });
  it("responde con la forma de ImportadorArchivo (con lote_id) y audita DENTRO de la transacción solo conteos e ids", async () => {
    aplicarConAuditoria();
    const r = await post({ filas: [{ ...fila, _huella: huella() }], lote_id: LOTE, confirmar: true });
    expect(r.body.datos).toMatchObject({ lote_id: LOTE, insertados: 1, duplicados: 0, filas_creadas: 1, dias: 5, futuras: 1, empleados_saldo_negativo: [7], errores: [] });
    expect(r.body.datos.advertencias[0]).toMatchObject({ fila: 2, campo: "fechas" });
    expect(auditarImportacion).not.toHaveBeenCalled(); // la variante que traga errores NO se usa para el lote
    const [cliente, , tabla, accion, conteos, registro] = auditarImportacionTx.mock.calls[0];
    expect(cliente).toEqual({ cliente: true });
    expect([tabla, accion, registro]).toEqual(["solicitudes_vacaciones", "IMPORTAR_VACACIONES", LOTE]);
    expect(accion.length).toBeLessThanOrEqual(20);
    expect(conteos).toMatchObject({ lote_id: LOTE, filas_recibidas: 1, filas_creadas: 1, registros_creados: 1, dias: 5, sin_cambios: 0, errores: 0, futuras: 1, empleados_saldo_negativo: 1, solicitud_ids: [41] });
    expect(JSON.stringify(conteos)).not.toMatch(/7001|Ana|Prueba|2025-03/);
  });
  it("si la auditoría falla, el lote no se aplica: 500 genérico (falla ruidosa)", async () => {
    auditarImportacionTx.mockRejectedValueOnce(Object.assign(new Error("no se pudo insertar 7001"), { code: "23503" }));
    aplicarConAuditoria();
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    const r = await post({ filas: [{ ...fila, _huella: huella() }], lote_id: LOTE, confirmar: true });
    spy.mockRestore();
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toMatch(/7001/);
  });
  it("la columna opcional Días se acepta (entero) y un valor no válido es error de fila (no escribe)", async () => {
    const ok = { ...normal, dias: 5 };
    const h = crearHuella(1, LOTE, ok);
    expect((await post({ filas: [{ ...fila, dias: "5", _huella: h }], lote_id: LOTE, confirmar: true })).status).toBe(200);
    const r = await post({ filas: [{ ...fila, dias: "abc", _huella: h }], lote_id: LOTE, confirmar: true });
    expect(r.status).toBe(200); // fila mal formada: no necesita huella y no llega al modelo como fila
    expect(Modelo.aplicar.mock.calls.at(-1)[0][0].fila).toBeUndefined();
  });
  it("409 con mensaje propio cuando el bloqueo es de un empleado (alta o aprobación en curso)", async () => {
    Modelo.aplicar.mockRejectedValueOnce(new Modelo.ErrorHistorico(409, "Hay una operación de vacaciones en curso de uno de los empleados del lote"));
    const r = await post({ filas: [{ ...fila, _huella: huella() }], lote_id: LOTE, confirmar: true });
    expect(r.status).toBe(409);
    expect(r.body.mensaje).toMatch(/uno de los empleados/);
    expect(r.body.mensaje).not.toMatch(/otra importación/);
  });
  it("409 cuando otra importación está en curso (lock_timeout o tope de lotes) y 500 genérico en otro fallo", async () => {
    Modelo.aplicar.mockRejectedValueOnce(Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }));
    const r = await post({ filas: [{ ...fila, _huella: huella() }], lote_id: LOTE, confirmar: true });
    expect(r.status).toBe(409);
    expect(r.body.mensaje).toMatch(/otra importación en curso/);
    Modelo.aplicar.mockRejectedValueOnce(new Error("boom 7001"));
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    const r2 = await post({ filas: [{ ...fila, _huella: huella() }], lote_id: LOTE, confirmar: true });
    spy.mockRestore();
    expect(r2.status).toBe(500);
    expect(JSON.stringify(r2.body)).not.toMatch(/boom|7001/);
  });
});

describe("pendientes (aviso persistente de la pantalla)", () => {
  it("GET /historico/pendientes: solo RH (401/403) y devuelve conteos ligeros", async () => {
    expect((await request(app).get(RUTA_PENDIENTES)).status).toBe(401);
    for (const rol of ["portal_admin", "rh_empleado", "jefe"]) expect((await con(rol)(request(app).get(RUTA_PENDIENTES))).status).toBe(403);
    for (const rol of ["rh_admin", "super_admin"]) {
      const r = await con(rol)(request(app).get(RUTA_PENDIENTES));
      expect(r.status).toBe(200);
      expect(r.body.datos).toEqual({ quincenas: 2, snapshots: 1 });
    }
  });
});

describe("quincenas (paso final y reintento)", () => {
  const post = (c) => con("rh_admin")(request(app).post(ENDPOINTS[2][0])).send(c);
  it("400 con lote_id no válido; recalcula los snapshots del lote, reprocesa y audita reapertura, cierre y resumen sin datos personales", async () => {
    expect((await post({ lote_id: "x" })).status).toBe(400);
    Modelo.lotesConSnapshotsPendientes.mockResolvedValueOnce([LOTE]).mockResolvedValue([]);
    const r = await post({ lote_id: LOTE });
    expect(r.status).toBe(200);
    expect(Modelo.lotesConSnapshotsPendientes).toHaveBeenCalledWith(LOTE);
    expect(Modelo.recalcularSnapshots).toHaveBeenCalledWith(LOTE);
    expect(r.body.datos).toMatchObject({ pendientes: false, quincenas: [{ id: 4, resultado: "cerrada" }] });
    expect(reprocesarQuincenas.mock.calls[0][0]).toMatchObject({ usuarioId: 1, loteId: LOTE });
    const acciones = auditarImportacion.mock.calls.map((c) => c[2]);
    expect(acciones).toEqual(["REABRIR_PERIODO", "CERRAR_PERIODO", "IMPORTAR_VAC_QUINC"]);
    expect(auditarImportacion.mock.calls[2][3]).toMatchObject({ lote_id: LOTE, quincenas: 1, cerradas_de_nuevo: 1, abiertas_por_fallo: 0, quincena_ids: [4] });
    expect(JSON.stringify(auditarImportacion.mock.calls.map((c) => c.slice(1)))).not.toMatch(/7001|Ana/);
  });
  it("R2-5: sin lote_id reintenta lo pendiente de TODOS los lotes, incluidos los SNAPSHOTS pendientes (estado persistido)", async () => {
    Modelo.lotesConSnapshotsPendientes.mockResolvedValueOnce(["a", "b"]).mockResolvedValue([]);
    const r = await post({});
    expect(r.status).toBe(200);
    expect(Modelo.recalcularSnapshots.mock.calls.map((c) => c[0])).toEqual(["a", "b"]);
    expect(reprocesarQuincenas.mock.calls[0][0].loteId).toBeNull();
    expect(r.body.datos).toMatchObject({ snapshots_pendientes: 0, snapshots_fallidos: 0, pendientes: false });
  });
  it("R2-5: si los snapshots fallan (empleado ocupado) NO se detiene el reproceso de quincenas y se informa que quedan pendientes", async () => {
    Modelo.lotesConSnapshotsPendientes.mockResolvedValue([LOTE]); // siguen pendientes tras el intento
    Modelo.recalcularSnapshots.mockRejectedValueOnce(Object.assign(new Error("lock 7001"), { code: "55P03" }));
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    const r = await post({ lote_id: LOTE });
    spy.mockRestore();
    expect(r.status).toBe(200);
    expect(reprocesarQuincenas).toHaveBeenCalledTimes(1);
    expect(r.body.datos).toMatchObject({ snapshots_fallidos: 1, snapshots_pendientes: 1, pendientes: true });
    expect(JSON.stringify(r.body)).not.toMatch(/7001/);
  });
  it("R2-4: responde con la tanda (el servicio limita las quincenas por llamada) y 'pendientes' para que el cliente itere", async () => {
    reprocesarQuincenas.mockResolvedValue([{ id: 4, resultado: "cerrada", actuada: true }, { id: 5, resultado: "pendiente", actuada: false }]);
    const r = await post({ lote_id: LOTE });
    expect(r.body.datos.pendientes).toBe(true);
    expect(reprocesarQuincenas.mock.calls[0][0]).not.toHaveProperty("maximo"); // el tope vive en el servicio, no lo elige el cliente
  });
  it("una quincena ABIERTA o sin tocar se reporta como pendiente (hay que reintentar) y solo se audita lo que se hizo ahora", async () => {
    reprocesarQuincenas.mockResolvedValue([
      { id: 4, resultado: "abierta_recalculo", actuada: true }, { id: 5, resultado: "ocupado", actuada: true }, { id: 6, resultado: "cerrada", actuada: false },
    ]);
    const r = await post({ lote_id: LOTE });
    expect(r.body.datos.pendientes).toBe(true);
    expect(auditarImportacion.mock.calls.map((c) => c[2])).toEqual(["REABRIR_PERIODO", "IMPORTAR_VAC_QUINC"]);
    expect(auditarImportacion.mock.calls[1][3]).toMatchObject({ quincenas: 2, abiertas_por_fallo: 1, sin_tocar: 1, cerradas_de_nuevo: 0 });
  });
  it("un reproceso ya en curso = 409 con mensaje propio", async () => {
    reprocesarQuincenas.mockRejectedValueOnce(new ErrorReprocesoEnCurso());
    const r = await post({ lote_id: LOTE });
    expect(r.status).toBe(409);
    expect(r.body.mensaje).toMatch(/reproceso de quincenas en curso/);
  });
});

describe("anular", () => {
  const post = (c) => con("rh_admin")(request(app).post(ENDPOINTS[3][0])).send(c);
  const anulada = [{ id: 41, empleado_id: 7, inicio: "2025-03-10", fin: "2025-03-14", dias_a_disfrutar: 5 }];
  it("exige confirmación y lote_id válido", async () => {
    expect((await post({ lote_id: LOTE })).status).toBe(400);
    expect((await post({ lote_id: "no", confirmar: true })).status).toBe(400);
    expect(Modelo.anularLote).not.toHaveBeenCalled();
  });
  it("anula con la auditoría DENTRO de la transacción (solo conteos e ids) y reprocesa las quincenas pendientes", async () => {
    Modelo.anularLote.mockImplementation(async (_l, opciones) => { await opciones.auditar({ cliente: true }, anulada); return anulada; });
    const r = await post({ lote_id: LOTE, confirmar: true });
    expect(r.body.datos).toMatchObject({ anuladas: 1, pendientes: false });
    expect(auditarImportacionTx.mock.calls[0].slice(2, 5)).toEqual(["solicitudes_vacaciones", "ANULAR_VAC_HIST", { lote_id: LOTE, anuladas: 1, dias: 5, solicitud_ids: [41] }]);
    expect(reprocesarQuincenas.mock.calls[0][0]).toMatchObject({ loteId: LOTE, usuarioId: 1 });
  });
  it("un lote sin filas vigentes (anuladas = 0) REINTENTA igual el reproceso pendiente", async () => {
    Modelo.anularLote.mockResolvedValue([]);
    reprocesarQuincenas.mockResolvedValue([{ id: 4, resultado: "ocupado", actuada: true }]);
    const r = await post({ lote_id: LOTE, confirmar: true });
    expect(r.body.datos).toMatchObject({ anuladas: 0, pendientes: true });
    expect(reprocesarQuincenas).toHaveBeenCalledTimes(1);
  });
  it("si el reproceso lanza DESPUÉS de anular, el reintento (mismo lote) sigue disponible: 500 genérico", async () => {
    Modelo.anularLote.mockResolvedValue(anulada);
    reprocesarQuincenas.mockRejectedValueOnce(new Error("boom 7001"));
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    const r = await post({ lote_id: LOTE, confirmar: true });
    spy.mockRestore();
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toMatch(/boom|7001/);
  });
});
