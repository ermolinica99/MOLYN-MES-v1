-- Molyn MES · Deshacer el paso 2 (vuelve al estado anterior: sin RLS, acceso abierto).
-- Úsalo solo si algo deja de funcionar y necesitas recuperar la app mientras se arregla.
-- OJO: tras esto la base de datos queda otra vez abierta a cualquiera con la clave pública.

begin;
do $$
declare t text;
begin
  foreach t in array array[
    'eventos_produccion','turnos','turnos_tipo','ordenes','sku_mapeo','sku_raiz','descripcion_articulos',
    'motivos_parada','estaciones','empleados','empleados_procesos','procesos','planta_zonas',
    'tiempos_operacion','metas','plan_diario','asignaciones','etiquetas_impresas','dashboard_ventanas'
  ] loop
    execute format('alter table public.%I disable row level security', t);
    execute format('grant all on public.%I to anon', t);
  end loop;
end $$;
commit;
