# Importar histórico de vacaciones

Pantalla: RH > Vacaciones > **Solicitudes de vacaciones** > **⬆ Importar histórico** (`/rh/vacaciones/listado`). El botón solo lo ve quien
tiene `rh/Empleados:edición` (**rh_admin** y **super_admin**; `portal_admin` no) y el servidor lo exige igual en las 4 rutas. Acepta `.xlsx`,
`.xls` y `.csv`; máximo **1 000 filas y 1 MB** por archivo. Todos los datos de la plantilla de ejemplo son ficticios.

Sirve para cargar de una vez las vacaciones que los empleados ya disfrutaron (desde 2025): una fila = una salida (empleado, fecha inicial,
fecha final). No pasa por solicitud, aprobación ni avisos, no cuenta contra el cupo del departamento y no bloquea fechas pasadas.

## Columnas

| Columna | Regla |
|---|---|
| Número de nómina / CURP | Una basta. Si vienen las dos deben ser del **mismo** empleado. La nómina se compara sin distinguir mayúsculas; `0123` y `123` **no** son la misma (error de "posible duplicado": corrígelo). Una nómina o CURP que coincide con más de un empleado es error. |
| Fecha inicial / Fecha final | Obligatorias. `AAAA-MM-DD`, `DD/MM/AAAA`, serial de Excel o celda con formato fecha. Máximo 366 días por fila. |
| Observaciones | Opcional (500 caracteres). Se guarda en la solicitud. |

## Qué hace cada fila

* Crea una solicitud **aprobada** con `origen = 'historico'`, `autoriza_nombre = 'Importación histórica'`, sin `autoriza_id` ni `fecha_autoriza`, y sin
  notificar a nadie. El nombre, nómina, departamento, ubicación y jefe guardados son los **actuales** del empleado (el sistema no tiene historial de
  esos cambios); la antigüedad es la del periodo.
* **Periodo = año natural** de la fecha (igual que las solicitudes normales). Un rango que **cruza el 31-dic se parte en dos registros**, uno por año,
  cada uno con su periodo, sus días y su saldo.
* **Días hábiles** los calcula el servidor: lunes a viernes sin festivos oficiales ni descansos otorgados del Calendario. Un tramo sin días hábiles no
  se carga (aviso); una fila sin ningún día hábil es error. Un Día Actividad Empresa en el rango solo avisa (no bloquea: es histórico).
* `dias_pendientes_inicial/final` se calculan en orden cronológico por empleado y periodo, partiendo de lo ya aprobado en la BD; lo ya guardado nunca
  se recalcula. Si un empleado tiene filas de un mismo periodo en lotes distintos y desordenadas por fecha, sus snapshots reflejan el orden de
  aplicación (el saldo mostrado en pantalla siempre es dinámico y correcto).
* **Saldo negativo** = advertencia (y conteo de empleados): se carga igual.
* **Fechas futuras** se aceptan como aprobadas y se marcan "FUTURA" en la vista previa. Una solicitud pendiente real que se apruebe después puede
  dar 409 por saldo; el histórico sí resta saldo.
* **Errores** (no se carga nada de esa fila): traslape con una solicitud pendiente/aprobada del empleado (de cualquier origen) o con una fila anterior
  del archivo (la segunda es el error), fecha anterior al ingreso, posterior a la baja, empleado no encontrado, el empleado del propio usuario que
  importa ("nunca lo propio"), año sin festivos oficiales cargados.
* Un empleado **de baja** se permite si el rango cae dentro de su vigencia (ingreso ... baja). Sin fecha de ingreso es advertencia.
* **Idempotencia:** el índice único parcial `uq_sol_vac_historico (empleado_id, fecha_inicial, fecha_final) WHERE origen='historico' AND estatus='aprobado'`
  hace que reimportar el mismo archivo no duplique: lo ya cargado sale "Ya cargada" (sin cambios).

## Flujo en pantalla

1. Elegir el archivo -> **Verificar filas** (vista previa del servidor, **no escribe nada**): una fila por fila con empleado (nombre actual), fechas,
   tramos por año con saldo antes -> después, FUTURA, advertencias, errores y las **quincenas cerradas que se reabrirían**.
2. **Cargar N registros**: el servidor exige, por cada fila bien formada, una **huella firmada** (HMAC) de ESA vista previa, de ese usuario y de ese lote
   (vence a los 30 min); sin ella, 400 y no se escribe nada. Se aplica por lotes de 100 filas; cada lote es una transacción con SAVEPOINT por fila.
3. Al terminar los lotes, la pantalla pide el **reproceso de quincenas** (siguiente sección) y muestra el reporte por fila y por quincena.

## Prerrequisito: el Calendario

Los días hábiles salen del Calendario laboral, así que **antes de cargar un año debe estar completo**:

* **Festivos oficiales 2025:** la migración `015-vacaciones-historico.sql` siembra los 7 de ley (1 ene, 3 feb, 17 mar, 1 may, 16 sep, 17 nov, 25 dic).
  Es idempotente, usa `ON CONFLICT DO NOTHING` y **solo siembra si 2025 no tiene ningún festivo `oficial`**: una edición o un borrado de RH nunca se pisa ni
  reaparece. Si RH ya cargó algunos 2025 a mano, la migración no agrega los demás: revísalos.
* **Descansos otorgados por la empresa en 2025** (puentes, etc.): **NO se siembran; los carga RH** en la pantalla de Calendario (tipo "otorgado")
  **antes** de importar. Sin ellos, esos días se contarán como hábiles y el saldo saldrá de menos.
