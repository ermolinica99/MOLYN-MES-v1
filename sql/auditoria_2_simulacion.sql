-- AUDITORÍA DE SEGURIDAD · Bloque 2 de 2: simulación de identidades contra TUS reglas reales
-- Supabase → SQL Editor → pega todo y pulsa Run (tarda unos segundos).
--
-- Qué hace: para cada identidad (sin sesión, sesión sin rol, planta, dirección sin 2º factor, dirección con 2º factor)
-- y para cada tabla de public, intenta LEER, INSERTAR, ACTUALIZAR y BORRAR, tal como lo haría la API con esa sesión.
-- Cada intento se hace dentro de una subtransacción que SIEMPRE se deshace: no se guarda ningún cambio, ni aunque la
-- regla esté mal y el intento "funcione". Es seguro ejecutarlo en producción.
--
-- Cómo leer el resultado (columna `alerta`):
--   ALERTA   = esa identidad puede hacer algo que NO debería. Corregir ya.
--   REVISAR  = planta no puede hacer algo que la app necesita (probablemente un fallo de funcionamiento, no de seguridad).
--   (vacía)  = coincide con lo esperado.
-- Valores de las columnas: un número = filas visibles/afectadas · "denegado" = la base de datos lo rechaza ·
--   "0" en actualizar/borrar con tabla con datos = no puede · "permitido*" = en INSERT, la regla lo permite y solo lo frena
--   una restricción (campo obligatorio) · "vacía" = tabla sin filas, prueba no concluyente para actualizar/borrar.
--
-- Esperado: anónimo y "sin rol" → nada. Planta → leer 15 tablas de consulta + emparejamientos; insertar/actualizar
-- eventos_produccion, turnos y emparejamientos; borrar solo emparejamientos. Dirección sin 2º factor → nada.

create or replace function pg_temp.probar(pgrol text, claims text, tipo text, tabla text, col text) returns text
language plpgsql as $$
declare n bigint;
begin
  begin
    perform set_config('request.jwt.claims', claims, true);
    execute 'set local role ' || quote_ident(pgrol);
    if tipo = 'select' then
      execute format('select count(*) from public.%I', tabla) into n;
    elsif tipo = 'insert' then
      execute format('insert into public.%I default values', tabla);
      get diagnostics n = row_count;
    elsif tipo = 'update' then
      execute format('update public.%I set %I = %I', tabla, col, col);
      get diagnostics n = row_count;
    else
      execute format('delete from public.%I', tabla);
      get diagnostics n = row_count;
    end if;
    raise exception using errcode = 'P0999', message = 'ok:' || n;   -- deshace SIEMPRE el intento
  exception
    when sqlstate 'P0999' then return sqlerrm;
    when insufficient_privilege then
      if sqlerrm like '%sequence%' then return 'no concluyente'; end if;   -- falta permiso sobre la secuencia del id, no la regla
      return 'denegado';
    when others then
      if tipo = 'insert' and sqlstate like '23%' then return 'permitido*'; end if;
      return 'error ' || sqlstate;
  end;
end $$;

create or replace function pg_temp.auditar() returns table(identidad text, tabla text, filas_en_tabla bigint, leer text, insertar text, actualizar text, borrar text, alerta text)
language plpgsql as $$
declare
  ident record; t record; col text; total bigint;
  l text; i text; u text; d text; msg text;
  planta_lee text[] := array['eventos_produccion','turnos','turnos_tipo','ordenes','sku_mapeo','sku_raiz','descripcion_articulos',
                             'motivos_parada','estaciones','empleados','procesos','tiempos_operacion','metas','plan_diario','asignaciones','emparejamientos'];
  planta_escribe text[] := array['eventos_produccion','turnos','emparejamientos'];
  planta_borra text[] := array['emparejamientos'];
  puede_l boolean; puede_i boolean; puede_u boolean; puede_d boolean;
