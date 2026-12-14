-- Vincular un monitor desde la tablet del operario (QR en el monitor).
-- El monitor sin configurar crea una fila con un código corto y muestra su QR; la tablet lo escanea y escribe
-- aquí el código de su estación; el monitor lo lee y se configura solo. Ejecutar una vez en el SQL Editor de Supabase.

create table if not exists public.emparejamientos (
  codigo          text primary key,
  estacion_codigo text,
  creado_en       timestamptz not null default now()
);

alter table public.emparejamientos enable row level security;

drop policy if exists emp_dir_todo on public.emparejamientos;
create policy emp_dir_todo on public.emparejamientos for all to authenticated
  using (public.rol_app() = 'direccion') with check (public.rol_app() = 'direccion');

drop policy if exists emp_planta_select on public.emparejamientos;
create policy emp_planta_select on public.emparejamientos for select to authenticated
  using (public.rol_app() = 'planta');

drop policy if exists emp_planta_insert on public.emparejamientos;
create policy emp_planta_insert on public.emparejamientos for insert to authenticated
  with check (public.rol_app() = 'planta' and estacion_codigo is null);

drop policy if exists emp_planta_update on public.emparejamientos;
create policy emp_planta_update on public.emparejamientos for update to authenticated
  using (public.rol_app() = 'planta' and estacion_codigo is null and creado_en > now() - interval '1 hour')
  with check (public.rol_app() = 'planta');

drop policy if exists emp_planta_delete on public.emparejamientos;
create policy emp_planta_delete on public.emparejamientos for delete to authenticated
  using (public.rol_app() = 'planta');

-- anon no tiene acceso: sin políticas para anon y sin grant
revoke all on public.emparejamientos from anon;
grant select, insert, update, delete on public.emparejamientos to authenticated;
