const { Router } = require("express");
const ControladorVacaciones = require("../controllers/vacaciones.controller");
const SolicitudVacaciones = require("../models/solicitudVacaciones.model");
const { authenticateJWT } = require("../../../portal/backend/middleware/auth.middleware");
const { verificarPermiso } = require("../../../portal/backend/middleware/permisos.middleware");
const {
  accesoEmpleado,
  empleadoPropioEnPeticion,
  validarId,
} = require("../middleware/acceso-empleado.middleware");

const router = Router();
router.use(authenticateJWT);

// "RH" para vacaciones = Empleados:edicion (rh_empleado tiene Vacaciones:edicion para solicitar)
const RH = { opcion: "Vacaciones", opcionRH: "Empleados", tipoRH: "edicion" };

// Importar histórico de vacaciones (solo RH = Empleados:edicion: rh_admin y super_admin). Antes de cualquier ruta con :id.
const ControladorHistorico = require("../controllers/vacacionesHistorico.controller");
const soloRH = verificarPermiso("rh", "Empleados", "edicion");
router.get("/historico/pendientes", soloRH, ControladorHistorico.pendientes);
router.post("/historico/verificar", soloRH, ControladorHistorico.verificar);
router.post("/historico/importar", soloRH, ControladorHistorico.importar);
router.post("/historico/quincenas", soloRH, ControladorHistorico.quincenas);
router.post("/historico/anular", soloRH, ControladorHistorico.anular);

// Carga la solicitud una vez y devuelve su empleado
const empleadoDeLaSolicitud = async (req) => {
  req.recurso = await SolicitudVacaciones.obtenerPorId(req.params.id);
  return req.recurso && req.recurso.empleado_id;
};
// Jefe VIGENTE del empleado (jefe_vigente_id viene del JOIN con empleados), no el guardado al crear
const esJefeDeLaSolicitud = (req, propio) =>
  Boolean(req.recurso) &&
  req.recurso.jefe_vigente_id != null &&
  String(req.recurso.jefe_vigente_id) === String(propio.id) &&
  String(req.recurso.empleado_id) !== String(propio.id);

router.get(
  "/saldo",
  verificarPermiso("rh", "Vacaciones", "consulta"),
  empleadoPropioEnPeticion({ ...RH, origen: "query", campo: "empleado_id" }),
  ControladorVacaciones.obtenerSaldo,
);
// Vista previa y ocupación del departamento (solo fechas, nunca nombres). Deben ir antes de "/:id".
// empleado_id solo lo puede pedir quien actúa por otro (RH); el resto consulta el suyo.
router.get(
  "/disponibilidad",
  verificarPermiso("rh", "Vacaciones", "consulta"),
  empleadoPropioEnPeticion({ ...RH, origen: "query", campo: "empleado_id" }),
  ControladorVacaciones.disponibilidad,
);
router.get(
  "/ocupacion",
  verificarPermiso("rh", "Vacaciones", "consulta"),
  empleadoPropioEnPeticion({ ...RH, origen: "query", campo: "empleado_id" }),
  ControladorVacaciones.ocupacion,
);
// El controlador limita el listado: RH todo, el resto sus solicitudes y las de sus subordinados
router.get("/", verificarPermiso("rh", "Vacaciones", "consulta"), ControladorVacaciones.listar);
router.get(
  "/:id",
  verificarPermiso("rh", "Vacaciones", "consulta"),
  validarId("id"),
  accesoEmpleado({ ...RH, obtenerEmpleadoId: empleadoDeLaSolicitud, permitirSi: esJefeDeLaSolicitud }),
  ControladorVacaciones.obtener,
);
router.post(
  "/",
  verificarPermiso("rh", "Vacaciones", "edicion"),
  empleadoPropioEnPeticion({ ...RH, origen: "body", campo: "empleado_id" }),
  ControladorVacaciones.crear,
);
// Aprobar/rechazar: RH o jefe inmediato VIGENTE del solicitante; nunca el propio solicitante (tampoco RH)
router.put(
  "/:id/responder",
  verificarPermiso("rh", "Vacaciones", "edicion"),
  validarId("id"),
  accesoEmpleado({
    ...RH,
    obtenerEmpleadoId: empleadoDeLaSolicitud,
    permitirDueno: false,
    mensajePropio: ControladorVacaciones.MSG_PROPIA,
    mensajeSinAutoridad: ControladorVacaciones.MSG_SIN_AUTORIDAD,
    permitirSi: esJefeDeLaSolicitud,
  }),
  ControladorVacaciones.responder,
);

module.exports = router;
