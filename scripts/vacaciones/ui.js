/* eslint-disable */
// Verificación en Chromium de "Importar histórico de vacaciones" (portal real + supabase simulado + backend y Postgres reales, datos ficticios).
// playwright y axe-core NO son dependencias del repo: indica PLAYWRIGHT_PATH y AXE_PATH (y LD_LIBRARY_PATH si faltan librerías del sistema). Uso:
//   VERIF_PG=postgres://postgres:CLAVE@127.0.0.1:55801/vh_ui PLAYWRIGHT_PATH=/ruta/node_modules/playwright AXE_PATH=/ruta/axe.min.js node scripts/vacaciones/ui.js
// La base debe tener el esquema (init.sql + 015) y ningún dato nuevo. Arranca el backend (4671) y Vite (5199) y los apaga al terminar.
const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const WT = path.resolve(__dirname, "../..");
const { Pool } = require(`${WT}/node_modules/pg`);
const jwt = require(`${WT}/node_modules/jsonwebtoken`);
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright");
const AXE = fs.readFileSync(process.env.AXE_PATH || require.resolve("axe-core/axe.min.js"), "utf8");
const PG = new URL(process.env.VERIF_PG);
const SECRETO = crypto.randomBytes(32).toString("hex");
const SC = fs.mkdtempSync(path.join(os.tmpdir(), "vh-ui-"));
const pg = new Pool({ connectionString: process.env.VERIF_PG, max: 3 });
const q = (s, p) => pg.query(s, p);
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
let pasan = 0; const fallan = [];
const ok = (n, c, d = "") => { if (c) { pasan++; console.log("  PASS " + n); } else { fallan.push(n); console.log("  FAIL " + n + " " + d); } };

