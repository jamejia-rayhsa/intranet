// Utils puros del frontend de "Importar histórico de vacaciones" (se evalúa el fuente real con esbuild) y estructura de las pantallas.
const fs = require("fs");
const path = require("path");
const { cargarUtilEsm } = require("./cargarUtilEsm");

const U = cargarUtilEsm("importarVacacionesHistorico.js");
const leerFront = (...p) => fs.readFileSync(path.join(__dirname, "..", "frontend", ...p), "utf8");
const leerPortal = (...p) => fs.readFileSync(path.join(__dirname, "../../portal/frontend", ...p), "utf8");

describe("plantilla y topes", () => {
  it("columnas: nómina, CURP (ninguna obligatoria por separado), fechas obligatorias, Días y observaciones opcionales", () => {
    expect(U.COLUMNAS_HISTORICO.map((c) => c.clave)).toEqual(["numero_nomina", "curp", "fecha_inicial", "fecha_final", "dias", "observaciones"]);
    expect(U.COLUMNAS_HISTORICO.filter((c) => c.requerido).map((c) => c.clave)).toEqual(["fecha_inicial", "fecha_final"]);
    expect(U.COLUMNAS_HISTORICO.filter((c) => c.tipo === "fecha").map((c) => c.clave)).toEqual(["fecha_inicial", "fecha_final"]);
  });
  it("topes: 1 000 filas y 1 MB", () => {
    expect(U.MAX_FILAS_HISTORICO).toBe(1000);
    expect(U.MAX_BYTES_ARCHIVO_HISTORICO).toBe(1048576);
  });
  it("los ejemplos son ficticios y marcados como EJEMPLO (nunca nóminas ni CURP reales)", () => {
    expect(U.FILAS_EJEMPLO_HISTORICO.length).toBeGreaterThan(0);
    for (const f of U.FILAS_EJEMPLO_HISTORICO) {
      expect(f.observaciones).toMatch(/^EJEMPLO/);
      expect(Boolean(f.numero_nomina) || Boolean(f.curp)).toBe(true);
      expect(f.numero_nomina + f.curp).toMatch(/^(9000\d|XXXX000101HDFXXX00)$/);
    }
  });
  it("el aviso dice qué hace: aprobadas sin aviso, días hábiles del servidor, año natural, cupo, quincenas y calendario", () => {
    for (const palabra of ["YA APROBADAS", "días hábiles", "año natural", "cupo", "quincenas ya cerradas", "descansos otorgados", "desde el 1 de enero de 2025", "Días", "manda el servidor"]) {
      expect(U.AVISO_IMPORTACION_HISTORICO).toContain(palabra);
    }
  });
});

describe("resumirVerificacion", () => {
  const filas = [
    { estado: "crear", futura: true, saldo_negativo: true, segmentos: [{ estado: "crear", dias: 3 }, { estado: "crear", dias: 2 }] },
    { estado: "crear", segmentos: [{ estado: "crear", dias: 4 }, { estado: "sin_habiles", dias: 0 }] },
    { estado: "omitir", segmentos: [{ estado: "sin_cambios", dias: 5 }] },
    { estado: "error" },
    null,
  ];
  it("cuenta por estado y no se fía de contadores del servidor (cualquier otro estado es error)", () => {
    expect(U.resumirVerificacion(filas)).toEqual({ total: 5, crear: 2, omitir: 1, error: 2, registros: 3, dias: 9, futuras: 1, saldoNegativo: 1 });
    expect(U.resumirVerificacion(undefined).total).toBe(0);
  });
  it("texto del botón de aplicar", () => {
    expect(U.textoBotonAplicar({ crear: 0 })).toBe("No hay vacaciones por cargar");
    expect(U.textoBotonAplicar({ crear: 2, registros: 3, dias: 9 })).toBe("Cargar 3 registros (9 días)");
    expect(U.textoBotonAplicar({ crear: 1, registros: 1, dias: 1 })).toBe("Cargar 1 registro (1 días)");
  });
});

