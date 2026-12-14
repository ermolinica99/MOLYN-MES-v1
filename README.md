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
