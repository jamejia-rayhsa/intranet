#!/usr/bin/env node
/* eslint-disable no-console */
// Verificación de "Importar histórico de vacaciones" contra un PostgreSQL REAL y desechable (datos 100 % ficticios).
//
//   node scripts/vacaciones/verificar-historico.js --pg postgres://postgres:CLAVE@127.0.0.1:55801/postgres [--puerto 4660]
//
// Requisitos: la base ya tiene el esquema (init.sql de main + la migración 015 real) y NO tiene empleados. Arranca el BACKEND REAL (app.js) y usa
// el MOTOR REAL de asistencia. Cada comprobación imprime PASS/FAIL; el proceso sale con código 1 si algo falla.
const { spawn } = require("child_process");
const crypto = require("crypto");
const path = require("path");
const { Pool } = require("pg");
const jwt = require("jsonwebtoken");

const A = {};
for (let i = 2; i < process.argv.length; i += 2) A[process.argv[i].replace(/^--/, "")] = process.argv[i + 1];
if (!A.pg) { console.error("Uso: node scripts/vacaciones/verificar-historico.js --pg postgres://usuario:clave@host:puerto/base [--puerto N]"); process.exit(2); }
const URL_PG = new URL(A.pg);
const PUERTO = Number(A.puerto || 4660);
const SECRETO = crypto.randomBytes(32).toString("hex");
Object.assign(process.env, {
  POSTGRES_HOST: URL_PG.hostname, POSTGRES_PORT: URL_PG.port || "5432", POSTGRES_DB: URL_PG.pathname.slice(1) || "postgres",
  POSTGRES_USER: decodeURIComponent(URL_PG.username), POSTGRES_PASSWORD: decodeURIComponent(URL_PG.password), SUPABASE_JWT_SECRET: SECRETO,
});
const Motor = require("../../modules/rh/backend/services/asistencia/motorAsistencia");

const pg = new Pool({ connectionString: A.pg, max: 6 });
const q = (sql, p) => pg.query(sql, p);
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
let pasaron = 0;
const fallos = [];
const ok = (n, c, d = "") => { if (c) { pasaron++; console.log(`  PASS ${n}`); } else { fallos.push(n); console.log(`  FAIL ${n} ${d}`); } };
const seccion = (t) => console.log(`\n== ${t}`);
let contadorCurp = 0;
const curp = () => `XXXX000101HDFXX${String(++contadorCurp).padStart(3, "0")}`;