describe("detalle por fila", () => {
  it("muestra los tramos por año con su saldo, la marca FUTURA y los avisos", () => {
    const d = U.detalleFilaVerificacion({
      estado: "crear", futura: true, avisos: ["saldo negativo en 2026"],
      segmentos: [{ estado: "crear", periodo: 2025, dias: 3, saldo_antes: 5, saldo_despues: 2 }, { estado: "sin_cambios", periodo: 2026 }],
    });
    expect(d).toBe("2025: 3 días (saldo 5 → 2) · 2026: ya cargado · FUTURA · Aviso: saldo negativo en 2026");
  });
  it("una fila con error muestra solo el motivo", () => {
    expect(U.detalleFilaVerificacion({ estado: "error", motivo: "Se traslapa", segmentos: [] })).toBe("Se traslapa");
  });
  it("rango de la fila: del primer inicio al último fin, en dd/mm/aaaa", () => {
    expect(U.rangoDeFila({ segmentos: [{ inicio: "2025-12-29", fin: "2025-12-31" }, { inicio: "2026-01-01", fin: "2026-01-02" }] })).toBe("29/12/2025 – 02/01/2026");
    expect(U.rangoDeFila({ segmentos: [] })).toBe("—");
  });
});

describe("filasParaServidor y huellas", () => {
  it("solo las claves de las columnas + _fila + _precision + _huella (sin __errores ni vacíos)", () => {
    const huellas = new Map([[2, "h2"]]);
    const f = U.filasParaServidor([
      { _fila: 2, numero_nomina: "90001", curp: "", fecha_inicial: "2025-03-10", fecha_final: "2025-03-14", observaciones: "", __errores: [], extra: "x", _precision: ["curp"] },
      { _fila: 3, curp: "XXXX000101HDFXXX00", fecha_inicial: "2025-03-10", fecha_final: "2025-03-14" },
    ], huellas);
    expect(f[0]).toEqual({ _fila: 2, numero_nomina: "90001", fecha_inicial: "2025-03-10", fecha_final: "2025-03-14", _precision: ["curp"], _huella: "h2" });
    expect(f[1]._huella).toBeUndefined();
    expect(U.filasParaServidor([{ _fila: 2, numero_nomina: "1", fecha_inicial: "a", fecha_final: "b" }])[0]._huella).toBeUndefined();
  });
  it("huellasDeVerificacion: Map fila -> huella", () => {
    const m = U.huellasDeVerificacion({ filas: [{ fila: 2, huella: "a" }, { fila: 3 }, { fila: 4, huella: "" }] });
    expect([...m.entries()]).toEqual([[2, "a"]]);
    expect(U.huellasDeVerificacion(null).size).toBe(0);
  });
});

describe("reporte de quincenas y extras de lote", () => {
  it("resume cerradas, abiertas y sin tocar; 'pendientes' = lo reintentable (todo menos cerrada y omitida)", () => {
    expect(U.resumirQuincenas([{ resultado: "cerrada" }, { resultado: "abierta_recalculo" }, { resultado: "abierta_pendientes" }, { resultado: "reabierta" }, { resultado: "ocupado" }, { resultado: "omitida" }]))
      .toEqual({ total: 6, cerradas: 1, abiertas: 3, sinTocar: 2, pendientes: 4 });
    expect(U.resumirQuincenas([{ resultado: "cerrada" }, { resultado: "omitida" }]).pendientes).toBe(0);
  });
  it("cada resultado del servidor tiene etiqueta y las abiertas lo dicen en mayúsculas", () => {
    for (const r of ["pendiente", "reabriendo", "reabierta", "cerrada", "ocupado", "cerrada_sin_tocar", "abierta_recalculo", "abierta_cierre", "abierta_pendientes", "omitida"]) expect(U.ETIQUETAS_QUINCENA[r]).toBeTruthy();
    expect(U.ETIQUETAS_QUINCENA.abierta_recalculo).toMatch(/ABIERTA/);
  });
  it("sumarExtrasLote une empleados con saldo negativo sin repetir", () => {
    let a = U.sumarExtrasLote(null, { dias: 5, futuras: 1, empleados_saldo_negativo: [7] });
    a = U.sumarExtrasLote(a, { dias: 3, futuras: 0, empleados_saldo_negativo: [7, 9] });
    expect(a).toEqual({ dias: 8, futuras: 1, empleados_saldo_negativo: [7, 9] });
  });
});

