-- Molyn MES · Paso 1: roles de acceso (Supabase Auth)
-- Se ejecuta en Supabase → SQL Editor, DESPUÉS de crear los usuarios en Authentication → Users.
-- Cambia los correos por los reales. Es seguro repetirlo.

-- 1) Cuenta compartida de tablets y monitores de planta (opción A)
update auth.users
set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"role":"planta"}'::jsonb
where email = 'planta@molynsolution.example';

-- 2) Cuentas personales de Dirección (una línea por persona)
update auth.users
set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"role":"direccion"}'::jsonb
where email in (
  'direccion1@molynsolution.example'
);

-- 3) Comprobación: debe listar cada cuenta con su rol y ninguna con rol vacío
select email, raw_app_meta_data->>'role' as rol, email_confirmed_at is not null as confirmado
from auth.users
order by rol, email;

-- Nota: el rol vive en app_metadata, que el usuario NO puede modificar desde la web
-- (a diferencia de user_metadata). Las políticas RLS del paso 2 leerán este valor con
--   auth.jwt() -> 'app_metadata' ->> 'role'
-- Tras cambiar un rol, el usuario debe cerrar sesión y volver a entrar para que su token lo refleje.