async function sembrar() {
  seccion("Siembra ficticia");
  const d = (await q("INSERT INTO departamentos (nombre) VALUES ('Depto ficticio') ON CONFLICT (nombre) DO UPDATE SET nombre = EXCLUDED.nombre RETURNING id")).rows[0].id;
  await q("INSERT INTO turno_departamento (departamento_id, turno_id, vigente_desde) VALUES ($1, 1, '2020-01-01')", [d]);
  const E = {};
  const nuevo = async (clave, nomina, ingreso, baja, estatus = "activo") => {
    const r = await q(
      "INSERT INTO empleados (nombre, apellido_paterno, numero_nomina, curp, estatus, fecha_ingreso, fecha_baja, departamento_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id",
      [`Nombre${clave}`, `Apellido${clave}`, nomina, curp(), estatus, ingreso, baja, d],
    );
    E[clave] = { id: r.rows[0].id, nomina, curp: (await q("SELECT curp FROM empleados WHERE id=$1", [r.rows[0].id])).rows[0].curp };
  };
  await nuevo("A", "7001", "2020-01-01", null);
  await nuevo("B", "7002", "2025-03-10", null);
  await nuevo("C", "7003", "2020-01-01", "2025-10-31", "baja");
  await nuevo("D", "7004", "2025-01-01", null);
  await nuevo("E", "7005", "2020-01-01", null);
  await nuevo("F", "0123", "2020-01-01", null);
  await nuevo("G", "7007", "2020-01-01", null); // el empleado del usuario rh_admin
  await nuevo("H", "7008", "2020-01-01", null);
  await nuevo("I", "7009", "2020-01-01", null);
  return { d, E };
}
async function usuarios(S) {
  const U = {};
  const rol = async (nombre, opciones) => {
    let r = await q("SELECT id FROM roles WHERE nombre = $1", [nombre]);
    if (!r.rows[0]) r = await q("INSERT INTO roles (nombre) VALUES ($1) RETURNING id", [nombre]);
    for (const [op, tipos] of Object.entries(opciones)) for (const t of tipos) {
      await q("INSERT INTO rol_opcion_permisos (rol_id, opcion_id, tipo) SELECT $1, mo.id, $3 FROM modulo_opciones mo JOIN modulos m ON m.id=mo.modulo_id WHERE m.nombre='rh' AND mo.nombre=$2 ON CONFLICT DO NOTHING", [r.rows[0].id, op, t]);
    }
    return r.rows[0].id;
  };
  const lectura = await rol("rh_lectura_ficticio", { Empleados: ["consulta"], Vacaciones: ["consulta", "edicion"] });
  const rolId = async (n) => (await q("SELECT id FROM roles WHERE nombre=$1", [n])).rows[0].id;
  const crear = async (clave, rolNombre, emp) => {
    const uid = crypto.randomUUID();
    const u = await q("INSERT INTO usuarios (correo, nombre, apellido, auth_uid) VALUES ($1,$2,$3,$4) RETURNING id", [`${clave}@ejemplo.invalid`, clave, "Ficticio", uid]);
    await q("INSERT INTO usuario_rol (usuario_id, rol_id) VALUES ($1,$2)", [u.rows[0].id, rolNombre === "rh_lectura_ficticio" ? lectura : await rolId(rolNombre)]);
    if (emp) await q("UPDATE empleados SET usuario_id=$1 WHERE id=$2", [u.rows[0].id, emp.id]);
    U[clave] = { id: u.rows[0].id, token: jwt.sign({ sub: uid, aud: "authenticated", role: "authenticated" }, SECRETO, { algorithm: "HS256", expiresIn: "2h" }) };
  };
  await crear("rh_admin", "rh_admin", S.E.G);
  await crear("rh_admin2", "rh_admin", null);
  await crear("super_admin", "super_admin", null);
  await crear("portal_admin", "portal_admin", null);
  await crear("rh_empleado", "rh_empleado", S.E.H);
  await crear("rh_lectura", "rh_lectura_ficticio", null);
  return U;
}
function lanzar(puerto) {
  const proc = spawn(process.execPath, [path.join(__dirname, "../../modules/portal/backend/app.js")], {
    env: { ...process.env, PORT: String(puerto), NODE_ENV: "test", INGESTA_PORT: "", ASISTENCIA_MOTOR_ACTIVO: "false", PG_POOL_MAX: "8", SUPABASE_URL: "http://127.0.0.1:1", SUPABASE_SERVICE_ROLE_KEY: "x" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const salida = [];
  proc.stdout.on("data", (x) => salida.push(String(x)));
  proc.stderr.on("data", (x) => salida.push(String(x)));
  return { proc, salida, puerto };
}
async function esperar(b) {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${b.puerto}/api/salud`)).ok) return; } catch { /* arrancando */ } await dormir(200); }
  throw new Error(`El backend no arrancó: ${b.salida.join("").slice(-500)}`);
}
async function http(b, metodo, ruta, token, cuerpo) {
  const r = await fetch(`http://127.0.0.1:${b.puerto}${ruta}`, { method: metodo, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo) });
  let json = null;
  try { json = await r.json(); } catch { json = null; }
  return { estado: r.status, json };
}
const fila = (n, emp, ini, fin, extra = {}) => ({ _fila: n, numero_nomina: emp.nomina, fecha_inicial: ini, fecha_final: fin, ...extra });
const cuenta = async (where = "TRUE") => Number((await q(`SELECT COUNT(*) FROM solicitudes_vacaciones WHERE ${where}`)).rows[0].count);

// Aplica un archivo completo como lo hace el front: vista previa, lotes de 100 con huellas, luego quincenas
async function importarArchivo(b, token, filas, { quincenas = true } = {}) {
  const v = await http(b, "POST", "/api/vacaciones/historico/verificar", token, { filas });
  if (v.estado !== 200) return { v };
  const huellas = new Map(v.json.datos.filas.filter((f) => f.huella).map((f) => [f.fila, f.huella]));
  const resp = [];
  for (let i = 0; i < filas.length; i += 100) {
    const lote = filas.slice(i, i + 100).map((f) => ({ ...f, _huella: huellas.get(f._fila) }));
    resp.push(await http(b, "POST", "/api/vacaciones/historico/importar", token, { filas: lote, lote_id: v.json.datos.lote_id, confirmar: true }));
  }
  let qn = null;
  if (quincenas) qn = await http(b, "POST", "/api/vacaciones/historico/quincenas", token, { lote_id: v.json.datos.lote_id });
  return { v, resp, qn, lote: v.json.datos.lote_id };
}

async function main() {
  const S = await sembrar();
  const U = await usuarios(S);
  const b = lanzar(PUERTO);
  try {
    await esperar(b);
    const { E } = S;
    const T = U.rh_admin.token;

    seccion("Permisos");
    const cuerpo = { filas: [fila(2, E.A, "2025-02-10", "2025-02-12")] };
    for (const [quien, esperado] of [["portal_admin", 403], ["rh_empleado", 403], ["rh_lectura", 403], ["rh_admin", 200], ["super_admin", 200]]) {
      const r = await http(b, "POST", "/api/vacaciones/historico/verificar", U[quien].token, cuerpo);
      ok(`verificar como ${quien} = ${esperado}`, r.estado === esperado, `(${r.estado})`);
    }
    ok("sin token = 401", (await http(b, "POST", "/api/vacaciones/historico/verificar", null, cuerpo)).estado === 401);
    for (const ruta of ["importar", "quincenas", "anular"]) {
      ok(`${ruta} como portal_admin = 403`, (await http(b, "POST", `/api/vacaciones/historico/${ruta}`, U.portal_admin.token, {})).estado === 403);
    }

    seccion("Vista previa (no escribe) y reglas de fila");
    // Festivos 2025 sembrados por la migración: 2025-12-25 jueves -> 24 y 26 son hábiles
    await q("INSERT INTO calendario_laboral (fecha, tipo, nombre) VALUES ('2025-07-10','otorgado','Descanso ficticio')");
    await q("INSERT INTO solicitudes_vacaciones (empleado_id, nombre, apellido_paterno, fecha_inicial, fecha_final, periodo, dias_periodo, dias_pendientes_inicial, dias_a_disfrutar, dias_pendientes_final, estatus) VALUES ($1,'x','x','2025-06-02','2025-06-06',2025,22,22,5,17,'pendiente')", [E.E.id]);
    const base = await cuenta();
    const filas = [
      fila(2, E.A, "2025-02-03", "2025-02-07"), // 3 feb festivo -> 4 hábiles
      fila(3, E.A, "2025-12-24", "2025-12-26"), // 25 dic -> 2
      fila(4, E.A, "2025-12-29", "2026-01-02"), // cruce de año: 2025 (3) + 2026 (1: 1 ene festivo)
      fila(5, E.A, "2025-12-30", "2025-12-31"), // traslapa con la fila 4 (archivo)
      fila(6, E.B, "2025-03-03", "2025-03-05"), // antes del ingreso (2025-03-10)
      fila(7, E.C, "2025-10-27", "2025-10-31"), // baja 2025-10-31: dentro de la vigencia
      fila(8, E.C, "2025-11-03", "2025-11-04"), // después de la baja
      fila(9, E.D, "2025-04-01", "2025-04-30"), // 22 hábiles > 12 -> saldo negativo (advertencia)
      fila(10, E.E, "2025-06-04", "2025-06-10"), // traslapa con pendiente real
      fila(11, E.A, "2026-12-14", "2026-12-18"), // futura
      { _fila: 12, numero_nomina: "123", fecha_inicial: "2025-08-04", fecha_final: "2025-08-05" }, // ceros: 0123 vs 123 -> error
      { _fila: 13, numero_nomina: E.F.nomina, fecha_inicial: "2025-08-04", fecha_final: "2025-08-05" }, // 0123 exacto -> ok
      { _fila: 14, numero_nomina: E.A.nomina, curp: E.D.curp, fecha_inicial: "2025-09-01", fecha_final: "2025-09-02" }, // nómina de A + CURP de D
      fila(15, E.G, "2025-09-01", "2025-09-02"), // propio
      { _fila: 16, curp: E.H.curp, fecha_inicial: "2025-09-01", fecha_final: "2025-09-02" }, // solo CURP
      fila(17, E.A, "2025-07-09", "2025-07-11"), // 10 jul otorgado -> 2
      fila(18, E.A, "2025-02-08", "2025-02-09"), // sábado y domingo -> sin hábiles
      fila(19, E.A, "2024-05-06", "2024-05-07"), // año sin festivos oficiales cargados
      { _fila: 20, numero_nomina: "99999", fecha_inicial: "2025-09-01", fecha_final: "2025-09-02" }, // no existe
      fila(21, E.A, "2028-05-01", "2028-05-02"), // año sin festivos oficiales cargados
      { _fila: 22, numero_nomina: E.A.nomina, fecha_inicial: "2025-10-06", fecha_final: "2025-10-10", dias: "4" }, // Días del archivo (4) difiere del cálculo (5)
    ];
    const v = await http(b, "POST", "/api/vacaciones/historico/verificar", T, { filas });
    ok("la vista previa responde 200", v.estado === 200, JSON.stringify(v.json).slice(0, 200));
    const D = v.json.datos;
    const f = (n) => D.filas.find((x) => x.fila === n);
    ok("la vista previa no escribió nada", (await cuenta()) === base);
    ok("festivo 3-feb-2025 sembrado: 4 días hábiles", f(2).segmentos[0].dias === 4 && f(2).estado === "crear", JSON.stringify(f(2)));
    ok("25-dic: 2 días", f(3).segmentos[0].dias === 2);
    ok("cruce de año: 2 registros (2025: 3, 2026: 1)", f(4).segmentos.length === 2 && f(4).segmentos[0].periodo === 2025 && f(4).segmentos[0].dias === 3 && f(4).segmentos[1].periodo === 2026 && f(4).segmentos[1].dias === 1, JSON.stringify(f(4).segmentos));
    ok("traslape dentro del archivo = error en la segunda fila", f(5).estado === "error" && /fila 4/.test(f(5).motivo), f(5).motivo);
    ok("antes del ingreso = error", f(6).estado === "error" && /ingreso/.test(f(6).motivo));
    ok("empleado de baja dentro de su vigencia = crear", f(7).estado === "crear");
    ok("después de la baja = error", f(8).estado === "error" && /baja/.test(f(8).motivo));
    ok("saldo negativo = advertencia y crear", f(9).estado === "crear" && f(9).saldo_negativo && f(9).avisos.some((a) => /saldo negativo/.test(a)) && D.resumen.empleados_saldo_negativo === 1, JSON.stringify(f(9)));
    ok("traslape con pendiente real = error", f(10).estado === "error" && /existente/.test(f(10).motivo));
    ok("fecha futura aceptada y marcada", f(11).estado === "crear" && f(11).futura === true);
    ok("nómina sin ceros vs con ceros = error de posible duplicado", f(12).estado === "error" && /ceros/.test(f(12).motivo));
    ok("nómina con ceros exacta = crear", f(13).estado === "crear");
    ok("nómina y CURP de distintas personas = error", f(14).estado === "error" && /distintos/.test(f(14).motivo));
    ok("el empleado del propio usuario = error", f(15).estado === "error" && /propio/.test(f(15).motivo));
    ok("solo CURP basta", f(16).estado === "crear");
    ok("descanso otorgado excluido: 2 días", f(17).segmentos[0].dias === 2);
    ok("rango solo de fin de semana = error", f(18).estado === "error");
    ok("fecha_inicial anterior a 2025-01-01 = error (M-6)", f(19).estado === "error" && /desde 2025/.test(f(19).motivo), f(19).motivo);
    ok("año sin festivos oficiales = error", f(21).estado === "error" && /festivos oficiales/.test(f(21).motivo));
    ok("columna Días distinta del cálculo = advertencia con ambos valores y se usa el servidor (C-2)", f(22).estado === "crear" && f(22).segmentos[0].dias === 5 && f(22).avisos.some((a) => /el archivo dice 4 días y el servidor calculó 5/.test(a)), JSON.stringify(f(22)));
    ok("empleado inexistente = error", f(20).estado === "error");
    ok("la vista previa no devuelve nómina ni CURP de la BD", !JSON.stringify(D).includes(E.D.curp));

    seccion("Huella obligatoria en el servidor");
    const lote = D.lote_id;
    const hu = new Map(D.filas.filter((x) => x.huella).map((x) => [x.fila, x.huella]));
    const con = (ff) => ff.map((x) => ({ ...x, _huella: hu.get(x._fila) }));
    ok("sin huella = 400", (await http(b, "POST", "/api/vacaciones/historico/importar", T, { filas: filas.slice(0, 2), lote_id: lote, confirmar: true })).estado === 400);
    ok("sin confirmar = 400", (await http(b, "POST", "/api/vacaciones/historico/importar", T, { filas: con(filas.slice(0, 2)), lote_id: lote })).estado === 400);
    const manipulada = con(filas.slice(0, 1)); manipulada[0].fecha_final = "2025-02-14";
    ok("fila alterada tras la vista previa = 400", (await http(b, "POST", "/api/vacaciones/historico/importar", T, { filas: manipulada, lote_id: lote, confirmar: true })).estado === 400);
    ok("huella de otro usuario = 400", (await http(b, "POST", "/api/vacaciones/historico/importar", U.rh_admin2.token, { filas: con(filas.slice(0, 1)), lote_id: lote, confirmar: true })).estado === 400);
    ok("otro lote_id = 400", (await http(b, "POST", "/api/vacaciones/historico/importar", T, { filas: con(filas.slice(0, 1)), lote_id: crypto.randomUUID(), confirmar: true })).estado === 400);
    ok("nada se escribió con huellas inválidas", (await cuenta()) === base);

    seccion("Aplicación e idempotencia");
    const r1 = await http(b, "POST", "/api/vacaciones/historico/importar", T, { filas: con(filas), lote_id: lote, confirmar: true });
    ok("importar = 200", r1.estado === 200, JSON.stringify(r1.json).slice(0, 300));
    const dt = r1.json.datos;
        ok(`registros creados (${dt.insertados})`, dt.insertados === 11, String(dt.insertados));
    ok("errores reportados por fila", dt.errores.length === 11, String(dt.errores.length));
    ok("cada solicitud histórica: aprobado, origen, autoriza, lote, sin fecha_autoriza", (await cuenta(`origen='historico' AND estatus='aprobado' AND autoriza_id IS NULL AND autoriza_nombre='Importación histórica' AND fecha_autoriza IS NULL AND lote_importacion='${lote}'`)) === 11);
    const cruce = (await q("SELECT periodo, dias_a_disfrutar, dias_periodo, antiguedad, dias_pendientes_inicial, dias_pendientes_final, dias_disfrutados FROM solicitudes_vacaciones WHERE empleado_id=$1 AND fecha_inicial IN ('2025-12-29','2026-01-01') ORDER BY periodo", [E.A.id])).rows;
    ok("cruce de año: periodos 2025 y 2026 con saldo coherente", cruce.length === 2 && cruce[0].periodo === 2025 && cruce[1].periodo === 2026 && cruce[0].dias_pendientes_final === cruce[0].dias_pendientes_inicial - cruce[0].dias_a_disfrutar, JSON.stringify(cruce));
    const ant = (await q("SELECT antiguedad, dias_periodo FROM solicitudes_vacaciones WHERE empleado_id=$1 AND periodo=2025 LIMIT 1", [E.A.id])).rows[0];
    ok("antigüedad del periodo (2025-2020=5 -> 20 días)", ant.antiguedad === 5 && ant.dias_periodo === 20, JSON.stringify(ant));
    const neg = (await q("SELECT dias_pendientes_inicial, dias_pendientes_final FROM solicitudes_vacaciones WHERE empleado_id=$1 AND origen='historico'", [E.D.id])).rows[0];
    ok("saldo negativo guardado tal cual (12 -> -10)", neg.dias_pendientes_inicial === 12 && neg.dias_pendientes_final === -10, JSON.stringify(neg));
    const total1 = await cuenta("origen='historico'");
    const r2 = await http(b, "POST", "/api/vacaciones/historico/importar", T, { filas: con(filas), lote_id: lote, confirmar: true });
    ok("reimportar el mismo archivo no duplica", r2.estado === 200 && (await cuenta("origen='historico'")) === total1 && r2.json.datos.insertados === 0, JSON.stringify(r2.json && r2.json.datos && r2.json.datos.insertados));
    ok("las filas ya cargadas salen como 'sin cambios' (duplicados)", r2.json.datos.duplicados === 10, String(r2.json.datos.duplicados));
    const vv = await http(b, "POST", "/api/vacaciones/historico/verificar", T, { filas });
    ok("la nueva vista previa marca las ya cargadas como omitir", vv.json.datos.filas.find((x) => x.fila === 4).estado === "omitir");

    seccion("Auditoría: solo conteos e ids");
    const au = await q("SELECT accion, valores_nuevos::text AS v, registro_id FROM auditoria WHERE accion IN ('IMPORTAR_VACACIONES')");
    ok("hay auditoría IMPORTAR_VACACIONES", au.rows.length >= 2);
    const bruto = JSON.stringify(au.rows);
    ok("la auditoría no contiene nombres, nóminas, CURP ni fechas", !/Nombre[A-Z]|Apellido[A-Z]|7001|7004|0123|XXXX0001|2025-\d\d-\d\d/.test(bruto), bruto.slice(0, 300));
    ok("la auditoría trae los ids de las solicitudes", /solicitud_ids/.test(bruto));

    seccion("Concurrencia con alta manual de vacaciones y entre lotes");
    // alta manual (crear) y histórico del MISMO rango a la vez, 8 pares: nunca quedan dos filas vigentes traslapadas
    let traslapes = 0;
    for (let k = 0; k < 8; k++) {
      const emp = (await q("INSERT INTO empleados (nombre, apellido_paterno, numero_nomina, estatus, fecha_ingreso, departamento_id) VALUES ('C','C',$1,'activo','2020-01-01',$2) RETURNING id", [`C${k}`, S.d])).rows[0].id;
      const dia = `2025-0${(k % 8) + 1}-1${k % 5}`;
      const ini = new Date(`${dia}T12:00:00Z`);
      while ([0, 6].includes(ini.getUTCDay())) ini.setUTCDate(ini.getUTCDate() + 1);
      const iso = ini.toISOString().slice(0, 10);
      const [rm, rh] = await Promise.all([
        http(b, "POST", "/api/vacaciones", T, { empleado_id: emp, fecha_inicial: iso, fecha_final: iso }),
        importarArchivo(b, T, [{ _fila: 2, numero_nomina: `C${k}`, fecha_inicial: iso, fecha_final: iso }], { quincenas: false }),
      ]);
      const vigentes = (await q("SELECT COUNT(*) FROM solicitudes_vacaciones WHERE empleado_id=$1 AND estatus IN ('pendiente','aprobado')", [emp])).rows[0].count;
      if (Number(vigentes) !== 1) traslapes++;
      void rm; void rh;
    }
    ok("alta manual + histórico simultáneos: exactamente una fila vigente por par (8 pares)", traslapes === 0, String(traslapes));
    // dos importaciones idénticas a la vez
    const par = [{ _fila: 2, numero_nomina: E.I.nomina, fecha_inicial: "2025-05-05", fecha_final: "2025-05-09" }];
    const [pa, pb] = await Promise.all([importarArchivo(b, T, par, { quincenas: false }), importarArchivo(b, U.super_admin.token, par, { quincenas: false })]);
    ok("dos importaciones simultáneas del mismo rango: una fila, sin 500", (await cuenta(`empleado_id=${E.I.id} AND origen='historico'`)) === 1 && ![...pa.resp, ...pb.resp].some((x) => x.estado === 500), JSON.stringify([pa.resp.map((x) => x.estado), pb.resp.map((x) => x.estado)]));
    // candado 4801 ocupado -> 409 en <= ~4 s
    const lockCli = await pg.connect();
    await lockCli.query("SELECT pg_advisory_lock(4801, 1)");
    // el candado de sesión no bloquea el xact_lock? Sí: ambos usan el mismo espacio de claves advisory
    const t0 = Date.now();
    const bloq = await importarArchivo(b, T, [{ _fila: 2, numero_nomina: E.I.nomina, fecha_inicial: "2025-06-09", fecha_final: "2025-06-10" }], { quincenas: false });
    await lockCli.query("SELECT pg_advisory_unlock(4801, 1)");
    lockCli.release();
    ok("con el candado 4801 ocupado el lote responde 409 sin aplicar (≈3 s)", bloq.resp[0].estado === 409 && Date.now() - t0 < 8000 && (await cuenta(`empleado_id=${E.I.id} AND periodo=2025 AND fecha_inicial='2025-06-09'`)) === 0, `${bloq.resp[0].estado} ${Date.now() - t0}ms`);

    seccion("Quincenas cerradas: reapertura, recálculo y cierre con el motor real");
    const J = (await q("INSERT INTO empleados (nombre, apellido_paterno, numero_nomina, estatus, fecha_ingreso, departamento_id) VALUES ('Q','Q','7100','activo','2020-01-01',$1) RETURNING id", [S.d])).rows[0].id;
    const K = (await q("INSERT INTO empleados (nombre, apellido_paterno, numero_nomina, estatus, fecha_ingreso, departamento_id) VALUES ('R','R','7101','activo','2020-01-01',$1) RETURNING id", [S.d])).rows[0].id;
    const r = await Motor.recalcular({ desde: "2026-09-16", hasta: "2026-10-31", usuarioId: U.rh_admin.id, esperaMs: 3000 });
    ok("el motor calculó asistencia (días evaluados > 0)", r.dias_evaluados > 0, JSON.stringify(r));
    const per = (await q("SELECT id, to_char(fecha_inicio,'YYYY-MM-DD') AS fi FROM asistencia_periodos WHERE fecha_inicio IN ('2026-09-16','2026-10-01','2026-10-16') ORDER BY fecha_inicio")).rows;
    const pid = Object.fromEntries(per.map((p) => [p.fi, p.id]));
    for (const id of Object.values(pid)) {
      await q("DELETE FROM asistencia_diaria WHERE estatus='pendiente' AND periodo_id=$1", [id]).catch(() => {});
      const c = await Motor.cerrarPeriodo({ id, usuarioId: U.rh_admin.id, esperaMs: 3000 });
      ok(`quincena ${id} cerrada por el motor (${c.codigo})`, c.codigo === "ok", JSON.stringify(c).slice(0, 200));
    }
    const antes = (await q("SELECT estatus FROM asistencia_diaria WHERE empleado_id=$1 AND fecha='2026-10-06'", [J])).rows[0];
    ok("antes de importar, ese día no es 'vacaciones'", antes && antes.estatus !== "vacaciones", JSON.stringify(antes));
    const arch = [{ _fila: 2, numero_nomina: "7100", fecha_inicial: "2026-10-05", fecha_final: "2026-10-07" }, { _fila: 3, numero_nomina: "7101", fecha_inicial: "2026-08-03", fecha_final: "2026-08-04" }];
    const imp = await importarArchivo(b, T, arch);
    ok("la vista previa lista la quincena que se reabriría (solo >= analisis_desde)", imp.v.json.datos.quincenas.length === 1 && imp.v.json.datos.quincenas[0].fecha_inicio === "2026-10-01", JSON.stringify(imp.v.json.datos.quincenas));
    const qn = imp.qn.json.datos.quincenas;
    ok("la quincena afectada se reabrió, recalculó y cerró de nuevo", qn.length === 1 && qn[0].resultado === "cerrada", JSON.stringify(qn));
    const despues = (await q("SELECT estatus FROM asistencia_diaria WHERE empleado_id=$1 AND fecha='2026-10-06'", [J])).rows[0];
    ok("el día quedó como 'vacaciones' en la quincena cerrada de nuevo", despues.estatus === "vacaciones", JSON.stringify(despues));
    const perAfter = (await q("SELECT estado, veces_reabierto, reabierto_motivo FROM asistencia_periodos WHERE id=$1", [pid["2026-10-01"]])).rows[0];
    ok("quincena cerrada, reabierta 1 vez con motivo automático", perAfter.estado === "cerrado" && perAfter.veces_reabierto === 1 && perAfter.reabierto_motivo === "Importación de histórico de vacaciones", JSON.stringify(perAfter));
    ok("la quincena anterior a analisis_desde / sin cambios no se tocó", (await q("SELECT veces_reabierto FROM asistencia_periodos WHERE id=$1", [pid["2026-09-16"]])).rows[0].veces_reabierto === 0);
    const aud = await q("SELECT accion FROM auditoria WHERE accion IN ('REABRIR_PERIODO','CERRAR_PERIODO','IMPORTAR_VAC_QUINC') AND registro_id IN ($1,$2)", [String(pid["2026-10-01"]), imp.lote]);
    ok("auditoría de reapertura, cierre y resumen", ["REABRIR_PERIODO", "CERRAR_PERIODO", "IMPORTAR_VAC_QUINC"].every((a) => aud.rows.some((x) => x.accion === a)), JSON.stringify(aud.rows));

    seccion("Fallo del recálculo y del cierre: ABIERTA, estado persistente y REINTENTO hasta consistencia");
    const estadoQ = async (idPeriodo) => (await q("SELECT estado, no_cerrar_automatico, veces_reabierto FROM asistencia_periodos WHERE id=$1", [idPeriodo])).rows[0];
    const filaQ = async (idPeriodo) => (await q("SELECT estado, no_cerrar_previo, intentos FROM vacaciones_historico_quincenas WHERE periodo_id=$1 ORDER BY fecha_creacion DESC LIMIT 1", [idPeriodo])).rows[0];
    // 1) recálculo: un trigger hace fallar la escritura de asistencia del empleado K en la quincena
    await q(`CREATE OR REPLACE FUNCTION vh_falla() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'fallo simulado'; END $f$`);
    await q(`CREATE TRIGGER vh_falla_diaria BEFORE INSERT OR UPDATE ON asistencia_diaria FOR EACH ROW WHEN (NEW.empleado_id = ${K} AND NEW.fecha = '2026-10-21') EXECUTE FUNCTION vh_falla()`);
    const imp2 = await importarArchivo(b, T, [{ _fila: 2, numero_nomina: "7101", fecha_inicial: "2026-10-19", fecha_final: "2026-10-21" }]);
    const q2 = imp2.qn.json.datos.quincenas;
    ok("recálculo con fallo: la quincena queda ABIERTA y se reporta como pendiente", q2.length === 1 && q2[0].resultado === "abierta_recalculo" && imp2.qn.json.datos.pendientes === true && (await estadoQ(pid["2026-10-16"])).estado === "abierto", JSON.stringify(q2));
    ok("el estado queda PERSISTIDO por lote (abierta_recalculo, flag previo guardado)", (await filaQ(pid["2026-10-16"])).estado === "abierta_recalculo" && (await filaQ(pid["2026-10-16"])).no_cerrar_previo === false);
    ok("el reporte no trae texto de PostgreSQL", !JSON.stringify(imp2.qn.json).includes("fallo simulado"));
    const vp = await http(b, "POST", "/api/vacaciones/historico/verificar", T, { filas: [fila(2, E.A, "2025-02-10", "2025-02-12")] });
    ok("la vista previa avisa de las quincenas pendientes de importaciones anteriores (banner)", vp.json.datos.quincenas_pendientes >= 1, String(vp.json.datos.quincenas_pendientes));
    // anular con el fallo activo: anula, el reproceso vuelve a fallar; luego anular OTRA VEZ (anuladas = 0) reintenta el pendiente
    const an1 = await http(b, "POST", "/api/vacaciones/historico/anular", T, { lote_id: imp2.lote, confirmar: true });
    ok("anular con el fallo activo: anula 1 y la quincena sigue ABIERTA/pendiente", an1.estado === 200 && an1.json.datos.anuladas === 1 && an1.json.datos.pendientes === true && (await estadoQ(pid["2026-10-16"])).estado === "abierto", JSON.stringify(an1.json).slice(0, 300));
    await q("DROP TRIGGER vh_falla_diaria ON asistencia_diaria");
    const an2 = await http(b, "POST", "/api/vacaciones/historico/anular", T, { lote_id: imp2.lote, confirmar: true });
    const e2 = await estadoQ(pid["2026-10-16"]);
    ok("anular otra vez (anuladas = 0) REINTENTA y la quincena se cierra de nuevo", an2.json.datos.anuladas === 0 && an2.json.datos.pendientes === false && e2.estado === "cerrado", JSON.stringify(an2.json).slice(0, 300));
    ok("no_cerrar_automatico quedó coherente: restaurado al valor previo (false)", e2.no_cerrar_automatico === false);
    const reab1 = e2.veces_reabierto;
    // 2) cierre: el trigger impide pasar la quincena a 'cerrado'
    await q(`CREATE TRIGGER vh_falla_cierre BEFORE UPDATE ON asistencia_periodos FOR EACH ROW WHEN (NEW.estado = 'cerrado' AND OLD.estado = 'abierto') EXECUTE FUNCTION vh_falla()`);
    const imp3 = await importarArchivo(b, T, [{ _fila: 2, numero_nomina: "7101", fecha_inicial: "2026-10-22", fecha_final: "2026-10-23" }]);
    const e3 = await estadoQ(pid["2026-10-16"]);
    ok("cierre con fallo: la quincena queda ABIERTA (flag true) y se reporta", imp3.qn.json.datos.quincenas.some((x) => x.resultado === "abierta_cierre") && e3.estado === "abierto" && e3.no_cerrar_automatico === true, JSON.stringify(imp3.qn.json.datos.quincenas));
    await q("DROP TRIGGER vh_falla_cierre ON asistencia_periodos");
    const rt = await http(b, "POST", "/api/vacaciones/historico/quincenas", T, {});
    const e4 = await estadoQ(pid["2026-10-16"]);
    ok("reintento SIN lote (todos los lotes): se cierra, sin reabrir otra vez, y el flag vuelve a false", rt.estado === 200 && rt.json.datos.pendientes === false && e4.estado === "cerrado" && e4.no_cerrar_automatico === false && e4.veces_reabierto === reab1 + 1, JSON.stringify([rt.json && rt.json.datos, e4, reab1]));
    ok("R2-2: una quincena abierta por RH (sin el motivo de la importación) NUNCA la cierra el reintento, aunque el estado sea abierta_*; queda pendiente", await (async () => {
      await q("UPDATE asistencia_periodos SET estado='abierto', reabierto_en=NOW(), no_cerrar_automatico=true WHERE id=$1", [pid["2026-09-16"]]);
      const loteRH = crypto.randomUUID();
      await q("INSERT INTO vacaciones_historico_quincenas (lote_importacion, periodo_id, estado) VALUES ($1,$2,'abierta_cierre')", [loteRH, pid["2026-09-16"]]);
      const r = await http(b, "POST", "/api/vacaciones/historico/quincenas", T, {});
      const e = await estadoQ(pid["2026-09-16"]);
      const fRH = (await q("SELECT estado FROM vacaciones_historico_quincenas WHERE lote_importacion=$1", [loteRH])).rows[0].estado;
      await q("DELETE FROM vacaciones_historico_quincenas WHERE lote_importacion=$1", [loteRH]);
      await q("UPDATE asistencia_periodos SET estado='cerrado', cerrado_en=NOW(), tipo_cierre='manual', no_cerrar_automatico=false WHERE id=$1", [pid["2026-09-16"]]);
      return r.estado === 200 && e.estado === "abierto" && fRH === "pendiente" && r.json.datos.pendientes === true;
    })());

    seccion("Concurrencia con el motor");
    let errores500 = 0;
    const bucle = (async () => { for (let i = 0; i < 6; i++) { await Motor.ejecutarCiclo({ origen: "cli", esperaMs: 0 }).catch(() => {}); await dormir(50); } })();
    const rm = await importarArchivo(b, T, [{ _fila: 2, numero_nomina: "7100", fecha_inicial: "2026-11-02", fecha_final: "2026-11-03" }], { quincenas: false });
    await bucle;
    errores500 = rm.resp.filter((x) => x.estado >= 500).length;
    ok("importar mientras corre el motor: sin errores 500", errores500 === 0 && rm.resp[0].estado === 200, JSON.stringify(rm.resp.map((x) => x.estado)));
    const rp = await Promise.all([
      http(b, "POST", "/api/vacaciones/historico/quincenas", T, { lote_id: imp.lote }),
      Motor.ejecutarCiclo({ origen: "cli", esperaMs: 0 }).catch(() => null),
    ]);
    ok("reproceso de quincenas con el motor ocupado: no se rompe (200)", rp[0].estado === 200, String(rp[0].estado));

    seccion("Anular un lote");
    const ids = (await q("SELECT id FROM solicitudes_vacaciones WHERE lote_importacion=$1", [imp.lote])).rows.length;
    const an = await http(b, "POST", "/api/vacaciones/historico/anular", T, { lote_id: imp.lote, confirmar: true });
    ok("anular el lote: 200 y las filas pasan a rechazado", an.estado === 200 && an.json.datos.anuladas === ids && (await cuenta(`lote_importacion='${imp.lote}' AND estatus='rechazado'`)) === ids, JSON.stringify(an.json).slice(0, 200));
    ok("anular reprocesó la quincena (día de nuevo sin 'vacaciones')", (await q("SELECT estatus FROM asistencia_diaria WHERE empleado_id=$1 AND fecha='2026-10-06'", [J])).rows[0].estatus !== "vacaciones");
    ok("anular sin confirmar = 400 y anular un lote inexistente = 0", (await http(b, "POST", "/api/vacaciones/historico/anular", T, { lote_id: imp.lote })).estado === 400 && (await http(b, "POST", "/api/vacaciones/historico/anular", T, { lote_id: crypto.randomUUID(), confirmar: true })).json.datos.anuladas === 0);
    const re = await importarArchivo(b, T, arch);
    ok("después de anular se puede volver a cargar el mismo rango", re.resp[0].json.datos.insertados === 2, JSON.stringify(re.resp[0].json));
    ok("anular no toca solicitudes reales ni de otros lotes", (await cuenta("origen='solicitud' AND estatus='pendiente'")) >= 1 && (await cuenta("origen='historico' AND estatus='aprobado'")) > 0);

    seccion("Correcciones de la revisión: cupo, snapshots, auditoría transaccional, bloqueos");
    // C-1: un histórico FUTURO llena el cupo (cupo 1); uno PASADO no
    const nuevoEmp = async (nom) => (await q("INSERT INTO empleados (nombre, apellido_paterno, numero_nomina, estatus, fecha_ingreso, departamento_id) VALUES ($1,'Cupo',$2,'activo','2020-01-01',$3) RETURNING id", [nom, `C${nom}`, S.d])).rows[0].id;
    const X1 = await nuevoEmp("X1"); const X2 = await nuevoEmp("X2"); const X3 = await nuevoEmp("X3");
    await importarArchivo(b, T, [{ _fila: 2, numero_nomina: "CX1", fecha_inicial: "2027-03-01", fecha_final: "2027-03-03" }, { _fila: 3, numero_nomina: "CX1", fecha_inicial: "2025-08-11", fecha_final: "2025-08-13" }], { quincenas: false });
    ok("el histórico futuro quedó cargado como aprobado (futuras aceptadas)", (await cuenta(`empleado_id=${X1} AND origen='historico' AND estatus='aprobado'`)) === 2);
    const futuro = await http(b, "POST", "/api/vacaciones", T, { empleado_id: X2, fecha_inicial: "2027-03-02", fecha_final: "2027-03-02" });
    ok("C-1: un histórico FUTURO ocupa el cupo: la solicitud real del mismo día da 409 por cupo lleno", futuro.estado === 409 && /cupo de vacaciones/.test(futuro.json.mensaje), JSON.stringify(futuro));
    const pasado = await http(b, "POST", "/api/vacaciones", T, { empleado_id: X2, fecha_inicial: "2025-08-12", fecha_final: "2025-08-12" });
    ok("C-1: un histórico PASADO NO cuenta en cupo: la solicitud real de ese día se acepta", pasado.estado === 201, JSON.stringify(pasado));
    const oc = await q("SELECT COUNT(*) FROM solicitudes_vacaciones WHERE empleado_id=$1 AND estatus='pendiente'", [X2]);
    ok("ningún histórico notifica ni bloquea fechas (sin Día Actividad en su rango)", Number(oc.rows[0].count) === 1);
    // M-3: snapshots coherentes con lotes de 100 (la fila de fecha ANTERIOR llega en el lote 2)
    const SN = await nuevoEmp("SN");
    const relleno = Array.from({ length: 99 }, (_, i) => ({ _fila: i + 2, numero_nomina: "88888", fecha_inicial: "2025-09-01", fecha_final: "2025-09-02" }));
    const arch3 = [...relleno, { _fila: 101, numero_nomina: "CSN", fecha_inicial: "2025-09-08", fecha_final: "2025-09-12" }, { _fila: 102, numero_nomina: "CSN", fecha_inicial: "2025-06-02", fecha_final: "2025-06-06" }];
    const m3 = await importarArchivo(b, T, arch3);
    const snaps = (await q("SELECT fecha_inicial::text AS fi, dias_disfrutados, dias_pendientes_inicial, dias_pendientes_final FROM solicitudes_vacaciones WHERE empleado_id=$1 AND origen='historico' ORDER BY fecha_inicial", [SN])).rows;
    const prev = m3.v.json.datos.filas.filter((x) => x.fila >= 101);
    ok("M-3: en lotes distintos los snapshots quedan en orden por fecha (20→15 y 15→10) y coinciden con la vista previa", snaps.length === 2 && snaps[0].dias_pendientes_inicial === 20 && snaps[0].dias_pendientes_final === 15 && snaps[1].dias_pendientes_inicial === 15 && snaps[1].dias_pendientes_final === 10 && prev.find((x) => x.fila === 102).segmentos[0].saldo_antes === 20 && prev.find((x) => x.fila === 101).segmentos[0].saldo_antes === 15, JSON.stringify([snaps, prev.map((x) => x.segmentos)]));
    // M-5: si la auditoría falla, el lote NO se aplica
    await q(`CREATE TRIGGER vh_falla_aud BEFORE INSERT ON auditoria FOR EACH ROW WHEN (NEW.accion = 'IMPORTAR_VACACIONES') EXECUTE FUNCTION vh_falla()`);
    const antesA = await cuenta(`empleado_id=${X3}`);
    const ma = await importarArchivo(b, T, [{ _fila: 2, numero_nomina: "CX3", fecha_inicial: "2025-10-06", fecha_final: "2025-10-07" }], { quincenas: false });
    await q("DROP TRIGGER vh_falla_aud ON auditoria");
    ok("M-5: con la auditoría rota el lote responde 500 y NO queda ninguna solicitud sin traza", ma.resp[0].estado === 500 && (await cuenta(`empleado_id=${X3}`)) === antesA && !JSON.stringify(ma.resp[0].json).includes("fallo simulado"), JSON.stringify(ma.resp[0]));
    const mb = await importarArchivo(b, T, [{ _fila: 2, numero_nomina: "CX3", fecha_inicial: "2025-10-06", fecha_final: "2025-10-07" }], { quincenas: false });
    ok("M-5: restablecida la auditoría el mismo lote se aplica", mb.resp[0].estado === 200 && (await cuenta(`empleado_id=${X3}`)) === antesA + 1);
    // B-4: un empleado bloqueado por otra operación -> mensaje propio
    const lockEmp = await pg.connect();
    await lockEmp.query("SELECT pg_advisory_lock(4217, $1)", [X3]);
    const t1 = Date.now();
    const b4 = await importarArchivo(b, T, [{ _fila: 2, numero_nomina: "CX3", fecha_inicial: "2025-11-03", fecha_final: "2025-11-04" }], { quincenas: false });
    await lockEmp.query("SELECT pg_advisory_unlock(4217, $1)", [X3]);
    lockEmp.release();
    ok("B-4: empleado bloqueado por una alta manual = 409 con mensaje de empleado (no 'otra importación'), ≈3 s", b4.resp[0].estado === 409 && /uno de los empleados/.test(b4.resp[0].json.mensaje) && !/otra importación/.test(b4.resp[0].json.mensaje) && Date.now() - t1 < 9000, JSON.stringify(b4.resp[0].json));
    ok("M-4: no hay restricción gist (la validación de traslapes vive en el código bajo 4217)", Number((await q("SELECT COUNT(*) FROM pg_constraint WHERE conrelid='solicitudes_vacaciones'::regclass AND contype='x'")).rows[0].count) === 0);

    seccion("Segunda tanda de la revisión: pendientes, snapshots reintentables, candado de reproceso, 409 al anular");
    const pend0 = await http(b, "GET", "/api/vacaciones/historico/pendientes", T);
    ok("GET /historico/pendientes (consulta ligera): 200 para RH, 403 para portal_admin", pend0.estado === 200 && typeof pend0.json.datos.quincenas === "number" && (await http(b, "GET", "/api/vacaciones/historico/pendientes", U.portal_admin.token)).estado === 403, JSON.stringify(pend0));
    // R2-5: snapshots pendientes persistidos y reparables sin conocer el lote
    const SN2 = await nuevoEmp("SN2");
    const rell = Array.from({ length: 99 }, (_, i) => ({ _fila: i + 2, numero_nomina: "88888", fecha_inicial: "2025-09-01", fecha_final: "2025-09-02" }));
    const arch4 = [...rell, { _fila: 101, numero_nomina: "CSN2", fecha_inicial: "2025-09-08", fecha_final: "2025-09-12" }, { _fila: 102, numero_nomina: "CSN2", fecha_inicial: "2025-06-02", fecha_final: "2025-06-06" }];
    const m5 = await importarArchivo(b, T, arch4, { quincenas: false });
    const flag = async () => (await q("SELECT snapshots_pendientes FROM vacaciones_historico_lotes WHERE lote_importacion=$1", [m5.lote])).rows[0];
    ok("R2-5: tras aplicar, el lote queda con snapshots PENDIENTES (persistido)", (await flag()).snapshots_pendientes === true);
    const lock3 = await pg.connect();
    await lock3.query("SELECT pg_advisory_lock(4217, $1)", [SN2]);
    const f1 = await http(b, "POST", "/api/vacaciones/historico/quincenas", T, {});
    await lock3.query("SELECT pg_advisory_unlock(4217, $1)", [SN2]);
    lock3.release();
    ok("R2-5: con el empleado ocupado el reintento NO falla: informa snapshots pendientes y no se detiene", f1.estado === 200 && f1.json.datos.snapshots_fallidos >= 1 && f1.json.datos.pendientes === true && (await flag()).snapshots_pendientes === true, JSON.stringify(f1.json && f1.json.datos));
    const f2 = await http(b, "POST", "/api/vacaciones/historico/quincenas", T, {});
    const sn = (await q("SELECT dias_pendientes_inicial AS i, dias_pendientes_final AS f FROM solicitudes_vacaciones WHERE empleado_id=$1 AND origen='historico' ORDER BY fecha_inicial", [SN2])).rows;
    ok("R2-5: el reintento SIN lote_id repara los snapshots (20→15 y 15→10) y limpia el pendiente", f2.estado === 200 && f2.json.datos.snapshots_pendientes === 0 && (await flag()).snapshots_pendientes === false && sn.length === 2 && sn[0].i === 20 && sn[0].f === 15 && sn[1].i === 15 && sn[1].f === 10, JSON.stringify([f2.json && f2.json.datos, sn]));
    // R2-9: anular con un empleado ocupado
    const lock4 = await pg.connect();
    await lock4.query("SELECT pg_advisory_lock(4217, $1)", [SN2]);
    const an9 = await http(b, "POST", "/api/vacaciones/historico/anular", T, { lote_id: m5.lote, confirmar: true });
    await lock4.query("SELECT pg_advisory_unlock(4217, $1)", [SN2]);
    lock4.release();
    ok("R2-9: anular con un empleado ocupado = 409 con mensaje de empleado (no 'otra importación')", an9.estado === 409 && /uno de los empleados/.test(an9.json.mensaje), JSON.stringify(an9.json));
    // R2-3: dos reprocesos simultáneos: el candado de BASE deja pasar a uno y el otro recibe 409 (ninguno 500) y todo termina consistente
    const dos = await Promise.all([http(b, "POST", "/api/vacaciones/historico/quincenas", T, {}), http(b, "POST", "/api/vacaciones/historico/quincenas", U.super_admin.token, {})]);
    ok("R2-3: dos reprocesos simultáneos: 200 y/o 409, nunca 500", dos.every((x) => x.estado === 200 || x.estado === 409), JSON.stringify(dos.map((x) => x.estado)));
    // R2-3 con candado de BASE: otra "réplica" (conexión propia) tiene el candado de reproceso -> 409 inmediato
    const rep = await pg.connect();
    await rep.query("SELECT pg_advisory_lock(4801, 2)");
    const t409 = await http(b, "POST", "/api/vacaciones/historico/quincenas", T, {});
    await rep.query("SELECT pg_advisory_unlock(4801, 2)");
    rep.release();
    ok("R2-3: con el candado de reproceso en OTRA sesión/réplica = 409 'reproceso en curso' (serializa por BD, no por proceso)", t409.estado === 409 && /reproceso de quincenas en curso/.test(t409.json.mensaje), JSON.stringify(t409));

    seccion("Tandas y tiempos (R2-4): 70 empleados x 14 quincenas con el motor real");
    await q("UPDATE asistencia_parametros SET valor='2026-01-01' WHERE clave='analisis_desde'");
    const emp70 = [];
    for (let k = 1; k <= 70; k++) emp70.push((await q("INSERT INTO empleados (nombre, apellido_paterno, numero_nomina, estatus, fecha_ingreso, departamento_id) VALUES ('P','P',$1,'activo','2020-01-01',$2) RETURNING id", [`P${k}`, S.d])).rows[0].id);
    let tp = Date.now();
    const rr = await Motor.recalcular({ desde: "2026-01-01", hasta: "2026-07-31", usuarioId: U.rh_admin.id, esperaMs: 3000 });
    const msCalc = Date.now() - tp;
    const quin = (await q("SELECT id, to_char(fecha_inicio,'YYYY-MM-DD') AS fi FROM asistencia_periodos WHERE fecha_inicio >= '2026-01-01' AND fecha_inicio < '2026-08-01' ORDER BY fecha_inicio")).rows;
    tp = Date.now();
    for (const qq of quin) { const c = await Motor.cerrarPeriodo({ id: qq.id, usuarioId: U.rh_admin.id, esperaMs: 3000 }); if (c.codigo !== "ok") console.log("   (aviso) no cerró", qq.fi, c.codigo); }
    const msCierre = Date.now() - tp;
    console.log(`   Motor: recalcular ene-jul 2026 (${rr.empleados} empleados, ${quin.length} quincenas) = ${msCalc} ms; cerrar las ${quin.length} = ${msCierre} ms`);
    const filas70 = [];
    quin.forEach((qq, ki) => { for (let e = 0; e < 5; e++) { const d = new Date(`${qq.fi}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 2 + e); while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1); const iso = d.toISOString().slice(0, 10); filas70.push({ _fila: filas70.length + 2, numero_nomina: `P${e + 1 + 5 * (ki % 14)}`, fecha_inicial: iso, fecha_final: iso }); } });
    const impP = await importarArchivo(b, T, filas70, { quincenas: false });
    ok(`se cargaron ${filas70.length} filas que tocan ${quin.length} quincenas cerradas`, impP.resp.every((x) => x.estado === 200) && impP.v.json.datos.quincenas.length === quin.length, JSON.stringify(impP.v.json.datos.resumen));
    const tiempos = [];
    let ultimo;
    for (let i = 0; i < 10; i++) {
      const ti = Date.now();
      ultimo = await http(b, "POST", "/api/vacaciones/historico/quincenas", T, { lote_id: impP.lote });
      tiempos.push(Date.now() - ti);
      if (ultimo.estado !== 200 || !ultimo.json.datos.pendientes) break;
    }
    console.log(`   /quincenas por tandas de 3: ${tiempos.length} llamadas, ms por llamada = ${tiempos.join(", ")} (máximo ${Math.max(...tiempos)} ms)`);
    ok("R2-4: 14 quincenas se reprocesan en ceil(14/3)=5 tandas, cada una bien por debajo de los 60 s del proxy", tiempos.length === 5 && Math.max(...tiempos) < 30000 && ultimo.json.datos.pendientes === false && ultimo.json.datos.quincenas.every((x) => x.resultado === "cerrada"), JSON.stringify(tiempos));
    await q("UPDATE asistencia_parametros SET valor='2026-09-01' WHERE clave='analisis_desde'");

    seccion("Migración sobre un entorno con solicitudes previas");
    ok("las solicitudes previas conservan origen 'solicitud'", (await cuenta("origen='solicitud'")) >= 1);
    ok("el índice único parcial impide duplicar un histórico aprobado", await q("INSERT INTO solicitudes_vacaciones (empleado_id, nombre, apellido_paterno, fecha_inicial, fecha_final, periodo, dias_periodo, dias_pendientes_inicial, dias_a_disfrutar, dias_pendientes_final, estatus, origen) SELECT empleado_id, nombre, apellido_paterno, fecha_inicial, fecha_final, periodo, dias_periodo, dias_pendientes_inicial, dias_a_disfrutar, dias_pendientes_final, 'aprobado', 'historico' FROM solicitudes_vacaciones WHERE origen='historico' AND estatus='aprobado' LIMIT 1").then(() => false, (e) => e.code === "23505"));
  } finally {
    b.proc.kill("SIGTERM");
    await dormir(500);
  }
  console.log(`\nResumen: ${pasaron} PASS, ${fallos.length} FAIL`);
  if (fallos.length) { console.log(fallos.map((x) => ` - ${x}`).join("\n")); process.exitCode = 1; }
  await pg.end();
}
main().catch((e) => { console.error("ERROR", e); process.exit(1); });