async function sembrar() {
  const d = (await q("INSERT INTO departamentos (nombre) VALUES ('Depto UI') ON CONFLICT (nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING id")).rows[0].id;
  for (let i = 1; i <= 4; i++) await q("INSERT INTO empleados (nombre, apellido_paterno, numero_nomina, estatus, fecha_ingreso, departamento_id) VALUES ($1,$2,$3,'activo','2020-01-01',$4)", [`Nom${i}`, `Pat${i}`, `9100${i}`, d]);
  const tokens = {};
  for (const rol of ["rh_admin", "portal_admin", "rh_empleado"]) {
    const uid = crypto.randomUUID();
    const u = await q("INSERT INTO usuarios (correo, nombre, apellido, auth_uid) VALUES ($1,$2,'Ficticio',$3) RETURNING id", [`${rol}@ejemplo.invalid`, rol, uid]);
    await q("INSERT INTO usuario_rol (usuario_id, rol_id) SELECT $1, id FROM roles WHERE nombre=$2", [u.rows[0].id, rol]);
    tokens[rol] = jwt.sign({ sub: uid, aud: "authenticated", role: "authenticated" }, SECRETO, { algorithm: "HS256", expiresIn: "2h" });
  }
  return tokens;
}
function lanzar(cmd, args, env) {
  const p = spawn(cmd, args, { cwd: WT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  p.salida = [];
  p.stdout.on("data", (x) => p.salida.push(String(x))); p.stderr.on("data", (x) => p.salida.push(String(x)));
  return p;
}
async function esperarUrl(url, p) {
  for (let i = 0; i < 150; i++) { try { if ((await fetch(url)).status < 500) return; } catch {} await dormir(200); }
  throw new Error("no arrancó " + url + " " + p.salida.join("").slice(-400));
}
const csv = (nombre, filas) => { const f = path.join(SC, nombre); fs.writeFileSync(f, "﻿" + filas.join("\r\n") + "\r\n"); return f; };
async function axe(page, sel) {
  await page.evaluate(AXE);
  return page.evaluate(async (s) => (await window.axe.run(document.querySelector(s), { runOnly: ["wcag2a", "wcag2aa", "wcag21aa", "best-practice"] })).violations.map((v) => ({ id: v.id, n: v.nodes.length })), sel);
}

(async () => {
  const tokens = await sembrar();
  const api = lanzar(process.execPath, ["modules/portal/backend/app.js"], {
    POSTGRES_HOST: PG.hostname, POSTGRES_PORT: PG.port, POSTGRES_DB: PG.pathname.slice(1), POSTGRES_USER: PG.username, POSTGRES_PASSWORD: decodeURIComponent(PG.password),
    SUPABASE_JWT_SECRET: SECRETO, PORT: "4671", NODE_ENV: "test", INGESTA_PORT: "", ASISTENCIA_MOTOR_ACTIVO: "false", PG_POOL_MAX: "8", SUPABASE_URL: "http://127.0.0.1:1", SUPABASE_SERVICE_ROLE_KEY: "x",
  });
  const web = lanzar(process.execPath, ["node_modules/vite/bin/vite.js", "--config", "scripts/vacaciones/vite.config.mjs"], { VERIF_API_PORT: "4671", VERIF_WEB_PORT: "5199" });
  let browser;
  try {
    await esperarUrl("http://127.0.0.1:4671/api/salud", api);
    await esperarUrl("http://127.0.0.1:5199/", web);
    const URL = "http://127.0.0.1:5199/rh/vacaciones/listado";
    const abrir = async (rol, ancho = 1280, alto = 900) => {
      const b = await chromium.launch();
      const ctx = await b.newContext({ viewport: { width: ancho, height: alto }, locale: "es-MX", acceptDownloads: true });
      await ctx.addInitScript((t) => localStorage.setItem("harness_token", t), tokens[rol]);
      const page = await ctx.newPage();
      const consola = [];
      page.on("console", (m) => { if (m.type() === "error") consola.push(m.text()); });
      page.on("pageerror", (e) => consola.push("PAGEERROR " + e.message));
      return { b, page, consola };
    };

    console.log("\n== A. Quién ve el botón");
    for (const [rol, ve] of [["rh_admin", true], ["rh_empleado", false], ["portal_admin", false]]) {
      const { b, page } = await abrir(rol);
      await page.goto(URL);
      await dormir(1500);
      ok(`${rol}: botón 'Importar histórico' ${ve ? "visible" : "oculto"}`, (await page.getByRole("button", { name: /Importar histórico/ }).count()) === (ve ? 1 : 0));
      await b.close();
    }

    const { b, page, consola } = await abrir("rh_admin");
    browser = b;
    await page.goto(URL);
    const boton = page.getByRole("button", { name: /Importar histórico/ });
    await boton.waitFor();
    await boton.click();
    const dlg = page.getByRole("dialog", { name: "Importar histórico de vacaciones" });
    await dlg.waitFor();

    console.log("\n== B. Diálogo y plantilla");
    const t0 = await dlg.innerText();
    ok("el aviso dice: ya aprobadas, días hábiles, año natural, cupo, quincenas y calendario", /YA APROBADAS/.test(t0) && /días hábiles/.test(t0) && /año natural/.test(t0) && /cupo/.test(t0) && /quincenas ya cerradas/.test(t0) && /descansos otorgados/.test(t0));
    ok("columnas: nómina, CURP, fecha inicial*, fecha final*, observaciones", /Fecha inicial \*/.test(t0) && /Fecha final \*/.test(t0) && /Número de nómina/.test(t0) && /Observaciones/.test(t0));
    const [descarga] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: /Descargar plantilla de ejemplo/ }).click()]);
    const plantilla = fs.readFileSync(await descarga.path(), "utf8");
    ok("plantilla CSV con datos ficticios marcados EJEMPLO", /"Número de nómina","CURP","Fecha inicial","Fecha final","Días","Observaciones"/.test(plantilla) && /EJEMPLO/.test(plantilla) && /90001/.test(plantilla), plantilla);
    ok("nombre del archivo: plantilla_vacaciones_historico.csv", descarga.suggestedFilename() === "plantilla_vacaciones_historico.csv");

    console.log("\n== C. Topes (1 000 filas / 1 MB)");
    const CAB = "Número de nómina,CURP,Fecha inicial,Fecha final,Días,Observaciones";
    await dlg.locator('input[type="file"]').setInputFiles(csv("1001.csv", [CAB, ...Array.from({ length: 1001 }, (_, i) => `N${i},,2025-03-10,2025-03-11,,`)]));
    await dlg.getByText(/1001 filas; el máximo es 1000/).waitFor();
    ok("1001 filas: mensaje claro y no pasa a la vista previa", (await dlg.getByRole("button", { name: /Verificar filas/ }).count()) === 0);
    fs.writeFileSync(path.join(SC, "pesado.csv"), `${CAB}\r\nN1,,2025-03-10,2025-03-11,,${"x".repeat(1.2 * 1024 * 1024)}\r\n`);
    await dlg.locator('input[type="file"]').setInputFiles(path.join(SC, "pesado.csv"));
    await dlg.getByText(/pesa más de 1 MB/).waitFor();
    ok("más de 1 MB: mensaje claro", true);

    console.log("\n== D. Vista previa obligatoria, fechas de Excel y aplicar");
    const archivo = csv("mix.csv", [CAB,
      "91001,,2025-02-03,2025-02-07,,Prueba uno",
      "91002,,29/12/2025,02/01/2026,,cruce de año (DD/MM)",
      "91003,,2025-04-01,2025-04-30,,saldo negativo",
      "91001,,2025-02-05,2025-02-06,,traslape con la fila 2",
      ",,2025-02-05,2025-02-06,,sin identificador",
      "91004,,45995,45996,,serial de Excel",
      "91004,,2025-12-10,2025-12-11,5,Días distinto del cálculo",
    ]);
    await dlg.locator('input[type="file"]').setInputFiles(archivo);
    await dlg.getByText("7 filas detectadas").waitFor();
    ok("sin vista previa del servidor no hay botón de cargar", (await dlg.getByRole("button", { name: /^Cargar / }).count()) === 0 && (await dlg.getByRole("button", { name: /Verificar filas/ }).count()) === 1);
    const antes = Number((await q("SELECT COUNT(*) FROM solicitudes_vacaciones")).rows[0].count);
    await dlg.getByRole("button", { name: /Verificar filas/ }).click();
    await dlg.getByText(/Vista previa del servidor: todavía no se cargó nada/).waitFor();
    const tv = await dlg.innerText();
    ok("resumen: 5 por cargar, 2 con error", /5 por cargar/.test(tv) && /2 con error/.test(tv), tv.slice(0, 500));
    ok("tramos por año con saldo y aviso de cruce de año y saldo negativo", /2025: 3 días/.test(tv) && /2026: 1 día/.test(tv) && /cruza el cambio de año/.test(tv) && /saldo negativo en 2025/.test(tv), tv);
    ok("Días del archivo distinto del cálculo: advertencia con ambos valores", /el archivo dice 5 días y el servidor calculó 2/.test(tv), tv.slice(-600));
    ok("traslape dentro del archivo y falta de identificador legibles", /Se traslapa con la fila 2 del archivo/.test(tv) && /identificador/.test(tv));
    ok("el serial de Excel 45995 llega como 04/12/2025", /04\/12\/2025/.test(tv), tv.slice(0, 1500));
    ok("verificar NO escribió nada", Number((await q("SELECT COUNT(*) FROM solicitudes_vacaciones")).rows[0].count) === antes);
    let v = await axe(page, '[role="dialog"]');
    ok("axe en la vista previa: 0 violaciones", v.length === 0, JSON.stringify(v));
    await page.screenshot({ path: path.join(SC, "cap-hv-vista-previa.png") });
    const aplicar = dlg.getByRole("button", { name: /^Cargar \d+ registros/ });
    ok("el botón dice cuántos registros y días", (await aplicar.count()) === 1, await dlg.innerText());
    await aplicar.click();
    await dlg.getByRole("heading", { name: "Resultado de la importación" }).waitFor();
    const tr = await dlg.innerText();
    ok("resultado: registros cargados, errores con fila y bloque de quincenas", /Registros cargados/.test(tr) && /2\s*Errores/.test(tr) && /Ninguna quincena cerrada/.test(tr), tr.slice(0, 600));
    ok("BD: 6 registros históricos aprobados (5 filas, una cruza el año)", Number((await q("SELECT COUNT(*) FROM solicitudes_vacaciones WHERE origen='historico' AND estatus='aprobado'")).rows[0].count) === antes + 6);
    v = await axe(page, '[role="dialog"]');
    ok("axe en el resultado: 0 violaciones", v.length === 0, JSON.stringify(v));
    await page.screenshot({ path: path.join(SC, "cap-hv-resultado.png") });
    await dlg.getByRole("button", { name: "Cerrar", exact: true }).last().click();
    await page.waitForSelector('[role="dialog"]', { state: "detached" });
    ok("al cerrar, el foco vuelve al botón", await page.evaluate(() => document.activeElement && /Importar histórico/.test(document.activeElement.textContent)));
    await page.locator("select").first().selectOption("2025").catch(() => {});
    await page.getByRole("button", { name: "Aplicar" }).click();
    await page.getByText("Nom1 Pat1").first().waitFor();
    ok("el listado se recargó y rotula 'Histórico'", (await page.getByText("Histórico", { exact: true }).count()) >= 1);
    ok("las históricas no ofrecen Aprobar/Rechazar", (await page.getByRole("button", { name: "Aprobar" }).count()) === 0);

    console.log("\n== E. Repetir el archivo: ya cargadas, nada que cargar");
    await page.getByRole("button", { name: /Importar histórico/ }).click();
    await dlg.locator('input[type="file"]').setInputFiles(archivo);
    await dlg.getByText("7 filas detectadas").waitFor();
    await dlg.getByRole("button", { name: /Verificar filas/ }).click();
    await dlg.getByText(/Vista previa del servidor/).waitFor();
    const te = await dlg.innerText();
    ok("las 5 filas buenas salen 'ya cargadas' y no se ofrece cargar", /5 ya cargadas/.test(te) && (await dlg.getByRole("button", { name: "No hay vacaciones por cargar" }).isDisabled()), te.slice(0, 300));
    console.log("\n== E2. Quincena pendiente de una importación anterior: banner y reintento (motor real)");
    await q("INSERT INTO asistencia_periodos (fecha_inicio, fecha_fin, estado, cerrado_en, tipo_cierre) VALUES ('2026-10-01','2026-10-15','cerrado',NOW(),'manual') ON CONFLICT DO NOTHING");
    const pid = (await q("SELECT id FROM asistencia_periodos WHERE fecha_inicio='2026-10-01'")).rows[0].id;
    await q("INSERT INTO vacaciones_historico_quincenas (lote_importacion, periodo_id, estado) VALUES ($1,$2,'ocupado')", [crypto.randomUUID(), pid]);
    await dlg.focus();
    await page.keyboard.press("Escape");
    await page.waitForSelector('[role="dialog"]', { state: "detached" });
    await page.getByRole("button", { name: /Importar histórico/ }).click();
    await dlg.locator('input[type="file"]').setInputFiles(archivo);
    await dlg.getByText("7 filas detectadas").waitFor();
    await dlg.getByRole("button", { name: /Verificar filas/ }).click();
    await dlg.getByText(/Vista previa del servidor/).waitFor();
    ok("la vista previa muestra el banner de quincenas pendientes con el botón de reintento", /1 quincena de asistencia que una importación anterior dejó/.test(await dlg.innerText()) && (await dlg.getByRole("button", { name: "Reintentar quincenas pendientes" }).count()) === 1);
    await dlg.getByRole("button", { name: "Reintentar quincenas pendientes" }).click();
    await dlg.getByText(/1 cerradas de nuevo, 0 siguen pendientes/).waitFor();
    ok("el reintento reabre, recalcula y cierra de nuevo con el motor real", (await q("SELECT estado, veces_reabierto FROM asistencia_periodos WHERE id=$1", [pid])).rows[0].estado === "cerrado" && (await q("SELECT estado FROM vacaciones_historico_quincenas WHERE periodo_id=$1", [pid])).rows[0].estado === "cerrada");
    await page.screenshot({ path: path.join(SC, "cap-hv-reintento.png") });

    console.log("\n== E3. Aviso PERSISTENTE en el listado (R2-1)");
    await q("INSERT INTO asistencia_periodos (fecha_inicio, fecha_fin, estado, cerrado_en, tipo_cierre) VALUES ('2026-10-16','2026-10-31','cerrado',NOW(),'manual') ON CONFLICT DO NOTHING");
    const pid2 = (await q("SELECT id FROM asistencia_periodos WHERE fecha_inicio='2026-10-16'")).rows[0].id;
    await q("INSERT INTO vacaciones_historico_quincenas (lote_importacion, periodo_id, estado) VALUES ($1,$2,'abierta_cierre')", [crypto.randomUUID(), pid2]);
    await page.keyboard.press("Escape").catch(() => {});
    await page.reload();
    await page.getByRole("button", { name: /Importar histórico/ }).waitFor();
    const aviso = page.getByRole("note").filter({ hasText: "Quincenas pendientes de reproceso" });
    await aviso.waitFor();
    ok("el listado muestra el aviso persistente (sin abrir el importador) con el botón de reintento", /1 quincena/.test(await aviso.innerText()) && (await aviso.getByRole("button", { name: "Reintentar quincenas pendientes" }).count()) === 1);
    await aviso.getByRole("button", { name: "Reintentar quincenas pendientes" }).click();
    await page.getByText(/Resultado: 1 cerradas de nuevo, 0 siguen pendientes/).waitFor();
    ok("el reintento (por tandas, motor real) cierra la quincena y el aviso se resuelve", (await q("SELECT estado FROM asistencia_periodos WHERE id=$1", [pid2])).rows[0].estado === "cerrado");
    await page.reload();
    await page.getByRole("button", { name: /Importar histórico/ }).waitFor();
    await dormir(800);
    ok("tras resolver, el aviso ya no aparece al recargar", (await page.getByText("Quincenas pendientes de reproceso").count()) === 0);
    await page.getByRole("button", { name: /Importar histórico/ }).click();
    await dlg.waitFor();

    console.log("\n== F. Teclado y móvil");
    await dlg.focus();
    await page.keyboard.press("Escape");
    await page.waitForSelector('[role="dialog"]', { state: "detached" });
    ok("Escape cierra el diálogo", true);
    await page.setViewportSize({ width: 360, height: 740 });
    await page.getByRole("button", { name: /Importar histórico/ }).click();
    await dlg.waitFor();
    ok("a 360 px el diálogo no desborda horizontalmente", await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    ok("sin errores de consola", consola.length === 0, consola.join(" | ").slice(0, 400));
  } finally {
    if (browser) await browser.close().catch(() => {});
    api.kill("SIGTERM"); web.kill("SIGTERM");
    await dormir(500);
    await pg.end();
  }
  console.log(`\nResumen: ${pasan} PASS, ${fallan.length} FAIL`);
  if (fallan.length) { console.log(fallan.map((x) => " - " + x).join("\n")); process.exitCode = 1; }
  console.log("capturas en", SC);
})().catch((e) => { console.error("ERROR", e); process.exit(1); });
