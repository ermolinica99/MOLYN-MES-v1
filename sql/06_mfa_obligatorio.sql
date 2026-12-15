-- Segundo factor OBLIGATORIO en la base de datos para la cuenta de Dirección.
-- Con esto, aunque alguien robe la contraseña de Dirección o se salte la pantalla de acceso, el token con solo contraseña (aal1)
-- no ve ni modifica nada: las políticas RLS dejan de reconocer el rol 'direccion' hasta que se pase el segundo factor (aal2).
-- La cuenta de planta no cambia (sigue entrando con solo contraseña en las tablets).
--
-- ORDEN: despliega primero la web con el segundo factor (auth.js), entra con tu cuenta y da de alta el móvil. Solo después ejecuta
-- este script; si lo ejecutas antes, Dirección se queda sin ver datos hasta que se active el segundo factor.
-- Los scripts de Python (service_role) no se ven afectados.

create or replace function public.rol_app() returns text
language sql stable
as $$
  select case
    when auth.jwt() -> 'app_metadata' ->> 'role' = 'direccion'
         and coalesce(auth.jwt() ->> 'aal', 'aal1') <> 'aal2' then null
    else auth.jwt() -> 'app_metadata' ->> 'role'
  end
$$;

-- Deshacer (vuelve a la definición anterior de sql/02_rls.sql):
-- create or replace function public.rol_app() returns text language sql stable
-- as $$ select auth.jwt() -> 'app_metadata' ->> 'role' $$;
