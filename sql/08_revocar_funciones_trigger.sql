-- Higiene: las funciones de validación de texto solo las usa la base de datos por dentro (como disparadores).
-- No hace falta que ningún usuario pueda llamarlas desde la API, así que se les quita el permiso de ejecución.
-- Los disparadores siguen funcionando igual (PostgreSQL no comprueba EXECUTE al disparar un trigger).
-- Opcional. Ejecutar una vez en el SQL Editor de Supabase.

revoke execute on function public.validar_texto_evento()         from public, anon, authenticated;
revoke execute on function public.validar_texto_emparejamiento() from public, anon, authenticated;

-- NO tocar rol_app() ni descontar_cantidad_ot(): las políticas y la tablet las necesitan.

-- Comprobación (debe devolver false, false):
-- select has_function_privilege('authenticated', 'public.validar_texto_evento()', 'execute'),
--        has_function_privilege('authenticated', 'public.validar_texto_emparejamiento()', 'execute');

-- Deshacer:
-- grant execute on function public.validar_texto_evento()         to public;
-- grant execute on function public.validar_texto_emparejamiento() to public;