* Un año sin ningún festivo oficial cargado (p. ej. 2024) hace que sus filas sean error ("cárgalos en Calendario antes de importar"); 2026 y 2027 ya vienen
  sembrados por la 009.

## Qué pasa con las quincenas de asistencia

El motor de asistencia solo califica días desde `analisis_desde` (por omisión 2026-09-01) y **no recalcula quincenas cerradas**. Para que lo cargado se refleje:

* Tras aplicar, para cada quincena **cerrada** que tenga resultados de asistencia de los empleados afectados en días **>= analisis_desde**, el servidor
  **reabre** (motivo automático "Importación de histórico de vacaciones", queda en `reabierto_motivo`), el motor **recalcula** y la **vuelve a cerrar**
  (cierre manual a nombre de quien importa). Usa los servicios del motor (`reabrirPeriodo`/`cerrarPeriodo`) y su candado 4501; corre **después** del COMMIT
  del lote, nunca dentro de la transacción de la importación.
* Si el recálculo o el cierre **falla**, o quedan días `pendiente` por calificar, la quincena **queda ABIERTA** (nunca cerrada con datos a medias) y se
  reporta. Quedará con `no_cerrar_automatico = true`: ciérrala a mano en Asistencia > Periodos cuando se resuelva. Si el motor está ocupado (esperó 8 s)
  la quincena **no se toca** y sigue cerrada: pide reprocesar (`POST /api/vacaciones/historico/quincenas` con el mismo `lote_id`) o reábrela a mano.
* Filas anteriores a `analisis_desde` no afectan al motor: no reabren nada.
* Cada reapertura y cierre queda en auditoría (`REABRIR_PERIODO` / `CERRAR_PERIODO` con `origen: importar_vacaciones`) y un resumen `IMPORTAR_VAC_QUINC`.
  Cada quincena reabierta aumenta `veces_reabierto`. La operación puede tardar (recalcula quincenas completas); es normal.

## Qué pasa con los cupos

Nada: el histórico **no consume ni valida cupo** y no bloquea fechas. Solo cuenta en el cupo de los días pasados (`ocupacionPorDia` cuenta aprobadas del
departamento), por lo que no afecta a solicitudes futuras. Lo mismo para las fechas futuras cargadas como aprobadas: **sí** ocupan cupo esos días.

## Concurrencia y límites

* Candado de aplicación **4801** (clave 1) por lote y luego **4217** por cada empleado (mismo candado que crear/aprobar vacaciones) en orden ascendente
  de id: un alta manual de vacaciones simultánea y la importación **nunca** dejan dos filas vigentes traslapadas. Lock timeout 3 s: si hay otra
  importación en curso el lote responde **409** y no se aplicó nada (la pantalla reintenta 3 veces). Máximo 2 lotes simultáneos por proceso.
* Vista previa: 1 000 filas por petición (la ruta admite 1 MB); aplicación: 200 por petición (el navegador envía 100).

## Auditoría

`IMPORTAR_VACACIONES` (por lote), `IMPORTAR_VAC_QUINC`, `REABRIR_PERIODO`, `CERRAR_PERIODO` y `ANULAR_VAC_HIST`: **solo conteos e ids** (`lote_id`, filas,
registros, días, ids de solicitudes y de quincenas). Nunca nombres, nóminas, CURP ni fechas. La consola del servidor no imprime datos de filas.

## Cómo revertir un lote

Cada fila cargada guarda el `lote_importacion` (UUID de la vista previa). El `lote_id` aparece en la respuesta de la vista previa, en la auditoría
(`IMPORTAR_VACACIONES`, `registro_id`) y en la base (`SELECT DISTINCT lote_importacion, MIN(fecha_creacion) FROM solicitudes_vacaciones WHERE origen='historico' GROUP BY 1`).

```
POST /api/vacaciones/historico/anular      (rh_admin o super_admin)
{ "lote_id": "<uuid>", "confirmar": true }
```

* Pasa a `rechazado` (motivo "Importación histórica anulada") **solo** las filas `origen='historico'` aprobadas de ese lote; **no borra nada** y
  **nunca toca solicitudes reales** ni de otros lotes. Dejan de restar saldo, de contar para el motor y salen del índice de idempotencia: el rango corregido
  se puede volver a cargar.
* Toma los mismos candados (4801 y 4217 por empleado) y reprocesa las quincenas cerradas que esas filas tocaban (misma regla de arriba).
* Auditoría `ANULAR_VAC_HIST` con conteos e ids. Un lote sin filas vigentes devuelve `anuladas: 0`.
* No hay botón: es una acción de operación. Ejemplo con la sesión de RH: `curl -X POST https://<host>/api/vacaciones/historico/anular -H "Authorization: Bearer <token>" -H "Content-Type: application/json" -d '{"lote_id":"<uuid>","confirmar":true}'`.

## Verificación

`node scripts/vacaciones/verificar-historico.js --pg postgres://postgres:CLAVE@127.0.0.1:PUERTO/BASE` (Postgres desechable con `init.sql` + la 015;
arranca el backend real y usa el motor real): permisos por rol, vista previa sin escritura, reglas de fila, huella, idempotencia, auditoría sin datos
personales, concurrencia con alta manual y entre lotes, candado 4801, reapertura/recálculo/cierre con el motor, fallo simulado del recálculo y del cierre,
concurrencia con el motor y anulación.
