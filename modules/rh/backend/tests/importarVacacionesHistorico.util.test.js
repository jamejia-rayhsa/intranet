// Lógica pura de "Importar histórico de vacaciones": validación de filas, partición por año, planificación (reglas, saldos,
// idempotencia, traslapes) y huella de vista previa. Todos los datos son ficticios.
const U = require("../utils/importarVacacionesHistorico");

const UUID = "11111111-1111-4111-8111-111111111111";
const OTRO_UUID = "22222222-2222-4222-8222-222222222222";

const emp = (id, extra = {}) => ({ id, nombre: `Empleado ${id}`, fecha_ingreso: "2020-01-01", fecha_baja: null, estatus: "activo", ...extra });

function contexto({ empleados = [], existentes = {}, noHabiles = [], actividades = {}, anios = [2025, 2026], base = {}, hoy = "2026-11-10", propio = null } = {}) {
  const porNomina = new Map();
  const porCurp = new Map();
  const porNominaSC = new Map();
  for (const e of empleados) {
    if (e.numero_nomina) {
      const l = e.numero_nomina.toLowerCase();
      porNomina.set(l, [...(porNomina.get(l) || []), e]);
      const sc = U.sinCeros(l);
      if (sc) porNominaSC.set(sc, [...(porNominaSC.get(sc) || []), e]);
    }
    if (e.curp) porCurp.set(e.curp.toLowerCase(), [...(porCurp.get(e.curp.toLowerCase()) || []), e]);
  }
  return {
    hoy, empleadoDelUsuario: propio, porNomina, porCurp, porNominaSC,
    existentes: new Map(Object.entries(existentes).map(([k, v]) => [Number(k), v])),
    noHabiles: new Set(noHabiles), actividades: new Map(Object.entries(actividades)), aniosConOficiales: new Set(anios),
    disfrutadosBase: new Map(Object.entries(base)), diasDelPeriodo: (a) => (a <= 0 ? 0 : a === 1 ? 12 : a === 5 ? 20 : 22),
  };
}
const filaOk = (n, nomina, ini, fin, extra = {}) => ({ indice: n - 2, numero: n, fila: { fila: n, numero_nomina: nomina, curp: "", fecha_inicial: ini, fecha_final: fin, observaciones: "", ...extra } });

