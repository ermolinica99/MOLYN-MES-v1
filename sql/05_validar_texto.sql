-- Defensa en la base de datos contra inyección de HTML a través de la cuenta `planta`.
-- La tablet solo escribe códigos (OT, SKU) y un comentario corto. Esta función rechaza cualquier dato con < > " ' ` en esos campos,
-- aunque alguien llame a la API directamente con la contraseña de planta. Ejecutar una vez en el SQL Editor de Supabase.

create or replace function public.validar_texto_evento() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.ot_numero is not null and (new.ot_numero ~ '[<>"''`\\]' or length(new.ot_numero) > 40) then
    raise exception 'ot_numero no válido';
  end if;
  if new.sku_raiz is not null and (new.sku_raiz ~ '[<>"''`\\]' or length(new.sku_raiz) > 60) then
    raise exception 'sku_raiz no válido';
  end if;
  if new.comentario is not null and (new.comentario ~ '[<>]' or length(new.comentario) > 500) then
    raise exception 'comentario no válido';
  end if;
  return new;
end $$;

drop trigger if exists trg_validar_texto_evento on public.eventos_produccion;
create trigger trg_validar_texto_evento before insert or update on public.eventos_produccion
  for each row execute function public.validar_texto_evento();

-- Lo mismo para el código de vínculo de monitor y la estación escrita por la tablet
create or replace function public.validar_texto_emparejamiento() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.codigo !~ '^[A-Za-z0-9]{6,20}$' then raise exception 'codigo no válido'; end if;
  if new.estacion_codigo is not null and (new.estacion_codigo ~ '[<>"''`\\]' or length(new.estacion_codigo) > 60) then
    raise exception 'estacion_codigo no válido';
  end if;
  return new;
end $$;

drop trigger if exists trg_validar_texto_emparejamiento on public.emparejamientos;
create trigger trg_validar_texto_emparejamiento before insert or update on public.emparejamientos
  for each row execute function public.validar_texto_emparejamiento();

-- Comprobación (debe fallar con «ot_numero no válido»; en la práctica se prueba desde la tablet o la API):
--   insert into eventos_produccion (estacion_id, tipo_evento, ot_numero) values (1, 'ciclo_fin', '<img src=x onerror=alert(1)>');
