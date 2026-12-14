-- Molyn MES · Paso 3: superusuario (gestión de cuentas)
-- SQL Editor → proyecto "M.E.S system MOLYN". Es repetible.
--
-- El superusuario sigue teniendo rol 'direccion' (todo lo que ya funciona se mantiene) y además la marca
-- superadmin = true, que es lo único que acepta la Edge Function "admin-usuarios" para crear, desactivar
-- o restablecer cuentas. La marca vive en app_metadata: el usuario no puede modificarla desde la web.

update auth.users
set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"superadmin":true}'::jsonb
where email = 'jmolina@kavehome.com';

-- Comprobación: solo tu cuenta debe tener superadmin = true
select email, raw_app_meta_data->>'role' as rol, raw_app_meta_data->>'superadmin' as superadmin
from auth.users
order by email;

-- Después de ejecutarlo, cierra sesión y vuelve a entrar en la web para que tu sesión incluya la marca.