describe("prepararFilaHistorico", () => {
  const base = { _fila: 2, numero_nomina: "9001", fecha_inicial: "2025-03-10", fecha_final: "2025-03-14" };
  it("acepta nómina o CURP (una basta) y normaliza la CURP", () => {
    expect(U.prepararFilaHistorico(base).fila).toMatchObject({ numero_nomina: "9001", curp: "", fecha_inicial: "2025-03-10" });
    expect(U.prepararFilaHistorico({ ...base, numero_nomina: "", curp: " xxxx000101hdfxxx00 " }).fila.curp).toBe("XXXX000101HDFXXX00");
  });
  it("exige identificador, fechas válidas y fin >= inicio", () => {
    expect(U.prepararFilaHistorico({ ...base, numero_nomina: "" }).error).toMatch(/identificador/);
    expect(U.prepararFilaHistorico({ ...base, fecha_inicial: "" }).error).toMatch(/fecha inicial/);
    expect(U.prepararFilaHistorico({ ...base, fecha_final: "10/03/2025" }).error).toMatch(/AAAA-MM-DD/);
    expect(U.prepararFilaHistorico({ ...base, fecha_final: "2025-02-30" }).error).toMatch(/válidas/);
    expect(U.prepararFilaHistorico({ ...base, fecha_inicial: "2025-03-15" }).error).toMatch(/anterior/);
    expect(U.prepararFilaHistorico({ ...base, fecha_inicial: "2024-01-01", fecha_final: "2025-12-31" }).error).toMatch(/366/);
  });
  it("CURP inválida, nómina con espacios, precisión perdida y valores no textuales son error (no se degradan a vacío)", () => {
    expect(U.prepararFilaHistorico({ ...base, curp: "CORTA" }).error).toMatch(/CURP inválida/);
    expect(U.prepararFilaHistorico({ ...base, numero_nomina: "90 01" }).error).toMatch(/espacios/);
    expect(U.prepararFilaHistorico({ ...base, _precision: ["numero_nomina"] }).error).toMatch(/precisión/);
    expect(U.prepararFilaHistorico({ ...base, numero_nomina: { x: 1 } }).error).toMatch(/no válido/);
    expect(U.prepararFilaHistorico("x").error).toMatch(/formato/);
    expect(U.prepararFilaHistorico({ ...base, observaciones: "x".repeat(501) }).error).toMatch(/Observaciones/);
  });
  it("alcance desde 2025 (M-6): fecha_inicial anterior al 2025-01-01 es error aunque el calendario de ese año exista", () => {
    expect(U.FECHA_MINIMA).toBe("2025-01-01");
    expect(U.prepararFilaHistorico({ ...base, fecha_inicial: "2024-12-30", fecha_final: "2025-01-03" }).error).toMatch(/solo carga el histórico desde 2025/);
    expect(U.prepararFilaHistorico({ ...base, fecha_inicial: "2025-01-01", fecha_final: "2025-01-03" }).error).toBeUndefined();
  });
  it("columna opcional Días: vacía = null; entero (incluido '5.0' de Excel) se conserva; basura, negativos, decimales y >366 son error", () => {
    expect(U.prepararFilaHistorico(base).fila.dias).toBeNull();
    expect(U.prepararFilaHistorico({ ...base, dias: "5" }).fila.dias).toBe(5);
    expect(U.prepararFilaHistorico({ ...base, dias: "5.0" }).fila.dias).toBe(5);
    expect(U.prepararFilaHistorico({ ...base, dias: 0 }).fila.dias).toBe(0);
    for (const malo of ["abc", "-1", "2.5", "367", "1e2", { x: 1 }]) expect(U.prepararFilaHistorico({ ...base, dias: malo }).error).toMatch(/Días/);
  });
  it("la nómina de Excel '101.0' es 101", () => {
    expect(U.prepararFilaHistorico({ ...base, numero_nomina: "101.0" }).fila.numero_nomina).toBe("101");
  });
});

describe("prepararFilasHistorico", () => {
  it("400 de la petición: no arreglo, vacío o sobre el tope", () => {
    expect(U.prepararFilasHistorico(null, 10).error).toMatch(/No se recibieron/);
    expect(U.prepararFilasHistorico([], 10).error).toMatch(/No se recibieron/);
    expect(U.prepararFilasHistorico(new Array(11).fill({}), 10).error).toMatch(/Máximo 10/);
    expect(U.MAX_FILAS_VERIFICAR).toBe(1000);
    expect(U.MAX_FILAS_APLICAR).toBe(200);
  });
  it("conserva el orden, el número de fila del archivo y la huella", () => {
    const { filas } = U.prepararFilasHistorico([
      { _fila: 5, numero_nomina: "1", fecha_inicial: "2025-01-06", fecha_final: "2025-01-07", _huella: "h" },
      { numero_nomina: "" },
    ], 10);
    expect(filas[0]).toMatchObject({ numero: 5, huella: "h" });
    expect(filas[0].fila.fila).toBe(5);
    expect(filas[1]).toMatchObject({ numero: 3 });
    expect(filas[1].error).toBeTruthy();
  });
});

describe("partirPorAnio", () => {
  it("un rango dentro del año es un solo pedazo", () => {
    expect(U.partirPorAnio("2025-03-10", "2025-03-14")).toEqual([{ inicio: "2025-03-10", fin: "2025-03-14", periodo: 2025 }]);
  });
  it("cruce de año: un pedazo por año natural, cada uno con su periodo", () => {
    expect(U.partirPorAnio("2025-12-29", "2026-01-02")).toEqual([
      { inicio: "2025-12-29", fin: "2025-12-31", periodo: 2025 },
      { inicio: "2026-01-01", fin: "2026-01-02", periodo: 2026 },
    ]);
  });
  it("el 31-dic y el 1-ene exactos", () => {
    expect(U.partirPorAnio("2025-12-31", "2026-01-01")).toHaveLength(2);
    expect(U.partirPorAnio("2025-12-31", "2025-12-31")).toHaveLength(1);
  });
});

