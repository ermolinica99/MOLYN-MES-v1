-- Estación habitual de cada operario. Al escanear su QR en la tablet se propone esa estación (puede cambiarla).
-- Ejecutar una vez en el SQL Editor de Supabase.
alter table public.empleados
  add column if not exists estacion_habitual_id bigint references public.estaciones(id) on delete set null;
-- Comprobación: select codigo, nombre, estacion_habitual_id from empleados limit 5;
