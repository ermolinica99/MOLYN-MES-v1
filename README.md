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


### QR por operario
Configuración → «QR de operarios» imprime un QR personal por operario activo (contenido `MOLYN-EMP:<código>`, no es una contraseña). En la tablet, «Iniciar turno» → «Escanear mi QR» selecciona al operario; después se pulsa «Comenzar turno».

### Estación fija en la tablet
Una tablet se configura una vez (escaneando el QR del puesto o eligiéndolo) y desde entonces arranca siempre en esa estación. No hay botón «Cambiar estación» a la vista: si la tablet se traslada, se mantiene pulsado el nombre de la estación 3 segundos (o se abre con `?cambiar`). En iPad/iPhone conviene «Añadir a pantalla de inicio»: Safari puede borrar los datos de webs que no se usan en una semana.

### Escaneo de secretos (gitleaks)
Se ha pasado gitleaks (última versión, reglas por defecto) sobre **todo el historial de git** (36 commits) y sobre los archivos actuales. Solo detecta la clave `sb_publishable_…` de Supabase, que es pública por diseño (va en el navegador; la protección real es RLS), y `.gitleaks.toml` permite exactamente ese formato. Resultado con esa configuración: **0 hallazgos**. Una clave `service_role`, un token de GitHub u otro secreto seguiría detectándose (comprobado con una clave falsa). Para repetirlo:
```bash
gitleaks git . --log-opts="--all" -c .gitleaks.toml
gitleaks dir . -c .gitleaks.toml
```

### Escapado de HTML
Todo texto que viene de la base de datos (nombres, códigos, zonas, motivos, OT, SKU, mensajes de error…) se escapa con `escHtml` antes de insertarse con `innerHTML` en Dirección, tablet y monitor. Se comprobó con datos de prueba envenenados (`<i class="PWN">` en todos los campos de texto): 0 elementos inyectados en todas las pantallas. La política de seguridad del navegador (CSP) queda como segunda barrera.

### Auditoría de las reglas de seguridad (RLS)
Tres herramientas para comprobar la base **real** (no cambian ningún dato):
1. `sql/auditoria_1_estatica.sql` (SQL Editor de Supabase): lista tablas sin RLS, vistas que se saltan RLS, políticas abiertas (`true`, anon/public, `user_metadata`), funciones `SECURITY DEFINER` y buckets públicos. Una fila por hallazgo o «OK».
2. `sql/auditoria_2_simulacion.sql` (SQL Editor): simula cinco identidades (anónimo, sesión sin rol, planta, dirección sin 2º factor, dirección con 2º factor) y prueba leer/insertar/actualizar/borrar en cada tabla. Cada intento se deshace siempre. La columna `alerta` marca lo que una identidad puede hacer y no debería.
3. `scripts/auditoria_externa.js` (Node 18+, desde tu ordenador con la clave **publicable**): comprueba registro abierto, usuarios anónimos, lectura anónima de cada tabla y que la función `admin-usuarios` rechaza peticiones sin sesión.
Las dos primeras se probaron en un Postgres local con las políticas reales de `sql/02`, `04` y `06`, y con fallos introducidos a propósito (tabla sin RLS, política `true`, vista abierta), que detectaron.
Opcional tras la auditoría: `sql/08_revocar_funciones_trigger.sql` quita el permiso de ejecución a las funciones de validación de texto (solo las usa la base por dentro); los disparadores siguen funcionando (probado en local: texto con `<` rechazado, texto válido aceptado, con el rol planta).
