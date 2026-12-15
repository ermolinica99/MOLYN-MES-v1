-- AUDITORÍA DE SEGURIDAD · Bloque 1 de 2: revisión estática de la base de datos (solo lee el catálogo; no toca datos)
-- Supabase → SQL Editor → pega todo y pulsa Run. Devuelve una fila por hallazgo (o una fila OK por cada comprobación).
-- Gravedad: CRÍTICO = corregir ya · ALTO = corregir pronto · AVISO = revisar · INFO = para tu conocimiento · OK = bien.

with
tablas as (
  select c.oid, c.relname, c.relkind, c.relrowsecurity, c.reloptions
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f')
),
sin_rls as (
  select 'CRÍTICO' sev, 'Tabla sin RLS (cualquiera con la clave pública podría leerla/escribirla si hay permisos)' hallazgo, relname::text objeto
  from tablas where relkind in ('r', 'p') and not relrowsecurity
),
vistas as (
  select 'CRÍTICO', 'Vista que se salta RLS (sin security_invoker) y es accesible por anon/authenticated', relname::text
  from tablas
  where relkind in ('v', 'm')
    and not coalesce(reloptions::text, '') like '%security_invoker=true%'
    and (has_table_privilege('anon', oid, 'select') or has_table_privilege('authenticated', oid, 'select'))
),
anon_permisos as (
  select 'AVISO', 'anon tiene permisos de tabla (solo RLS lo impide; lo ideal es revocarlos)', relname::text
  from tablas where relkind in ('r', 'p') and has_table_privilege('anon', oid, 'select,insert,update,delete')
),
funciones as (
  select p.oid, p.proname, p.prosecdef, p.proconfig
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.prokind = 'f'
    and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
),
func_definer_anon as (
  select 'ALTO', 'Función SECURITY DEFINER ejecutable por anon (corre con permisos del propietario)', proname::text
  from funciones where prosecdef and has_function_privilege('anon', oid, 'execute')
),
func_definer_sin_path as (
  select 'AVISO', 'Función SECURITY DEFINER sin search_path fijo (riesgo de suplantación de objetos)', proname::text
  from funciones where prosecdef and not exists (select 1 from unnest(coalesce(proconfig, '{}')) c where c like 'search_path=%')
),
func_exec as (
  select 'INFO', 'Función de public ejecutable por usuarios autenticados (llamable desde la API)', proname::text || case when prosecdef then ' [SECURITY DEFINER]' else '' end
  from funciones where has_function_privilege('authenticated', oid, 'execute')
),
pol as (
  select schemaname, tablename, policyname, roles, cmd, qual, with_check from pg_policies where schemaname = 'public'
),
pol_anon as (
  select 'ALTO', 'Política aplicable a anon o a "public" (cualquiera sin sesión)', tablename || '.' || policyname
  from pol where roles && array['anon'::name, 'public'::name]
),
pol_true as (
  select 'ALTO', 'Política con condición "true" (deja pasar a todos los que la cubren)', tablename || '.' || policyname || ' (' || cmd || ')'
  from pol where trim(coalesce(qual, '')) = 'true' or trim(coalesce(with_check, '')) = 'true'
),
pol_usermeta as (
  select 'CRÍTICO', 'Política que usa user_metadata (el propio usuario puede editarlo)', tablename || '.' || policyname
  from pol where coalesce(qual, '') || coalesce(with_check, '') ilike '%user_metadata%'
  union all
  select 'CRÍTICO', 'Función que usa user_metadata para decidir permisos', proname::text
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.prosrc ilike '%user_metadata%'
),
buckets as (
  select 'ALTO', 'Bucket de Storage público', name::text from storage.buckets where public
),
todos as (
  select * from sin_rls union all select * from vistas union all select * from anon_permisos
  union all select * from func_definer_anon union all select * from func_definer_sin_path union all select * from func_exec
  union all select * from pol_anon union all select * from pol_true union all select * from pol_usermeta
  union all select * from buckets
),
ok as (
  select 'OK' sev, c.txt hallazgo, null::text objeto
  from (values
    ('Todas las tablas de public tienen RLS', 'Tabla sin RLS'),
    ('Ninguna vista se salta RLS', 'Vista que se salta RLS'),
    ('Ninguna política abierta a anon/public', 'Política aplicable a anon'),
    ('Ninguna política con condición true', 'Política con condición "true"'),
    ('Ningún permiso basado en user_metadata', 'user_metadata'),
    ('Ninguna función SECURITY DEFINER ejecutable por anon', 'Función SECURITY DEFINER ejecutable por anon'),
    ('Ningún bucket de Storage público', 'Bucket de Storage público')
  ) c(txt, clave)
  where not exists (select 1 from todos t where t.hallazgo like '%' || c.clave || '%')
)
select gravedad, hallazgo, objeto from (
  select sev as gravedad, hallazgo, objeto from todos
  union all select sev, hallazgo, objeto from ok
) r
order by case gravedad when 'CRÍTICO' then 1 when 'ALTO' then 2 when 'AVISO' then 3 when 'INFO' then 4 else 5 end, hallazgo, objeto;