begin
  for ident in
    select * from (values
      ('anónimo (sin sesión)',        'anon',          '{"role":"anon"}'),
      ('sesión sin rol',              'authenticated', '{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated","aal":"aal1","app_metadata":{}}'),
      ('planta',                      'authenticated', '{"sub":"00000000-0000-0000-0000-0000000000a2","role":"authenticated","aal":"aal1","app_metadata":{"role":"planta"}}'),
      ('dirección SIN 2º factor',     'authenticated', '{"sub":"00000000-0000-0000-0000-0000000000a3","role":"authenticated","aal":"aal1","app_metadata":{"role":"direccion"}}'),
      ('dirección con 2º factor',     'authenticated', '{"sub":"00000000-0000-0000-0000-0000000000a4","role":"authenticated","aal":"aal2","app_metadata":{"role":"direccion"}}')
    ) v(nombre, pgrol, claims)
  loop
    for t in
      select c.relname::text as nombre from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p') order by 1
    loop
      execute format('select count(*) from public.%I', t.nombre) into total;
      select a.attname::text into col from pg_attribute a
        where a.attrelid = ('public.' || quote_ident(t.nombre))::regclass and a.attnum > 0 and not a.attisdropped
          and a.attidentity = '' and a.attgenerated = ''   -- sin columnas de identidad/generadas (no se pueden modificar)
        order by a.attnum limit 1;
      l := pg_temp.probar(ident.pgrol, ident.claims, 'select', t.nombre, col);
      i := pg_temp.probar(ident.pgrol, ident.claims, 'insert', t.nombre, col);
      u := case when col is null then 'ok:0' else pg_temp.probar(ident.pgrol, ident.claims, 'update', t.nombre, col) end;
      d := pg_temp.probar(ident.pgrol, ident.claims, 'delete', t.nombre, col);
      if total = 0 then
        if u = 'ok:0' or u like 'ok:%' then u := 'vacía'; end if;
        if d like 'ok:%' then d := 'vacía'; end if;
      end if;
      -- ¿puede cada operación? (un número > 0, o 'permitido*')
      puede_l := l ~ '^ok:[1-9]';
      puede_i := i = 'permitido*' or i ~ '^ok:[1-9]';
      puede_u := u ~ '^ok:[1-9]';
      puede_d := d ~ '^ok:[1-9]';
      msg := '';
      if ident.nombre like 'planta' then
        if puede_l and not (t.nombre = any(planta_lee)) then msg := msg || 'ALERTA: planta lee una tabla que no debería. '; end if;
        if puede_i and not (t.nombre = any(planta_escribe)) then msg := msg || 'ALERTA: planta inserta donde no debería. '; end if;
        if puede_u and not (t.nombre = any(planta_escribe)) then msg := msg || 'ALERTA: planta actualiza donde no debería. '; end if;
        if puede_d and not (t.nombre = any(planta_borra)) then msg := msg || 'ALERTA: planta borra donde no debería. '; end if;
        if t.nombre = any(planta_lee) and total > 0 and not puede_l then msg := msg || 'REVISAR: planta no puede leer una tabla que la app usa. '; end if;
        if t.nombre = any(planta_escribe) and not puede_i then msg := msg || 'REVISAR: planta no puede insertar donde la app lo necesita. '; end if;
      elsif ident.nombre not like 'dirección con%' then
        if puede_l then msg := msg || 'ALERTA: lee. '; end if;
        if puede_i then msg := msg || 'ALERTA: inserta. '; end if;
        if puede_u then msg := msg || 'ALERTA: actualiza. '; end if;
        if puede_d then msg := msg || 'ALERTA: borra. '; end if;
      end if;
      -- presentar
      identidad := ident.nombre; tabla := t.nombre; filas_en_tabla := total;
      leer := case when l like 'ok:%' then substring(l from 4) else l end;
      insertar := case when i like 'ok:%' then 'sí (' || substring(i from 4) || ')' else i end;
      actualizar := case when u like 'ok:%' then substring(u from 4) else u end;
      borrar := case when d like 'ok:%' then substring(d from 4) else d end;
      alerta := nullif(trim(msg), '');
      return next;
    end loop;
  end loop;
end $$;

-- Primero lo que hay que mirar (alertas), después el detalle completo
select * from pg_temp.auditar()
order by (alerta is null), identidad, tabla;
