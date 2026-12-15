-- Una cuenta de planta por dispositivo (tablet o monitor), ligada a UNA estación.
-- Ejecutar una vez en el SQL Editor de Supabase (después de 06). Es compatible con la cuenta compartida actual:
-- una cuenta `planta` SIN estación asignada sigue funcionando como hasta ahora (periodo de transición).
-- Cuando todas las tablets tengan cuenta propia, ejecuta el bloque "ENDURECER" del final y desactiva la cuenta compartida.
--
-- Qué consigue: una tablet robada o comprometida solo puede leer y escribir datos de SU estación,
-- un monitor es de solo lectura (salvo cerrar turnos olvidados de su estación), y cada fila queda marcada
-- con la cuenta que la escribió (dispositivo_id), de modo que se puede saber qué dispositivo hizo qué.

begin;

create or replace function public.estacion_app() returns bigint
language sql stable as $$
  select nullif(auth.jwt() -> 'app_metadata' ->> 'estacion_id', '')::bigint
$$;

create or replace function public.dispositivo_app() returns text
language sql stable as $$
  select nullif(auth.jwt() -> 'app_metadata' ->> 'dispositivo', '')
$$;

-- Auditoría: quién escribió cada fila (lo fija el servidor; el cliente no puede falsearlo)
alter table public.eventos_produccion add column if not exists dispositivo_id uuid;
alter table public.turnos             add column if not exists dispositivo_id uuid;

create or replace function public.marcar_dispositivo() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then new.dispositivo_id := auth.uid(); else new.dispositivo_id := old.dispositivo_id; end if;
  return new;
end $$;

drop trigger if exists trg_marcar_dispositivo on public.eventos_produccion;
create trigger trg_marcar_dispositivo before insert or update on public.eventos_produccion
  for each row execute function public.marcar_dispositivo();
drop trigger if exists trg_marcar_dispositivo on public.turnos;
create trigger trg_marcar_dispositivo before insert or update on public.turnos
  for each row execute function public.marcar_dispositivo();

-- Lectura: eventos y turnos solo de su estación (cuenta sin estación = transición, ve todo)
drop policy if exists planta_leer on public.eventos_produccion;
create policy planta_leer on public.eventos_produccion for select to authenticated
  using (public.rol_app() = 'planta' and (public.estacion_app() is null or estacion_id = public.estacion_app()));
drop policy if exists planta_leer on public.turnos;
create policy planta_leer on public.turnos for select to authenticated
  using (public.rol_app() = 'planta' and (public.estacion_app() is null or estacion_id = public.estacion_app()));

-- Escritura: solo su estación; los monitores no insertan eventos ni turnos
drop policy if exists planta_insert on public.eventos_produccion;
create policy planta_insert on public.eventos_produccion for insert to authenticated
  with check (public.rol_app() = 'planta' and coalesce(public.dispositivo_app(), 'tablet') = 'tablet'
              and (public.estacion_app() is null or estacion_id = public.estacion_app()));
drop policy if exists planta_update on public.eventos_produccion;
create policy planta_update on public.eventos_produccion for update to authenticated
  using (public.rol_app() = 'planta' and tipo_evento = 'parada_inicio' and coalesce(public.dispositivo_app(), 'tablet') = 'tablet'
         and (public.estacion_app() is null or estacion_id = public.estacion_app()))
  with check (public.rol_app() = 'planta' and tipo_evento = 'parada_inicio'
              and (public.estacion_app() is null or estacion_id = public.estacion_app()));

drop policy if exists planta_insert on public.turnos;
create policy planta_insert on public.turnos for insert to authenticated
  with check (public.rol_app() = 'planta' and coalesce(public.dispositivo_app(), 'tablet') = 'tablet'
              and (public.estacion_app() is null or estacion_id = public.estacion_app()));
-- cerrar turnos abiertos de su estación (tablet y monitor: el monitor cierra los turnos olvidados)
drop policy if exists planta_update on public.turnos;
create policy planta_update on public.turnos for update to authenticated
  using (public.rol_app() = 'planta' and hora_fin is null
         and (public.estacion_app() is null or estacion_id = public.estacion_app()))
  with check (public.rol_app() = 'planta'
              and (public.estacion_app() is null or estacion_id = public.estacion_app()));

commit;

-- ===================== ENDURECER (cuando todas las tablets/monitores tengan su cuenta) =====================
-- Exige que toda cuenta planta lleve estación: la cuenta compartida antigua deja de poder leer/escribir.
-- create or replace function public.rol_app() ... (no hace falta tocarla); basta con desactivar la cuenta compartida
-- desde Configuración → Cuentas. Si quieres además forzarlo en la base de datos:
-- create or replace function public.estacion_app() returns bigint language sql stable as $$
--   select coalesce(nullif(auth.jwt() -> 'app_metadata' ->> 'estacion_id', '')::bigint, -1)
-- $$;   -- sin estación → -1 → no coincide con ninguna fila

-- ===================== COMPROBACIONES =====================
-- select policyname, cmd from pg_policies where tablename in ('eventos_produccion','turnos') order by 1;
-- select dispositivo_id, count(*) from eventos_produccion group by 1;   -- filas antiguas tendrán null
