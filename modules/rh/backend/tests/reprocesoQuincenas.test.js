// Reproceso de quincenas cerradas tras el histórico: reabrir -> volver a cerrar con el motor (simulado aquí; el real se verifica contra Postgres en
// scripts/vacaciones/verificar-historico.js). Regla: ante cualquier fallo la quincena queda ABIERTA y se reporta; con el motor ocupado no se toca.
let mockEstado = "abierto";
jest.mock("../../../portal/backend/config/database", () => ({
  grupo: { query: jest.fn(async () => ({ rows: [{ estado: mockEstado }] })) },
}));
jest.mock("../services/asistencia/motorAsistencia", () => ({}));

const { reprocesarQuincenas } = require("../services/asistencia/reprocesoQuincenas");

const Q = [{ id: 4, fecha_inicio: "2026-10-01", fecha_fin: "2026-10-15" }];
const motorBase = (extra = {}) => ({
  reabrirPeriodo: jest.fn(async () => ({ codigo: "ok" })),
  cerrarPeriodo: jest.fn(async () => ({ codigo: "ok" })),
  ...extra,
});
let spy;
beforeEach(() => { mockEstado = "abierto"; spy = jest.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => spy.mockRestore());

it("reabre con el motivo automático y vuelve a cerrar: 'cerrada'", async () => {
  const motor = motorBase();
  const r = await reprocesarQuincenas({ quincenas: Q, usuarioId: 1, motor });
  expect(r).toEqual([{ ...Q[0], resultado: "cerrada" }]);
  expect(motor.reabrirPeriodo).toHaveBeenCalledWith(expect.objectContaining({ id: 4, usuarioId: 1, motivo: "Importación de histórico de vacaciones" }));
  expect(motor.cerrarPeriodo).toHaveBeenCalledWith(expect.objectContaining({ id: 4, usuarioId: 1 }));
});

it("el recálculo falla (la reapertura ya se confirmó): queda ABIERTA, no se intenta cerrar y el reporte no trae texto de PostgreSQL", async () => {
  const motor = motorBase({ reabrirPeriodo: jest.fn(async () => { throw Object.assign(new Error("detalle interno 7001"), { code: "P0001" }); }) });
  const r = await reprocesarQuincenas({ quincenas: Q, usuarioId: 1, motor });
  expect(r[0].resultado).toBe("abierta_recalculo");
  expect(motor.cerrarPeriodo).not.toHaveBeenCalled();
  expect(JSON.stringify(r)).not.toMatch(/7001|detalle interno/);
});

it("la reapertura falla ANTES de confirmarse: la quincena sigue cerrada y se reporta 'sin tocar'", async () => {
  mockEstado = "cerrado";
  const motor = motorBase({ reabrirPeriodo: jest.fn(async () => { throw new Error("x"); }) });
  expect((await reprocesarQuincenas({ quincenas: Q, usuarioId: 1, motor }))[0].resultado).toBe("cerrada_sin_tocar");
});

it("el cierre falla: queda ABIERTA (nunca cerrada a medias)", async () => {
  const motor = motorBase({ cerrarPeriodo: jest.fn(async () => { throw Object.assign(new Error("x"), { code: "P0001" }); }) });
  expect((await reprocesarQuincenas({ quincenas: Q, usuarioId: 1, motor }))[0].resultado).toBe("abierta_cierre");
});

it("días pendientes al cerrar: queda ABIERTA con el conteo", async () => {
  const motor = motorBase({ cerrarPeriodo: jest.fn(async () => ({ codigo: "con_pendientes", pendientes: 3 })) });
  const r = await reprocesarQuincenas({ quincenas: Q, usuarioId: 1, motor });
  expect(r[0]).toMatchObject({ resultado: "abierta_pendientes", detalle: "3 día(s) pendientes" });
});

it("motor ocupado al reabrir: no se toca la quincena (sigue cerrada) y se sigue con las demás", async () => {
  const motor = motorBase({ reabrirPeriodo: jest.fn().mockResolvedValueOnce({ codigo: "ocupado" }).mockResolvedValueOnce({ codigo: "ok" }) });
  const r = await reprocesarQuincenas({ quincenas: [...Q, { id: 5, fecha_inicio: "2026-10-16", fecha_fin: "2026-10-31" }], usuarioId: 1, motor });
  expect(r.map((x) => x.resultado)).toEqual(["ocupado", "cerrada"]);
  expect(motor.cerrarPeriodo).toHaveBeenCalledTimes(1);
});

it("quincena que ya no está cerrada = omitida; sin quincenas no llama al motor", async () => {
  const motor = motorBase({ reabrirPeriodo: jest.fn(async () => ({ codigo: "no_cerrado" })) });
  expect((await reprocesarQuincenas({ quincenas: Q, usuarioId: 1, motor }))[0].resultado).toBe("omitida");
  const vacio = motorBase();
  expect(await reprocesarQuincenas({ quincenas: [], usuarioId: 1, motor: vacio })).toEqual([]);
  expect(vacio.reabrirPeriodo).not.toHaveBeenCalled();
});