describe("reproceso por tandas (R2-4)", () => {
  const tanda = (cerradas, pendientes, extra = {}) => ({
    pendientes: pendientes > 0,
    quincenas: [...Array.from({ length: cerradas }, (_, i) => ({ id: i, resultado: "cerrada", actuada: true })), ...Array.from({ length: pendientes }, (_, i) => ({ id: 100 + i, resultado: "pendiente", actuada: false }))],
    ...extra,
  });
  const esperaFalsa = () => jest.fn(async () => {});
  it("itera hasta que no queden pendientes y reporta progreso", async () => {
    const llamadas = [tanda(3, 5), tanda(3, 2), tanda(2, 0)];
    const alProgreso = jest.fn();
    const r = await U.reprocesarHastaTerminar({ llamar: async () => llamadas.shift(), esperar: esperaFalsa(), alProgreso });
    expect(r.pendientes).toBe(false);
    expect(alProgreso.mock.calls.map((c) => [c[0].cerradas, c[0].pendientes])).toEqual([[3, 5], [6, 2], [8, 0]]);
    expect(U.textoProgreso(alProgreso.mock.calls[0][0])).toBe("Reprocesando quincenas… 3 cerradas de nuevo, 5 pendientes");
  });
  it("sin avance (nada se cerró en la tanda: motor ocupado, abierta por RH) NO insiste: devuelve lo pendiente", async () => {
    const llamar = jest.fn(async () => ({ pendientes: true, quincenas: [{ id: 1, resultado: "ocupado", actuada: true }] }));
    const r = await U.reprocesarHastaTerminar({ llamar, esperar: esperaFalsa() });
    expect(llamar).toHaveBeenCalledTimes(1);
    expect(r.pendientes).toBe(true);
  });
  it("tolera 504/502/409/red: espera y reintenta SIN contar como fallo del reproceso; no tolera otros errores", async () => {
    const esperar = esperaFalsa();
    const errores = [Object.assign(new Error("x"), { status: 504 }), Object.assign(new Error("y"), { name: "SyntaxError" }), Object.assign(new Error("z"), { status: 409 })];
    const llamar = jest.fn(async () => { if (errores.length) throw errores.shift(); return tanda(1, 0); });
    const alProgreso = jest.fn();
    const r = await U.reprocesarHastaTerminar({ llamar, esperar, alProgreso });
    expect(r.pendientes).toBe(false);
    expect(esperar).toHaveBeenCalledTimes(3);
    expect(esperar).toHaveBeenCalledWith(5000);
    expect(alProgreso.mock.calls.filter((c) => c[0].esperando)).toHaveLength(3);
    expect(U.textoProgreso({ esperando: true })).toMatch(/no se duplica nada/);
    await expect(U.reprocesarHastaTerminar({ llamar: async () => { throw Object.assign(new Error("permiso"), { status: 403 }); }, esperar })).rejects.toThrow("permiso");
  });
  it("tras demasiados fallos transitorios seguidos se rinde con el error (queda el botón de reintento)", async () => {
    const llamar = jest.fn(async () => { throw Object.assign(new Error("tiempo"), { status: 504 }); });
    await expect(U.reprocesarHastaTerminar({ llamar, esperar: esperaFalsa() })).rejects.toThrow("tiempo");
    expect(llamar).toHaveBeenCalledTimes(U.MAX_FALLOS_SEGUIDOS + 1);
  });
  it("esErrorTransitorio y huboAvance", () => {
    expect(U.esErrorTransitorio({ status: 504 })).toBe(true);
    expect(U.esErrorTransitorio({ status: 400 })).toBe(false);
    expect(U.esErrorTransitorio(null)).toBe(false);
    expect(U.huboAvance({ quincenas: [{ actuada: false, resultado: "cerrada" }] })).toBe(false);
    expect(U.huboAvance({ quincenas: [{ actuada: true, resultado: "cerrada" }] })).toBe(true);
  });
});

