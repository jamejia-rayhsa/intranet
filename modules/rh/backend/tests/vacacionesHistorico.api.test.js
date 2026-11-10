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
  return { ErrorHistorico, vistaPrevia: jest.fn(), aplicar: jest.fn(), segmentosDeLote: jest.fn(), quincenasDeSegmentos: jest.fn(), anularLote: jest.fn() };
});
jest.mock("../services/asistencia/reprocesoQuincenas", () => ({ reprocesarQuincenas: jest.fn() }));
jest.mock("../utils/auditoriaImportacion", () => ({ auditarImportacion: jest.fn(async () => {}) }));
jest.mock("../controllers/vacaciones.controller", () => {
  const f = (_req, res) => res.json({ exito: true });
  return { obtenerSaldo: f, disponibilidad: f, ocupacion: f, listar: f, obtener: f, crear: f, responder: f, MSG_PROPIA: "x", MSG_SIN_AUTORIDAD: "y" };
});
jest.mock("../models/solicitudVacaciones.model", () => ({ obtenerPorId: jest.fn() }));
jest.mock("../models/empleado.model", () => ({}));

const Modelo = require("../models/vacacionesHistorico.model");
const { reprocesarQuincenas } = require("../services/asistencia/reprocesoQuincenas");
const { auditarImportacion } = require("../utils/auditoriaImportacion");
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

const planCreado = [{ numero: 2, estado: "crear", empleado_id: 7, empleado_nombre: "Ana Prueba", segmentos: [{ estado: "crear", dias: 5 }], avisos: ["saldo negativo en 2025: quedan -2 días (se carga igual)"], futura: true, saldo_negativo: true }];

beforeEach(() => {
  jest.clearAllMocks();
  Modelo.vistaPrevia.mockResolvedValue({ lote_id: LOTE, resumen: {}, filas: [], quincenas: [] });
  Modelo.aplicar.mockResolvedValue({ plan: planCreado, creadas: [{ id: 41, empleado_id: 7 }] });
  Modelo.segmentosDeLote.mockResolvedValue([{ empleado_id: 7, inicio: "2025-03-10", fin: "2025-03-14" }]);
  Modelo.quincenasDeSegmentos.mockResolvedValue([{ id: 4, fecha_inicio: "2026-10-01", fecha_fin: "2026-10-15" }]);
  Modelo.anularLote.mockResolvedValue([{ id: 41, empleado_id: 7, inicio: "2025-03-10", fin: "2025-03-14", dias_a_disfrutar: 5 }]);
  reprocesarQuincenas.mockResolvedValue([{ id: 4, fecha_inicio: "2026-10-01", fecha_fin: "2026-10-15", resultado: "cerrada" }]);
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
  it("responde con la forma de ImportadorArchivo y audita solo conteos e ids", async () => {
    const r = await post({ filas: [{ ...fila, _huella: huella() }], lote_id: LOTE, confirmar: true });
    expect(r.body.datos).toMatchObject({ insertados: 1, duplicados: 0, filas_creadas: 1, dias: 5, futuras: 1, empleados_saldo_negativo: [7], errores: [] });
    expect(r.body.datos.advertencias[0]).toMatchObject({ fila: 2, campo: "fechas" });
    const [, tabla, accion, conteos, registro] = auditarImportacion.mock.calls[0];
    expect([tabla, accion, registro]).toEqual(["solicitudes_vacaciones", "IMPORTAR_VACACIONES", LOTE]);
    expect(accion.length).toBeLessThanOrEqual(20);
    expect(conteos).toMatchObject({ lote_id: LOTE, filas_recibidas: 1, filas_creadas: 1, registros_creados: 1, dias: 5, sin_cambios: 0, errores: 0, futuras: 1, empleados_saldo_negativo: 1, solicitud_ids: [41] });
    expect(JSON.stringify(conteos)).not.toMatch(/7001|Ana|Prueba|2025-03/);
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

describe("quincenas", () => {
  it("400 con lote_id no válido; reprocesa las quincenas del lote y audita reapertura, cierre y resumen sin datos personales", async () => {
    expect((await con("rh_admin")(request(app).post(ENDPOINTS[2][0])).send({ lote_id: "x" })).status).toBe(400);
    const r = await con("rh_admin")(request(app).post(ENDPOINTS[2][0])).send({ lote_id: LOTE });
    expect(r.status).toBe(200);
    expect(r.body.datos.quincenas).toEqual([{ id: 4, fecha_inicio: "2026-10-01", fecha_fin: "2026-10-15", resultado: "cerrada" }]);
    expect(reprocesarQuincenas.mock.calls[0][0]).toMatchObject({ usuarioId: 1, quincenas: [{ id: 4 }] });
    const acciones = auditarImportacion.mock.calls.map((c) => c[2]);
    expect(acciones).toEqual(["REABRIR_PERIODO", "CERRAR_PERIODO", "IMPORTAR_VAC_QUINC"]);
    const resumen = auditarImportacion.mock.calls[2][3];
    expect(resumen).toMatchObject({ lote_id: LOTE, quincenas: 1, cerradas_de_nuevo: 1, abiertas_por_fallo: 0, quincena_ids: [4] });
    expect(JSON.stringify(auditarImportacion.mock.calls.map((c) => c.slice(1)))).not.toMatch(/7001|Ana/);
  });
  it("una quincena que quedó ABIERTA se audita como reapertura sin cierre y se cuenta", async () => {
    reprocesarQuincenas.mockResolvedValue([{ id: 4, resultado: "abierta_recalculo" }, { id: 5, resultado: "ocupado" }]);
    await con("rh_admin")(request(app).post(ENDPOINTS[2][0])).send({ lote_id: LOTE });
    const acciones = auditarImportacion.mock.calls.map((c) => c[2]);
    expect(acciones).toEqual(["REABRIR_PERIODO", "IMPORTAR_VAC_QUINC"]);
    expect(auditarImportacion.mock.calls[1][3]).toMatchObject({ abiertas_por_fallo: 1, sin_tocar: 1, cerradas_de_nuevo: 0 });
  });
});

describe("anular", () => {
  const post = (c) => con("rh_admin")(request(app).post(ENDPOINTS[3][0])).send(c);
  it("exige confirmación y lote_id válido", async () => {
    expect((await post({ lote_id: LOTE })).status).toBe(400);
    expect((await post({ lote_id: "no", confirmar: true })).status).toBe(400);
    expect(Modelo.anularLote).not.toHaveBeenCalled();
  });
  it("anula, audita solo conteos e ids y reprocesa las quincenas que tocaban", async () => {
    const r = await post({ lote_id: LOTE, confirmar: true });
    expect(r.body.datos).toMatchObject({ anuladas: 1 });
    expect(auditarImportacion.mock.calls[0].slice(1, 3)).toEqual(["solicitudes_vacaciones", "ANULAR_VAC_HIST"]);
    expect(auditarImportacion.mock.calls[0][3]).toEqual({ lote_id: LOTE, anuladas: 1, dias: 5, solicitud_ids: [41] });
    expect(Modelo.quincenasDeSegmentos).toHaveBeenCalledWith([{ empleado_id: 7, inicio: "2025-03-10", fin: "2025-03-14" }]);
    expect(reprocesarQuincenas).toHaveBeenCalled();
  });
  it("un lote sin filas vigentes no reprocesa nada", async () => {
    Modelo.anularLote.mockResolvedValue([]);
    const r = await post({ lote_id: LOTE, confirmar: true });
    expect(r.body.datos).toEqual({ anuladas: 0, quincenas: [] });
    expect(reprocesarQuincenas).not.toHaveBeenCalled();
  });
});