describe("antiguedadDelPeriodo", () => {
  it("año del periodo menos año de ingreso, mínimo 1; 0 sin fecha de ingreso", () => {
    expect(U.antiguedadDelPeriodo("2020-06-01", 2025)).toBe(5);
    expect(U.antiguedadDelPeriodo("2025-03-10", 2025)).toBe(1);
    expect(U.antiguedadDelPeriodo(null, 2025)).toBe(0);
  });
});

describe("planificar", () => {
  const A = emp(1, { numero_nomina: "7001", curp: "XXXX000101HDFXXX01" });

  it("calcula los días hábiles sin festivos ni descansos otorgados (2025-02-03 festivo)", () => {
    const [r] = U.planificar([filaOk(2, "7001", "2025-02-03", "2025-02-07")], contexto({ empleados: [A], noHabiles: ["2025-02-03"] }));
    expect(r.estado).toBe("crear");
    expect(r.segmentos[0]).toMatchObject({ dias: 4, periodo: 2025, antiguedad: 5, dias_periodo: 20, saldo_antes: 20, saldo_despues: 16 });
  });

  it("cruce de año: dos segmentos con su periodo, días y saldo por año", () => {
    const [r] = U.planificar([filaOk(2, "7001", "2025-12-29", "2026-01-02")], contexto({ empleados: [A], noHabiles: ["2026-01-01"] }));
    expect(r.segmentos.map((s) => [s.periodo, s.dias])).toEqual([[2025, 3], [2026, 1]]);
    expect(r.avisos.some((a) => /cruza el cambio de año/.test(a))).toBe(true);
  });

  it("un tramo sin días hábiles no se carga pero el resto sí; todo sin hábiles es error", () => {
    const ctx = contexto({ empleados: [A], noHabiles: ["2026-01-01"] });
    const [r1] = U.planificar([filaOk(2, "7001", "2025-12-31", "2026-01-01")], ctx);
    expect(r1.estado).toBe("crear");
    expect(r1.segmentos.map((s) => s.estado)).toEqual(["crear", "sin_habiles"]);
    const [r2] = U.planificar([filaOk(2, "7001", "2025-02-08", "2025-02-09")], ctx);
    expect(r2.estado).toBe("error");
    expect(r2.motivo).toMatch(/ningún día hábil/);
  });

  it("idempotencia: la misma fila histórica ya cargada es 'omitir' (incluido el cruce de año)", () => {
    const existentes = { 1: [{ inicio: "2025-12-29", fin: "2025-12-31", origen: "historico", estatus: "aprobado" }, { inicio: "2026-01-01", fin: "2026-01-02", origen: "historico", estatus: "aprobado" }] };
    const [r] = U.planificar([filaOk(2, "7001", "2025-12-29", "2026-01-02")], contexto({ empleados: [A], existentes }));
    expect(r.estado).toBe("omitir");
    expect(U.resumirPlan([r])).toMatchObject({ omitir: 1, crear: 0, registros: 0 });
  });

  it("traslape con solicitud existente (pendiente o aprobada normal o histórica distinta) = error", () => {
    for (const ex of [{ inicio: "2025-03-12", fin: "2025-03-20", origen: "solicitud", estatus: "pendiente" }, { inicio: "2025-03-10", fin: "2025-03-11", origen: "historico", estatus: "aprobado" }, { inicio: "2025-03-10", fin: "2025-03-14", origen: "solicitud", estatus: "aprobado" }]) {
      const [r] = U.planificar([filaOk(2, "7001", "2025-03-10", "2025-03-14")], contexto({ empleados: [A], existentes: { 1: [ex] } }));
      expect(r.estado).toBe("error");
      expect(r.motivo).toMatch(/traslapa con una solicitud/);
    }
  });

  it("traslape dentro del archivo: la SEGUNDA fila es el error y no consume saldo", () => {
    const rs = U.planificar([filaOk(2, "7001", "2025-03-10", "2025-03-14"), filaOk(3, "7001", "2025-03-14", "2025-03-18")], contexto({ empleados: [A] }));
    expect(rs.map((r) => r.estado)).toEqual(["crear", "error"]);
    expect(rs[1].motivo).toMatch(/fila 2 del archivo/);
  });

  it("una fila con error no bloquea a las demás ni deja segmentos aceptados", () => {
    const rs = U.planificar([
      filaOk(2, "7001", "2025-03-10", "2025-03-14", { observaciones: "" }),
      { indice: 1, numero: 3, error: "Falta la fecha inicial" },
      filaOk(4, "7001", "2025-04-07", "2025-04-08"),
    ], contexto({ empleados: [A] }));
    expect(rs.map((r) => r.estado)).toEqual(["crear", "error", "crear"]);
  });

  it("vigencia: antes del ingreso = error; después de la baja = error; de baja dentro de su vigencia = crear", () => {
    const B = emp(2, { numero_nomina: "7002", fecha_ingreso: "2025-03-10" });
    const C = emp(3, { numero_nomina: "7003", fecha_baja: "2025-10-31", estatus: "baja" });
    const ctx = contexto({ empleados: [B, C] });
    const [a, b, c] = U.planificar([filaOk(2, "7002", "2025-03-03", "2025-03-05"), filaOk(3, "7003", "2025-11-03", "2025-11-04"), filaOk(4, "7003", "2025-10-27", "2025-10-31")], ctx);
    expect(a.estado).toBe("error"); expect(a.motivo).toMatch(/fecha de ingreso/);
    expect(b.estado).toBe("error"); expect(b.motivo).toMatch(/fecha de baja/);
    expect(c.estado).toBe("crear");
  });

  it("sin fecha de ingreso: advertencia (antigüedad 0), no error", () => {
    const [r] = U.planificar([filaOk(2, "7001", "2025-03-10", "2025-03-14")], contexto({ empleados: [emp(1, { numero_nomina: "7001", fecha_ingreso: null })] }));
    expect(r.estado).toBe("crear");
    expect(r.avisos.some((a) => /fecha de ingreso/.test(a))).toBe(true);
    expect(r.segmentos[0].antiguedad).toBe(0);
  });

  it("saldo negativo = advertencia y se carga; en orden cronológico y sumando lo ya aprobado", () => {
    const ctx = contexto({ empleados: [A], base: { "1:2025": 10 } }); // 20 - 10 = 10 de saldo
    const rs = U.planificar([filaOk(2, "7001", "2025-08-04", "2025-08-08"), filaOk(3, "7001", "2025-06-02", "2025-06-13")], ctx);
    // cronológico: junio (10 días hábiles) deja 0; agosto (5) deja -5
    expect(rs[1].segmentos[0]).toMatchObject({ saldo_antes: 10, saldo_despues: 0, dias_disfrutados: 10 });
    expect(rs[0].segmentos[0]).toMatchObject({ saldo_antes: 0, saldo_despues: -5, dias_disfrutados: 20 });
    expect(rs[0].saldo_negativo).toBe(true);
    expect(rs[0].avisos.some((a) => /saldo negativo/.test(a))).toBe(true);
    expect(rs[1].saldo_negativo).toBe(false);
    expect(U.resumirPlan(rs).empleados_saldo_negativo).toBe(1);
  });

  it("fechas futuras se aceptan y se marcan", () => {
    const [r] = U.planificar([filaOk(2, "7001", "2026-12-14", "2026-12-18")], contexto({ empleados: [A] }));
    expect(r.estado).toBe("crear");
    expect(r.futura).toBe(true);
    expect(U.resumirPlan([r]).futuras).toBe(1);
    const [p] = U.planificar([filaOk(2, "7001", "2026-11-09", "2026-11-12")], contexto({ empleados: [A] }));
    expect(p.futura).toBe(true); // termina en el futuro
    const [pasada] = U.planificar([filaOk(2, "7001", "2026-11-02", "2026-11-06")], contexto({ empleados: [A] }));
    expect(pasada.futura).toBe(false);
  });

  it("columna Días (C-2): si difiere del cálculo del servidor es ADVERTENCIA con ambos valores y manda el servidor; si coincide o falta no avisa", () => {
    const ctx = contexto({ empleados: [A], noHabiles: ["2025-02-03"] }); // 3-feb festivo: 4 hábiles
    const [dif, igual, sin, cero] = U.planificar([
      filaOk(2, "7001", "2025-02-03", "2025-02-07", { dias: 5 }),
      filaOk(3, "7001", "2025-03-10", "2025-03-14", { dias: 5 }),
      filaOk(4, "7001", "2025-04-07", "2025-04-08", { dias: null }),
      filaOk(5, "7001", "2025-05-05", "2025-05-05", { dias: 0 }),
    ], ctx);
    expect(dif.estado).toBe("crear");
    expect(dif.segmentos[0].dias).toBe(4);
    expect(dif.avisos.some((a) => /el archivo dice 5 días y el servidor calculó 4/.test(a))).toBe(true);
    expect(igual.avisos.some((a) => /el archivo dice/.test(a))).toBe(false);
    expect(sin.avisos.some((a) => /el archivo dice/.test(a))).toBe(false);
    expect(cero.avisos.some((a) => /el archivo dice 0 días y el servidor calculó 1/.test(a))).toBe(true);
  });
  it("Días de un cruce de año se compara contra la SUMA de los tramos", () => {
    const [r] = U.planificar([filaOk(2, "7001", "2025-12-29", "2026-01-02", { dias: 4 })], contexto({ empleados: [A], noHabiles: ["2026-01-01"] }));
    expect(r.avisos.some((a) => /el archivo dice/.test(a))).toBe(false); // 3 + 1 = 4
  });
  it("año sin festivos oficiales cargados = error (no se calcularían bien los días)", () => {
    const [r] = U.planificar([filaOk(2, "7001", "2024-05-06", "2024-05-07")], contexto({ empleados: [A], anios: [2025] }));
    expect(r.estado).toBe("error");
    expect(r.motivo).toMatch(/festivos oficiales de 2024/);
  });

  it("Día Actividad Empresa en el rango: advertencia, no bloquea", () => {
    const [r] = U.planificar([filaOk(2, "7001", "2025-03-10", "2025-03-14")], contexto({ empleados: [A], actividades: { "2025-03-12": "Evento" } }));
    expect(r.estado).toBe("crear");
    expect(r.avisos.some((a) => /Día Actividad Empresa/.test(a))).toBe(true);
  });

  describe("identificación del empleado", () => {
    const B = emp(2, { numero_nomina: "7002", curp: "XXXX000101HDFXXX02" });
    const F = emp(3, { numero_nomina: "0123" });
    const ctx = () => contexto({ empleados: [A, B, F] });
    it("por nómina, por CURP, o por las dos si apuntan al mismo empleado", () => {
      const rs = U.planificar([
        filaOk(2, "7001", "2025-03-10", "2025-03-10"),
        filaOk(3, "", "2025-03-11", "2025-03-11", { curp: "XXXX000101HDFXXX01" }),
        filaOk(4, "7001", "2025-03-12", "2025-03-12", { curp: "XXXX000101HDFXXX01" }),
      ], ctx());
      expect(rs.map((r) => r.estado)).toEqual(["crear", "crear", "crear"]);
      expect(rs.every((r) => r.empleado_id === 1)).toBe(true);
    });
    it("nómina y CURP de personas distintas = error", () => {
      const [r] = U.planificar([filaOk(2, "7001", "2025-03-10", "2025-03-10", { curp: "XXXX000101HDFXXX02" })], ctx());
      expect(r.estado).toBe("error");
      expect(r.motivo).toMatch(/distintos/);
    });
    it("no existe, o la CURP no existe aunque la nómina sí = error", () => {
      expect(U.planificar([filaOk(2, "99999", "2025-03-10", "2025-03-10")], ctx())[0].motivo).toMatch(/No se encontró/);
      expect(U.planificar([filaOk(2, "7001", "2025-03-10", "2025-03-10", { curp: "XXXX000101HDFXXX99" })], ctx())[0].estado).toBe("error");
    });
    it("ceros a la izquierda: '123' no es '0123' (posible duplicado), '0123' exacta sí", () => {
      expect(U.planificar([filaOk(2, "123", "2025-03-10", "2025-03-10")], ctx())[0].motivo).toMatch(/ceros a la izquierda/);
      expect(U.planificar([filaOk(2, "0123", "2025-03-10", "2025-03-10")], ctx())[0].estado).toBe("crear");
    });
    it("coincidencia múltiple = error", () => {
      const dup = contexto({ empleados: [emp(1, { numero_nomina: "7001" }), emp(9, { numero_nomina: "7001" })] });
      expect(U.planificar([filaOk(2, "7001", "2025-03-10", "2025-03-10")], dup)[0].motivo).toMatch(/coincide con 2 empleados/);
    });
    it("el empleado del propio usuario que importa = error", () => {
      const [r] = U.planificar([filaOk(2, "7001", "2025-03-10", "2025-03-10")], contexto({ empleados: [A], propio: 1 }));
      expect(r.estado).toBe("error");
      expect(r.motivo).toMatch(/propio/);
    });
  });

  it("ningún mensaje de error ni aviso repite la nómina ni la CURP del archivo", () => {
    const rs = U.planificar([
      filaOk(2, "99999", "2025-03-10", "2025-03-10"),
      filaOk(3, "7001", "2025-03-10", "2025-03-14", { curp: "XXXX000101HDFXXX01" }),
      filaOk(4, "7001", "2025-03-12", "2025-03-14", { curp: "XXXX000101HDFXXX01" }),
    ], contexto({ empleados: [A] }));
    const texto = JSON.stringify(rs.map((r) => [r.motivo, r.avisos]));
    expect(texto).not.toMatch(/99999|7001|XXXX000101/);
  });
});

