-- Molyn MES · Paso 2: seguridad por filas (RLS)
-- Supabase → SQL Editor (proyecto "M.E.S system MOLYN"). Requiere haber hecho el paso 1 (roles en app_metadata).
-- Es repetible. Si algo falla, ejecuta sql/02_rls_rollback.sql.
--
-- Resultado:
--   anónimo   → sin acceso a nada (quien abre la web sin iniciar sesión no ve ni toca datos)
--   direccion → acceso completo a las 19 tablas
--   planta    → solo lo que usan la tablet de operario y el monitor de estación:
--               leer las tablas de consulta; insertar eventos y turnos; cerrar turnos abiertos;
--               asignar motivo a una parada en curso
-- Los scripts de Python (conector_solver_db.py, generar_datos_demo.py) usan la clave service_role,
-- que se salta RLS, y siguen funcionando igual.

begin;

-- Rol de la sesión, leído del token (app_metadata no lo puede cambiar el usuario)
create or replace function public.rol_app() returns text
language sql stable
as $$ select auth.jwt() -> 'app_metadata' ->> 'role' $$;

-- 1) RLS activado en las 18 tablas + quitar todo permiso al rol anónimo
do $$
declare t text;
begin
  foreach t in array array[
    'eventos_produccion','turnos','turnos_tipo','ordenes','sku_mapeo','sku_raiz','descripcion_articulos',
    'motivos_parada','estaciones','empleados','empleados_procesos','procesos','planta_zonas',
    'tiempos_operacion','metas','plan_diario','asignaciones','etiquetas_impresas','dashboard_ventanas'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon', t);

    -- limpiar políticas anteriores de este script
    execute format('drop policy if exists dir_todo on public.%I', t);
    execute format('drop policy if exists planta_leer on public.%I', t);

    -- Dirección: todo
    execute format($p$create policy dir_todo on public.%I for all to authenticated
                      using (public.rol_app() = 'direccion') with check (public.rol_app() = 'direccion')$p$, t);
  end loop;

  -- 2) Planta: lectura de las tablas que consultan tablet y monitor
  foreach t in array array[
    'eventos_produccion','turnos','turnos_tipo','ordenes','sku_mapeo','sku_raiz','descripcion_articulos',
    'motivos_parada','estaciones','empleados','procesos','tiempos_operacion','metas','plan_diario','asignaciones'
  ] loop
    execute format($p$create policy planta_leer on public.%I for select to authenticated
                      using (public.rol_app() = 'planta')$p$, t);
  end loop;
end $$;

-- 3) Planta: escrituras mínimas
drop policy if exists planta_insert on public.eventos_produccion;
create policy planta_insert on public.eventos_produccion for insert to authenticated
  with check (public.rol_app() = 'planta');

-- solo puede completar el motivo/comentario de una parada (la tablet actualiza el evento 'parada_inicio')
drop policy if exists planta_update on public.eventos_produccion;
create policy planta_update on public.eventos_produccion for update to authenticated
  using (public.rol_app() = 'planta' and tipo_evento = 'parada_inicio')
  with check (public.rol_app() = 'planta' and tipo_evento = 'parada_inicio');

drop policy if exists planta_insert on public.turnos;
create policy planta_insert on public.turnos for insert to authenticated
  with check (public.rol_app() = 'planta');

-- solo puede cerrar turnos que siguen abiertos (el monitor y la tablet escriben hora_fin)
drop policy if exists planta_update on public.turnos;
create policy planta_update on public.turnos for update to authenticated
  using (public.rol_app() = 'planta' and hora_fin is null)
  with check (public.rol_app() = 'planta');

-- 4) Función descontar_cantidad_ot: planta no puede modificar 'ordenes' directamente, así que la función
--    corre con permisos del propietario (security definer) pero solo actúa para sesiones planta o direccion.
create or replace function public.descontar_cantidad_ot(p_numero_ot text)
returns void
language sql
security definer
set search_path = public
as $$
  update ordenes
  set cantidad = greatest(coalesce(cantidad, 0) - 1, 0)
  where numero_ot = p_numero_ot
    and public.rol_app() in ('planta', 'direccion');
$$;

revoke execute on function public.descontar_cantidad_ot(text) from public, anon;
grant execute on function public.descontar_cantidad_ot(text) to authenticated;

commit;

-- ===================== COMPROBACIONES (ejecútalas una a una) =====================

-- a) Debe devolver 0 filas: ninguna tabla de public sin RLS
-- select tablename from pg_tables where schemaname = 'public' and not rowsecurity;

-- b) Debe listar las políticas creadas
-- select tablename, policyname, cmd, roles from pg_policies where schemaname = 'public' order by tablename, policyname;

-- c) El anónimo no debe poder leer nada: tiene que dar "permission denied for table ordenes"
-- set role anon; select count(*) from public.ordenes; reset role;

-- d) La función debe salir con security_definer = true:
-- select proname, prosecdef as security_definer from pg_proc where proname = 'descontar_cantidad_ot';
