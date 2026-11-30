// Reproceso REINTENTABLE de quincenas cerradas tras el histórico: reabrir -> volver a cerrar con el motor (simulado aquí; el real se verifica contra
// Postgres en scripts/vacaciones/verificar-historico.js) con el estado persistido en un repositorio en memoria. Regla: ante cualquier fallo la
// quincena queda ABIERTA y se reporta; con el motor ocupado no se toca; todo lo no terminado se reintenta; nunca se cierra una quincena que no
// abrió la importación; el flag no_cerrar_automatico se restaura al cerrar.
jest.mock("../../../portal/backend/config/database", () => ({ grupo: { query: jest.fn() } }));
jest.mock("../services/asistencia/motorAsistencia", () => ({}));

const { reprocesarPendientes, registrarQuincenas, quedanPendientes, ErrorReprocesoEnCurso, MAX_POR_LLAMADA } = require("../services/asistencia/reprocesoQuincenas");

const L = "66666666-6666-4666-8666-666666666666";
const MOTIVO = "Importación de histórico de vacaciones";
// Repositorio en memoria: filas del lote y periodos (estado + flag)
function crearRepo({ filas, periodos }) {
  const estado = { filas: filas.map((f) => ({ lote_importacion: L, no_cerrar_previo: null, intentos: 0, ...f })), periodos: { ...periodos }, flags: [], candado: false };
  return {
    estado,
    bloquear: async () => { if (estado.candado) return false; estado.candado = true; return true; },
    liberar: async () => { estado.candado = false; },
    // misma regla que el SQL: sin lote = todo lo no terminal; con lote = todas las del lote; orden por intentos y luego por periodo
    listar: async (lote) => estado.filas.filter((f) => (lote ? f.lote_importacion === lote : !["cerrada", "omitida"].includes(f.estado))).map((f) => ({ ...f, fecha_inicio: "2026-10-01", fecha_fin: "2026-10-15" })).sort((a, b) => a.intentos - b.intentos || a.periodo_id - b.periodo_id),
    estadoPeriodo: async (id) => (estado.periodos[id] ? { ...estado.periodos[id] } : null),
    marcar: async (lote, id, e, { noCerrarPrevio, detalle, intento } = {}) => {
      const f = estado.filas.find((x) => x.lote_importacion === lote && x.periodo_id === id);
      f.estado = e; f.detalle = detalle || null;
      if (noCerrarPrevio !== undefined && noCerrarPrevio !== null) f.no_cerrar_previo = noCerrarPrevio;
      if (intento) f.intentos++;
    },
    restaurarFlag: async (id, v) => { estado.flags.push([id, v]); if (estado.periodos[id].estado === "cerrado") estado.periodos[id].no_cerrar_automatico = v; },
  };
}
// Motor simulado con el mismo contrato que el real: reabrir deja abierta con flag true; cerrar la cierra
function crearMotor(repo, { reabrir, cerrar } = {}) {
  const p = (id) => repo.estado.periodos[id];
  return {
    reabrirPeriodo: jest.fn(async ({ id }) => {
      if (reabrir) { const r = await reabrir(id, p(id)); if (r) return r; }
      if (p(id).estado !== "cerrado") return { codigo: "no_cerrado" };
      p(id).estado = "abierto"; p(id).no_cerrar_automatico = true; p(id).reabierto_motivo = MOTIVO;
      return { codigo: "ok" };
    }),
    cerrarPeriodo: jest.fn(async ({ id }) => {
      if (cerrar) { const r = await cerrar(id, p(id)); if (r) return r; }
      if (p(id).estado === "cerrado") return { codigo: "ya_cerrado" };
      p(id).estado = "cerrado";
      return { codigo: "ok" };
    }),
  };
}
const una = (extra = {}, periodo = {}) => crearRepo({ filas: [{ periodo_id: 4, estado: "pendiente", ...extra }], periodos: { 4: { estado: "cerrado", no_cerrar_automatico: false, ...periodo } } });
let spy;
beforeEach(() => { spy = jest.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => spy.mockRestore());

it("reabre con el motivo automático, vuelve a cerrar y RESTAURA no_cerrar_automatico al valor previo", async () => {
  const repo = una({}, { no_cerrar_automatico: false });
  const motor = crearMotor(repo);
  const r = await reprocesarPendientes({ loteId: L, usuarioId: 1, motor, repo });
  expect(r[0]).toMatchObject({ id: 4, resultado: "cerrada", actuada: true });
  expect(motor.reabrirPeriodo).toHaveBeenCalledWith(expect.objectContaining({ id: 4, usuarioId: 1, motivo: "Importación de histórico de vacaciones" }));
  expect(repo.estado.periodos[4]).toMatchObject({ estado: "cerrado", no_cerrar_automatico: false });
  expect(repo.estado.filas[0]).toMatchObject({ estado: "cerrada", no_cerrar_previo: false, intentos: 1 });
});

it("respeta un no_cerrar_automatico previo en true (lo restaura a true)", async () => {
  const repo = una({}, { no_cerrar_automatico: true });
  await reprocesarPendientes({ loteId: L, usuarioId: 1, motor: crearMotor(repo), repo });
  expect(repo.estado.periodos[4].no_cerrar_automatico).toBe(true);
});

it("el recálculo falla (la reapertura ya se confirmó): queda ABIERTA, no se cierra y se reporta sin texto de PostgreSQL; el reintento la cierra", async () => {
  const repo = una();
  let falla = true;
  const motor = crearMotor(repo, { reabrir: async (id, per) => { if (falla) { per.estado = "abierto"; per.no_cerrar_automatico = true; per.reabierto_motivo = MOTIVO; throw Object.assign(new Error("detalle interno 7001"), { code: "P0001" }); } } });
  const r1 = await reprocesarPendientes({ loteId: L, usuarioId: 1, motor, repo });
  expect(r1[0].resultado).toBe("abierta_recalculo");
  expect(motor.cerrarPeriodo).not.toHaveBeenCalled();
  expect(JSON.stringify(r1)).not.toMatch(/7001|detalle interno/);
  expect(quedanPendientes(r1)).toBe(true);
  falla = false;
  const r2 = await reprocesarPendientes({ loteId: L, usuarioId: 1, motor, repo });
  expect(r2[0].resultado).toBe("cerrada");
  expect(repo.estado.periodos[4]).toMatchObject({ estado: "cerrado", no_cerrar_automatico: false }); // el valor previo (false), no el true de la reapertura
  expect(quedanPendientes(r2)).toBe(false);
});

it("la reapertura falla ANTES de confirmarse: sigue cerrada ('sin tocar') y se puede reintentar", async () => {
  const repo = una();
  const motor = crearMotor(repo, { reabrir: async () => { throw new Error("x"); } });
  expect((await reprocesarPendientes({ loteId: L, usuarioId: 1, motor, repo }))[0].resultado).toBe("cerrada_sin_tocar");
  expect(repo.estado.periodos[4].estado).toBe("cerrado");
  expect(repo.estado.filas[0].estado).toBe("cerrada_sin_tocar");
});

it("el cierre falla: queda ABIERTA (flag true, nunca cerrada a medias) y el reintento la retoma SIN reabrir", async () => {
  const repo = una();
  let falla = true;
  const motor = crearMotor(repo, { cerrar: async () => { if (falla) throw Object.assign(new Error("x"), { code: "P0001" }); } });
  const r1 = await reprocesarPendientes({ loteId: L, usuarioId: 1, motor, repo });
  expect(r1[0].resultado).toBe("abierta_cierre");
  expect(repo.estado.periodos[4]).toMatchObject({ estado: "abierto", no_cerrar_automatico: true });
  falla = false;
  const r2 = await reprocesarPendientes({ loteId: L, usuarioId: 1, motor, repo });
  expect(r2[0].resultado).toBe("cerrada");
  expect(motor.reabrirPeriodo).toHaveBeenCalledTimes(1); // solo la primera vez
  expect(repo.estado.periodos[4].no_cerrar_automatico).toBe(false);
});

it("días pendientes al cerrar: queda ABIERTA con el conteo y se reintenta", async () => {
  const repo = una();
  const motor = crearMotor(repo, { cerrar: async () => ({ codigo: "con_pendientes", pendientes: 3 }) });
  const r = await reprocesarPendientes({ loteId: L, usuarioId: 1, motor, repo });
  expect(r[0]).toMatchObject({ resultado: "abierta_pendientes", detalle: "3 día(s) pendientes" });
});

it("motor ocupado al reabrir: no se toca (sigue cerrada), queda 'ocupado' y el reintento la procesa", async () => {
  const repo = una();
  let ocupado = true;
  const motor = crearMotor(repo, { reabrir: async () => (ocupado ? { codigo: "ocupado" } : null) });
  expect((await reprocesarPendientes({ loteId: L, usuarioId: 1, motor, repo }))[0].resultado).toBe("ocupado");
  expect(repo.estado.periodos[4].estado).toBe("cerrado");
  ocupado = false;
  expect((await reprocesarPendientes({ loteId: L, usuarioId: 1, motor, repo }))[0].resultado).toBe("cerrada");
});

it("el proceso murió DESPUÉS de reabrir y ANTES de anotarlo ('reabriendo' con la quincena abierta): se retoma y se cierra", async () => {
  const repo = una({ estado: "reabriendo", no_cerrar_previo: false }, { estado: "abierto", no_cerrar_automatico: true, reabierto_motivo: MOTIVO });
  const motor = crearMotor(repo);
  expect((await reprocesarPendientes({ loteId: L, usuarioId: 1, motor, repo }))[0].resultado).toBe("cerrada");
  expect(motor.reabrirPeriodo).not.toHaveBeenCalled();
});

it("R2-2: una quincena ABIERTA sin el motivo de la importación (RH) NUNCA se cierra, ni siquiera estando en abierta_*/reabriendo: queda 'pendiente' (no terminal)", async () => {
  for (const estadoFila of ["pendiente", "reabriendo", "abierta_cierre", "abierta_recalculo", "reabierta"]) {
    const repo = una({ estado: estadoFila }, { estado: "abierto", no_cerrar_automatico: true, reabierto_motivo: "Corrección manual de RH por el cierre" });
    const motor = crearMotor(repo);
    const r = await reprocesarPendientes({ loteId: L, usuarioId: 1, motor, repo });
    expect(r[0].resultado).toBe("pendiente");
    expect(r[0].detalle).toMatch(/abierta por otra razón/);
    expect(motor.cerrarPeriodo).not.toHaveBeenCalled();
    expect(motor.reabrirPeriodo).not.toHaveBeenCalled();
    expect(repo.estado.periodos[4].estado).toBe("abierto");
    expect(quedanPendientes(r)).toBe(true);
  }
});

it("R2-3: 'omitida' ya no es lo normal: solo la quincena inexistente; una abierta por RH se reintenta y, cuando RH la cierra, se reabre, recalcula y cierra", async () => {
  const repo = una({ estado: "pendiente" }, { estado: "abierto", no_cerrar_automatico: true, reabierto_motivo: "RH" });
  const motor = crearMotor(repo);
  expect((await reprocesarPendientes({ loteId: L, usuarioId: 1, motor, repo }))[0].resultado).toBe("pendiente");
  repo.estado.periodos[4].estado = "cerrado"; // RH la cerró
  expect((await reprocesarPendientes({ loteId: L, usuarioId: 1, motor, repo }))[0].resultado).toBe("cerrada");
  expect(motor.reabrirPeriodo).toHaveBeenCalledTimes(1);
  const sinPeriodo = crearRepo({ filas: [{ periodo_id: 9, estado: "pendiente" }], periodos: {} });
  expect((await reprocesarPendientes({ loteId: L, usuarioId: 1, motor: crearMotor(sinPeriodo), repo: sinPeriodo }))[0].resultado).toBe("omitida");
});

it("R2-3: DOS LOTES sobre la misma quincena: el segundo no la cierra a medias ni la da por resuelta; ambos terminan 'cerrada' con datos de los dos", async () => {
  const L2 = "88888888-8888-4888-8888-888888888888";
  const repo = crearRepo({
    filas: [{ periodo_id: 4, estado: "pendiente" }, { periodo_id: 4, estado: "pendiente", lote_importacion: L2 }],
    periodos: { 4: { estado: "cerrado", no_cerrar_automatico: false } },
  });
  const motor = crearMotor(repo);
  const r = await reprocesarPendientes({ loteId: null, usuarioId: 1, motor, repo });
  expect(r.map((x) => x.resultado)).toEqual(["cerrada", "cerrada"]);
  // la 2.ª vio la quincena ya cerrada por la 1.ª: la reabrió y recalculó otra vez (nada queda sin recalcular), no la saltó
  expect(motor.reabrirPeriodo).toHaveBeenCalledTimes(2);
  expect(repo.estado.periodos[4]).toEqual({ estado: "cerrado", no_cerrar_automatico: false, reabierto_motivo: MOTIVO });
});

it("R2-3: la serialización es por candado de BASE (repo.bloquear), no por proceso: con el candado tomado por otro proceso/réplica = 409 y no se toca nada", async () => {
  const repo = una();
  repo.estado.candado = true; // otro proceso lo tiene
  const motor = crearMotor(repo);
  await expect(reprocesarPendientes({ loteId: L, usuarioId: 1, motor, repo })).rejects.toBeInstanceOf(ErrorReprocesoEnCurso);
  expect(motor.reabrirPeriodo).not.toHaveBeenCalled();
  repo.estado.candado = false;
  await expect(reprocesarPendientes({ loteId: L, usuarioId: 1, motor, repo })).resolves.toBeTruthy();
  expect(repo.estado.candado).toBe(false); // se libera siempre, también ante errores
  const roto = una();
  const motorRoto = crearMotor(roto, { reabrir: async () => { throw new Error("x"); } });
  await reprocesarPendientes({ loteId: L, usuarioId: 1, motor: motorRoto, repo: roto });
  expect(roto.estado.candado).toBe(false);
});

it("R2-4: procesa como máximo MAX_POR_LLAMADA quincenas por llamada (las de menos intentos primero) y devuelve el resto sin tocar; varias llamadas terminan todo", async () => {
  const filas = Array.from({ length: 8 }, (_, i) => ({ periodo_id: i + 1, estado: "pendiente" }));
  const periodos = Object.fromEntries(filas.map((f) => [f.periodo_id, { estado: "cerrado", no_cerrar_automatico: false }]));
  const repo = crearRepo({ filas, periodos });
  const motor = crearMotor(repo);
  expect(MAX_POR_LLAMADA).toBe(3);
  const r1 = await reprocesarPendientes({ loteId: L, usuarioId: 1, motor, repo });
  expect(r1.filter((x) => x.actuada).length).toBe(3);
  expect(r1.filter((x) => !x.actuada && x.resultado === "pendiente").length).toBe(5);
  expect(motor.reabrirPeriodo).toHaveBeenCalledTimes(3);
  expect(quedanPendientes(r1)).toBe(true);
  let r = r1;
  for (let i = 0; i < 4 && quedanPendientes(r); i++) r = await reprocesarPendientes({ loteId: L, usuarioId: 1, motor, repo });
  expect(r.every((x) => x.resultado === "cerrada")).toBe(true);
  expect(motor.reabrirPeriodo).toHaveBeenCalledTimes(8); // cada quincena una sola vez: sin duplicar trabajo
});

it("R2-4: una quincena atorada (motor ocupado) rota la cola: sube sus intentos y no acapara las 3 de cada llamada", async () => {
  const filas = Array.from({ length: 5 }, (_, i) => ({ periodo_id: i + 1, estado: "pendiente" }));
  const periodos = Object.fromEntries(filas.map((f) => [f.periodo_id, { estado: "cerrado", no_cerrar_automatico: false }]));
  const repo = crearRepo({ filas, periodos });
  const motor = crearMotor(repo, { reabrir: async (id) => (id <= 3 ? { codigo: "ocupado" } : null) });
  await reprocesarPendientes({ loteId: L, usuarioId: 1, motor, repo }); // 1,2,3 ocupadas
  const r2 = await reprocesarPendientes({ loteId: L, usuarioId: 1, motor, repo }); // ahora le toca a 4 y 5
  expect(r2.filter((x) => x.id >= 4).every((x) => x.resultado === "cerrada")).toBe(true);
});

it("sin lote_id reintenta lo pendiente de TODOS los lotes y deja intactas las terminadas (actuada: false)", async () => {
  const repo = crearRepo({
    filas: [{ periodo_id: 4, estado: "ocupado" }, { periodo_id: 5, estado: "cerrada" }, { periodo_id: 6, estado: "abierta_cierre", lote_importacion: "77777777-7777-4777-8777-777777777777" }],
    periodos: { 4: { estado: "cerrado", no_cerrar_automatico: false }, 5: { estado: "cerrado", no_cerrar_automatico: false }, 6: { estado: "abierto", no_cerrar_automatico: true, reabierto_motivo: MOTIVO } },
  });
  const motor = crearMotor(repo);
  const r = await reprocesarPendientes({ loteId: null, usuarioId: 1, motor, repo });
  expect(r.map((x) => [x.id, x.resultado])).toEqual([[4, "cerrada"], [6, "cerrada"]]);
  const r5 = await reprocesarPendientes({ loteId: L, usuarioId: 1, motor, repo });
  expect(r5.find((x) => x.id === 5)).toMatchObject({ resultado: "cerrada", actuada: false });
});

it("registrarQuincenas: inserta pendientes en la transacción y solo reabre las terminadas (no pisa las que van a medias)", async () => {
  const cliente = { query: jest.fn(async () => ({ rows: [] })) };
  await registrarQuincenas(cliente, L, [{ id: 4 }, { id: 5 }]);
  const [sql, params] = cliente.query.mock.calls[0];
  expect(params).toEqual([L, [4, 5]]);
  expect(sql).toMatch(/ON CONFLICT \(lote_importacion, periodo_id\) DO UPDATE/);
  expect(sql).toMatch(/WHERE vacaciones_historico_quincenas\.estado IN \('cerrada', 'omitida'\)/);
  await registrarQuincenas(cliente, L, []);
  expect(cliente.query).toHaveBeenCalledTimes(1);
});