describe("pantallas", () => {
  const pagina = leerFront("pages/VacacionesListadoPage.jsx");
  const dialogo = leerFront("components/ImportarVacacionesHistoricoDialogo.jsx");

  it("el botón 'Importar histórico' solo se pinta con esAdmin (RH) y el diálogo no depende de `cargando` (no se desmonta al recargar)", () => {
    expect(pagina).toMatch(/\{esAdmin && \(\s*<button[\s\S]*?Importar histórico/);
    const iDialogo = pagina.indexOf("<ImportarVacacionesHistoricoDialogo");
    expect(iDialogo).toBeGreaterThan(-1);
    expect(pagina.indexOf("cargando ? (")).toBeGreaterThan(iDialogo); // el diálogo va FUERA del bloque condicional de la tabla
    expect(pagina).toMatch(/onImportado=\{\(\) => \{ cargar\(\); \}\}/);
    expect(pagina).toMatch(/onCerrar=\{\(\) => \{ setMostrarHistorico\(false\); setVersionPendientes/);
  });
  it("las solicitudes históricas se rotulan 'Histórico' en el listado", () => {
    expect(pagina).toMatch(/sol\.origen === "historico"/);
  });
  it("el diálogo reutiliza ImportadorArchivo con vista previa obligatoria, lotes con huella y reproceso de quincenas al terminar", () => {
    expect(dialogo).toMatch(/import ImportadorArchivo from/);
    expect(dialogo).toMatch(/verificar=\{verificar\}/);
    expect(dialogo).toMatch(/'\/vacaciones\/historico\/verificar'/);
    expect(dialogo).toMatch(/'\/vacaciones\/historico\/importar'/);
    expect(leerFront("services/vacacionesHistorico.service.js")).toMatch(/"\/vacaciones\/historico\/quincenas"/);
    expect(dialogo).toMatch(/lote_id: loteId\.current, confirmar: true/);
    expect(dialogo).toMatch(/alTerminar=/);
    expect(dialogo).not.toMatch(/\/anular/); // anular es una acción de operación (documentada), no un botón del importador
  });
  it("R2-1: el listado de RH muestra un aviso PERSISTENTE de quincenas pendientes (consulta ligera) con reintento, fuera del diálogo", () => {
    const aviso = leerFront("components/AvisoHistoricoPendiente.jsx");
    expect(pagina).toMatch(/\{esAdmin && <AvisoHistoricoPendiente version=\{versionPendientes\} \/>\}/);
    expect(pagina.indexOf("<AvisoHistoricoPendiente")).toBeLessThan(pagina.indexOf("cargando ? ("));
    expect(aviso).toMatch(/consultarPendientes\(\)/);
    expect(aviso).toMatch(/Quincenas pendientes de reproceso/);
    expect(aviso).toMatch(/Reintentar quincenas pendientes/);
    expect(aviso).toMatch(/reprocesarQuincenasPendientes\(null,/);
    expect(leerFront("services/vacacionesHistorico.service.js")).toMatch(/"\/vacaciones\/historico\/pendientes"/);
  });
  it("R2-10: con error en el paso final NO se muestra 'Ninguna quincena cerrada necesitó recalcularse'", () => {
    expect(dialogo).toMatch(/quincenas\.length === 0 \? \(!error && <p/);
  });
  it("M-2: el diálogo ofrece 'Reintentar quincenas pendientes' en el resultado (con el lote) y como banner de la vista previa (todos los lotes), con tiempo máximo", () => {
    expect(dialogo).toMatch(/Reintentar quincenas pendientes/);
    expect(dialogo).toMatch(/function BannerPendientes/);
    expect(dialogo).toMatch(/datos\.snapshots_pendientes > 0\) && <BannerPendientes/);
    expect(dialogo).toMatch(/reprocesarQuincenasPendientes\(null,/); // sin lote: lo pendiente de todos
    expect(dialogo).toMatch(/reprocesarQuincenasPendientes\(loteId, setProgreso\)/);
    expect(dialogo).toMatch(/reprocesarQuincenasPendientes\(loteId\.current\)/);
  });
  it("ImportadorArchivo: alTerminar corre tras los lotes, un fallo no oculta el resultado y 'extra' se pinta con vistaExtra", () => {
    const f = leerPortal("components/ImportadorArchivo.jsx");
    expect(f).toMatch(/if \(alTerminar && !sinPermiso && \(acumulado\.insertados > 0\)\)/);
    expect(f).toMatch(/acumulado\.extra = \{ error:/);
    expect(f).toMatch(/vistaExtra && resultado\.extra && vistaExtra\(resultado\.extra\)/);
  });
});
