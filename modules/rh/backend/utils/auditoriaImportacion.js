const { registrarAccion } = require("../../../auditoria/backend/services/auditoria.service");

// Auditoría de una importación masiva: solo conteos, nunca datos personales. La IP se recorta a 45 caracteres
// (ip_origen es VARCHAR(45): un X-Forwarded-For largo haría fallar el INSERT y se perdería el registro) y un fallo de
// la auditoría nunca bloquea la importación. `accion` admite hasta 20 caracteres (columna VARCHAR(20)). `modulo` es "rh" salvo que otro módulo (p. ej. "portal") reutilice la función.
async function auditarImportacion(req, tabla, accion, conteos, registroId = "importacion", modulo = "rh") {
  try {
    const xff = req.headers && req.headers["x-forwarded-for"];
    const reqAuditoria = {
      user: req.user,
      socket: req.socket,
      headers: { ...(req.headers || {}), "x-forwarded-for": xff ? String(xff).slice(0, 45) : undefined },
    };
    await registrarAccion(reqAuditoria, modulo, tabla, registroId, accion, null, conteos);
  } catch (errorAuditoria) {
    console.error("Error al registrar auditoría de la importación:", errorAuditoria.message);
  }
}

// Variante TRANSACCIONAL: inserta con el cliente de la transacción de quien llama y NO traga el error (falla ruidosa: se deshace todo).
// Mismos campos y recortes que la variante normal.
async function auditarImportacionTx(cliente, req, tabla, accion, conteos, registroId = "importacion", modulo = "rh") {
  const xff = req.headers && req.headers["x-forwarded-for"];
  const ip = (xff ? String(xff) : req.socket && req.socket.remoteAddress) || null;
  const ua = req.headers && req.headers["user-agent"];
  await cliente.query(
    `INSERT INTO auditoria (usuario_id, modulo, tabla, registro_id, accion, valores_previos, valores_nuevos, ip_origen, user_agent)
     VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, $8)`,
    [req.user && (req.user.usuario_id || req.user.id) || null, modulo, tabla, String(registroId), accion, JSON.stringify(conteos), ip ? String(ip).slice(0, 45) : null, ua ? String(ua).slice(0, 255) : null],
  );
}

module.exports = { auditarImportacion, auditarImportacionTx };