describe("resumirPlan", () => {
  it("cuenta filas, registros, días, futuras y empleados con saldo negativo (sin repetir empleado)", () => {
    const A = emp(1, { numero_nomina: "7001" });
    const rs = U.planificar([filaOk(2, "7001", "2025-01-06", "2025-01-31"), filaOk(3, "7001", "2025-04-01", "2025-04-30"), filaOk(4, "0", "2025-01-06", "2025-01-06")], contexto({ empleados: [A] }));
    const r = U.resumirPlan(rs);
    expect(r).toMatchObject({ filas: 3, crear: 2, error: 1, registros: 2, empleados_saldo_negativo: 1 });
    expect(r.dias).toBe(rs[0].segmentos[0].dias + rs[1].segmentos[0].dias);
  });
});

describe("huella de vista previa", () => {
  const fila = { fila: 2, numero_nomina: "7001", curp: "", fecha_inicial: "2025-03-10", fecha_final: "2025-03-14", observaciones: "" };
  it("es válida para el mismo usuario, lote y fila", () => {
    const h = U.crearHuella(5, UUID, fila);
    expect(U.huellaValida(5, UUID, fila, h)).toBe(true);
  });
  it("cualquier cambio la invalida: fila, usuario, lote", () => {
    const h = U.crearHuella(5, UUID, fila);
    expect(U.huellaValida(5, UUID, { ...fila, fecha_final: "2025-03-15" }, h)).toBe(false);
    expect(U.huellaValida(5, UUID, { ...fila, numero_nomina: "7002" }, h)).toBe(false);
    expect(U.huellaValida(5, UUID, { ...fila, observaciones: "x" }, h)).toBe(false);
    expect(U.huellaValida(6, UUID, fila, h)).toBe(false);
    expect(U.huellaValida(5, OTRO_UUID, fila, h)).toBe(false);
  });
  it("incluye la columna Días en la firma: cambiarla invalida la huella", () => {
    const h = U.crearHuella(5, UUID, { ...fila, dias: 5 });
    expect(U.huellaValida(5, UUID, { ...fila, dias: 5 }, h)).toBe(true);
    expect(U.huellaValida(5, UUID, { ...fila, dias: 6 }, h)).toBe(false);
    expect(U.huellaValida(5, UUID, { ...fila, dias: null }, h)).toBe(false);
  });
  it("la clave se DERIVA con etiqueta propia (importar-vacaciones-historico-v1): una huella firmada con el secreto crudo o con otra etiqueta no vale, y un secreto dedicado cambia la clave", () => {
    const crypto = require("crypto");
    const prev = { jwt: process.env.SUPABASE_JWT_SECRET, ded: process.env.VACACIONES_HISTORICO_HUELLA_SECRET };
    process.env.SUPABASE_JWT_SECRET = "secreto-de-prueba-largo-0123456789";
    delete process.env.VACACIONES_HISTORICO_HUELLA_SECRET;
    try {
      const vence = Date.now() + 60000;
      const payload = `${vence}|${JSON.stringify([5, UUID, 2, "7001", "", "2025-03-10", "2025-03-14", null, ""])}`;
      const conCrudo = `${vence}.${crypto.createHmac("sha256", process.env.SUPABASE_JWT_SECRET).update(payload).digest("hex")}`;
      expect(U.huellaValida(5, UUID, fila, conCrudo)).toBe(false);
      const clave = crypto.createHmac("sha256", process.env.SUPABASE_JWT_SECRET).update("importar-vacaciones-historico-v1").digest();
      const derivada = `${vence}.${crypto.createHmac("sha256", clave).update(payload).digest("hex")}`;
      expect(U.huellaValida(5, UUID, fila, derivada)).toBe(true);
      const h = U.crearHuella(5, UUID, fila);
      process.env.VACACIONES_HISTORICO_HUELLA_SECRET = "otro-secreto-dedicado-0123456789";
      expect(U.huellaValida(5, UUID, fila, h)).toBe(false);
    } finally {
      if (prev.jwt === undefined) delete process.env.SUPABASE_JWT_SECRET; else process.env.SUPABASE_JWT_SECRET = prev.jwt;
      if (prev.ded === undefined) delete process.env.VACACIONES_HISTORICO_HUELLA_SECRET; else process.env.VACACIONES_HISTORICO_HUELLA_SECRET = prev.ded;
    }
  });
  it("caduca a los 30 minutos y rechaza basura", () => {
    const t0 = 1_700_000_000_000;
    const h = U.crearHuella(5, UUID, fila, t0);
    expect(U.huellaValida(5, UUID, fila, h, t0 + U.VIGENCIA_MS - 1)).toBe(true);
    expect(U.huellaValida(5, UUID, fila, h, t0 + U.VIGENCIA_MS + 1)).toBe(false);
    for (const x of [undefined, null, "", "x", "1.zz", "9999999999999.00", 5]) expect(U.huellaValida(5, UUID, fila, x)).toBe(false);
    expect(U.huellaValida(5, "no-uuid", fila, h)).toBe(false);
    // caducidad alargada a mano: la firma ya no coincide
    const [, firma] = h.split(".");
    expect(U.huellaValida(5, UUID, fila, `${t0 + 99 * U.VIGENCIA_MS}.${firma}`, t0 + U.VIGENCIA_MS + 1)).toBe(false);
  });
});
