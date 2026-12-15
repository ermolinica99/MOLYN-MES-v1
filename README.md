# Molyn MES

MES de planificación y OEE (Kave Home Yecla): tres pantallas HTML sobre Supabase y un solver en Python.

## Pantallas
- `dashboard_direccion.html`: Dirección (Resumen, Planta, Planificación, Trazabilidad, Informe, Configuración).
- `dashboard_estacion.html`: monitor de cada puesto de trabajo.
- `tablet_operador.html`: tablet del operario (ciclos, paradas, retrabajos).

Se sirven con un servidor estático local, por ejemplo `py -m http.server 8080` (o `iniciar_servidor_mes.bat`).

## Scripts
Necesitan las variables de entorno `SUPABASE_URL` y `SUPABASE_SERVICE_KEY` (service_role; nunca en el repositorio).

- `conector_solver_db.py`: planificación semanal automática. `py conector_solver_db.py --semana 42 [--dry-run]`.
- `generar_datos_demo.py`: datos de demostración (turnos y eventos marcados `DEMO`). `py generar_datos_demo.py` (resumen), `--aplicar`, `--borrar`.

## Base de datos
Las tablas nuevas nacen con RLS activado: hay que desactivarlo por tabla. Columnas añadidas recientemente:
- `turnos_tipo.parada_programada_min` (comida, minutos).
- `procesos.setup_estandar_seg` (setup estándar por proceso, segundos).

## Acceso y seguridad
- Las tres pantallas piden iniciar sesión (Supabase Auth). Roles en `app_metadata.role`: `planta` (tablets y monitores) y `direccion`. `superadmin: true` marca al superusuario que gestiona cuentas.
- `sql/01_roles.sql`, `sql/02_rls.sql` (RLS; `02_rls_rollback.sql` lo deshace) y `sql/03_superadmin.sql`.
- `supabase/functions/admin-usuarios/`: Edge Function para crear, desactivar y restablecer cuentas (Configuración → Cuentas, solo superusuario). Se despliega en Supabase → Edge Functions; usa la clave service_role que Supabase inyecta en el servidor.

### Defensas contra inyección de código (XSS)
- **Política de contenido** (`<meta http-equiv="Content-Security-Policy">` en cada página): `script-src 'self'` (sin scripts ni manejadores `onclick=` en línea),
  `connect-src` solo a nuestro proyecto de Supabase, `object-src 'none'`, `base-uri 'self'`. Aunque llegara texto malicioso a la pantalla, no se ejecuta ni puede enviar datos fuera.
  Por eso el JavaScript de cada pantalla vive en `app_direccion.js`, `app_estacion.js` y `app_tablet.js` y no dentro del HTML. Si se añade un recurso externo, hay que ampliar la política.
- **Sin CDN**: las librerías de terceros están en `vendor/` con versión fija (ver `vendor/README.md`).
- **Texto escapado** con `escHtml()` al pintar lo que escribe la tablet (OT, SKU, comentarios) y los datos de órdenes.
- **Validación en la base de datos**: `sql/05_validar_texto.sql` rechaza `< > " ' \`` en OT/SKU y `< >` en comentarios aunque se llame a la API directamente con la cuenta `planta`.
- `sql/04_vincular_monitor.sql`: tabla para vincular un monitor desde la tablet.

### Segundo factor (MFA) para Dirección
- Las cuentas de **Dirección** (incluido el superusuario) entran con contraseña **y** un código de 6 dígitos de una app de autenticación (TOTP). La primera vez se pide dar de alta el móvil (QR en pantalla); en los accesos siguientes, solo el código. La cuenta de **planta** sigue con solo contraseña (tablets y monitores).
- Se exige en tres capas: la pantalla de acceso (`auth.js`), la **base de datos** (`sql/06_mfa_obligatorio.sql`: sin segundo factor el rol `direccion` no ve nada) y la **Edge Function** `admin-usuarios` (rechaza al superusuario sin segundo factor).
- Orden de puesta en marcha: 1) fusionar la web; 2) comprobar en Supabase → Authentication → Multi-Factor que TOTP está activado; 3) entrar con cada cuenta de Dirección y dar de alta el móvil; 4) desplegar de nuevo la Edge Function; 5) ejecutar `sql/06_mfa_obligatorio.sql`.
- **Móvil perdido**: el superusuario pulsa «Quitar 2 pasos» en Configuración → Cuentas (la persona lo vuelve a configurar al entrar). Si es el propio superusuario quien lo pierde, se quita desde Supabase → Authentication → Users → el usuario → Remove MFA factor (o `delete from auth.mfa_factors where user_id = '…'`). Conviene tener una segunda cuenta de Dirección de respaldo.


### Una cuenta de planta por dispositivo
Cada tablet y cada monitor tiene su propia cuenta `planta`, ligada a **una estación** (`app_metadata.dispositivo` = `tablet`|`monitor` y `app_metadata.estacion_id`). Se crean en Configuración → Cuentas → Nueva cuenta (Planta → dispositivo + estación).
- La tablet/monitor arranca ya configurada con la estación de la cuenta; no muestra "Cambiar estación", "Vincular monitor" ni "QR para la tablet".
- RLS (`sql/07_dispositivos.sql`): una cuenta con estación solo lee/escribe eventos y turnos de **su** estación; los monitores no insertan eventos ni turnos; cada fila lleva `dispositivo_id` (la cuenta que la escribió, fijado por trigger).
- Una cuenta `planta` sin estación (la compartida antigua) sigue funcionando durante la transición. Al terminar: desactívala en Cuentas y, si se quiere, aplica el bloque "ENDURECER" del SQL.
- Si se pierde o roban un dispositivo: "Desactivar" su cuenta (la sesión ya abierta puede durar hasta ~1 h; se acorta en Supabase → Authentication → JWT expiry).
- Usa para estas cuentas un correo de un buzón que controles (p. ej. `tucorreo+tablet-tapicero10@dominio`): a ese buzón llegarían los avisos de recuperación de contraseña.

### QR por operario
Configuración → «QR de operarios» imprime un QR personal por operario activo (contenido `MOLYN-EMP:<código>`, no es una contraseña). En la tablet, «Iniciar turno» → «Escanear mi QR» selecciona al operario; después se pulsa «Comenzar turno».
