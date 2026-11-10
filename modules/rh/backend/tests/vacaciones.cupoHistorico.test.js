// C-1: los históricos NO cuentan en cupo/ocupación salvo en días desde hoy (los futuros aceptados como aprobados SÍ ocupan cupo). Aquí se prueba la
// consulta que el modelo envía (BD simulada); el comportamiento real con Postgres lo cubre scripts/vacaciones/verificar-historico.js.
jest.mock("../config/database", () => ({ grupo: { query: jest.fn(), connect: jest.fn() } }));
const Solicitud = require("../models/solicitudVacaciones.model");

const cliente = (rows = []) => ({ query: jest.fn(async () => ({ rows })) });
const HOY = "(NOW() AT TIME ZONE 'America/Mexico_City')::date";

describe("ocupacionPorDia", () => {
  it("solo cuenta un día de una fila histórica si es de hoy en adelante; las solicitudes normales cuentan siempre", async () => {
    const c = cliente([{ fecha: "2030-01-07", ocupados: 2 }]);
    const m = await Solicitud.ocupacionPorDia(3, "2030-01-06", "2030-01-10", null, c);
    const sql = c.query.mock.calls[0][0].replace(/\s+/g, " ");
    expect(sql).toContain(`AND (s.origen <> 'historico' OR d.dia::date >= ${HOY})`);
    expect(sql).toContain("s.estatus = 'aprobado'");
    expect(m.get("2030-01-07")).toBe(2);
  });
  it("sigue excluyendo la propia solicitud", async () => {
    const c = cliente();
    await Solicitud.ocupacionPorDia(3, "2030-01-06", "2030-01-10", 9, c);
    expect(c.query.mock.calls[0][0]).toContain("AND s.id <> $4");
    expect(c.query.mock.calls[0][1]).toEqual([3, "2030-01-06", "2030-01-10", 9]);
  });
});

describe("contarSolicitudesEnFecha", () => {
  it("un histórico solo cuenta si la fecha consultada es de hoy en adelante", async () => {
    const c = cliente([{ aprobadas: 1, pendientes: 0 }]);
    await expect(Solicitud.contarSolicitudesEnFecha("2030-01-07", c)).resolves.toEqual({ aprobadas: 1, pendientes: 0 });
    expect(c.query.mock.calls[0][0].replace(/\s+/g, " ")).toContain(`AND (origen <> 'historico' OR $1::date >= ${HOY})`);
  });
});
