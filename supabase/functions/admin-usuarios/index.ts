// Molyn MES · Edge Function "admin-usuarios"
// Gestión de cuentas de acceso. Solo la puede usar quien tenga app_metadata.superadmin = true.
// Corre en los servidores de Supabase con la clave service_role (SUPABASE_SERVICE_ROLE_KEY, que Supabase
// inyecta solo; nunca se escribe en el código ni llega al navegador).
//
// Acciones (POST, JSON):
//   { accion: 'listar' }
//   { accion: 'crear', email, rol [, dispositivo: 'tablet'|'monitor', estacion_id] }   rol: 'planta' | 'direccion'  → devuelve contraseña temporal
//   { accion: 'activar', id, activo }          activar / desactivar una cuenta
//   { accion: 'restablecer', id }              nueva contraseña temporal
//   { accion: 'quitar_mfa', id }               borra el segundo factor de otra cuenta (móvil perdido); la persona lo vuelve a dar de alta al entrar
//
// Todas exigen que el token del superusuario sea de nivel aal2, es decir, que haya pasado el segundo factor.
import { createClient } from 'npm:@supabase/supabase-js@2';

const ORIGENES = [
  'https://ermolinica99.github.io',
  'http://localhost:8080',
  'http://127.0.0.1:8080',
];
const ROLES = ['planta', 'direccion'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const admin = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

function cabeceras(req: Request) {
  const origen = req.headers.get('origin') ?? '';
  return {
    'Access-Control-Allow-Origin': ORIGENES.includes(origen) ? origen : ORIGENES[0],
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
    'Content-Type': 'application/json',
  };
}

function responder(req: Request, estado: number, cuerpo: unknown) {
  return new Response(JSON.stringify(cuerpo), { status: estado, headers: cabeceras(req) });
}

// Contraseña temporal de 16 caracteres con mayúscula, minúscula, número y símbolo (cumple la política del proyecto)
function contrasenaTemporal(): string {
  const may = 'ABCDEFGHJKLMNPQRSTUVWXYZ', min = 'abcdefghijkmnpqrstuvwxyz', num = '23456789', sim = '!#$%&*+-=?@';
  const todos = may + min + num + sim;
  const al = (n: number) => crypto.getRandomValues(new Uint32Array(1))[0] % n;
  const pick = (s: string) => s[al(s.length)];
  const chars = [pick(may), pick(min), pick(num), pick(sim)];
  while (chars.length < 16) chars.push(pick(todos));
  for (let i = chars.length - 1; i > 0; i--) { const j = al(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join('');
}

// Nivel de autenticación del token (aal1 = solo contraseña, aal2 = contraseña + segundo factor). El token ya se validó con getUser.
function aalDe(token: string): string | null {
  try {
    const b = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(b.padEnd(b.length + ((4 - (b.length % 4)) % 4), '='))).aal ?? null;
  } catch { return null; }
}

function resumen(u: any) {
  const baneado = u.banned_until && new Date(u.banned_until).getTime() > Date.now();
  return {
    id: u.id,
    email: u.email,
    rol: u.app_metadata?.role ?? null,
    dispositivo: u.app_metadata?.dispositivo ?? null,
    estacion_id: u.app_metadata?.estacion_id ?? null,
    superadmin: u.app_metadata?.superadmin === true,
    activo: !baneado,
    ultimo_acceso: u.last_sign_in_at ?? null,
    creado: u.created_at,
  };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cabeceras(req) });
  if (req.method !== 'POST') return responder(req, 405, { error: 'Método no permitido' });

  // 1) Quién llama: se valida el token contra Supabase y se lee app_metadata de la base de datos
  const token = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!token) return responder(req, 401, { error: 'Falta la sesión' });
  const { data: dato, error: errSesion } = await admin.auth.getUser(token);
  const yo = dato?.user;
  if (errSesion || !yo) return responder(req, 401, { error: 'Sesión no válida' });
  if (yo.app_metadata?.superadmin !== true) return responder(req, 403, { error: 'Solo el superusuario puede gestionar cuentas' });

  if (aalDe(token) !== 'aal2') return responder(req, 403, { error: 'Hace falta la verificación en dos pasos' });

  let p: any;
  try { p = await req.json(); } catch { return responder(req, 400, { error: 'Petición no válida' }); }
  const registro = (objetivo: string) => console.log(JSON.stringify({ accion: p.accion, por: yo.email, objetivo }));

  try {
    if (p.accion === 'listar') {
      const { data, error } = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
      if (error) throw error;
      // listUsers no siempre trae los factores: se consultan uno a uno (solo cuentas de Dirección, que son pocas)
      const cuentas = await Promise.all(data.users.map(async (u: any) => {
        const r: any = resumen(u);
        r.mfa = false;
        if (u.app_metadata?.role === 'direccion') {
          const { data: f } = await admin.auth.admin.mfa.listFactors({ userId: u.id });
          r.mfa = (f?.factors ?? []).some((x: any) => x.status === 'verified');
        }
        return r;
      }));
      cuentas.sort((a: any, b: any) => (a.email ?? '').localeCompare(b.email ?? ''));
      const { data: estaciones } = await admin.from('estaciones').select('id, codigo').eq('activa', true).order('codigo');
      return responder(req, 200, { cuentas, yo: yo.id, estaciones: estaciones ?? [] });
    }

    if (p.accion === 'crear') {
      const email = String(p.email ?? '').trim().toLowerCase();
      if (!EMAIL.test(email)) return responder(req, 400, { error: 'Correo no válido' });
      if (!ROLES.includes(p.rol)) return responder(req, 400, { error: 'Rol no válido' });
      // Cuenta de planta ligada a un dispositivo: tablet o monitor, de una estación concreta
      const meta: any = { role: p.rol };
      if (p.rol === 'planta' && (p.dispositivo != null || p.estacion_id != null)) {
        if (!['tablet', 'monitor'].includes(p.dispositivo)) return responder(req, 400, { error: 'Dispositivo no válido' });
        const eid = Number(p.estacion_id);
        if (!Number.isInteger(eid) || eid <= 0) return responder(req, 400, { error: 'Estación no válida' });
        const { data: est } = await admin.from('estaciones').select('id').eq('id', eid).maybeSingle();
        if (!est) return responder(req, 400, { error: 'La estación no existe' });
        meta.dispositivo = p.dispositivo; meta.estacion_id = eid;
      }
      const password = contrasenaTemporal();
      const { error } = await admin.auth.admin.createUser({
        email, password, email_confirm: true, app_metadata: meta,
      });
      if (error) return responder(req, 400, { error: error.message });
      registro(email);
      return responder(req, 200, { email, rol: p.rol, password });
    }

    if (p.accion === 'quitar_mfa') {
      if (!UUID.test(String(p.id ?? ''))) return responder(req, 400, { error: 'Cuenta no válida' });
      if (p.id === yo.id) return responder(req, 400, { error: 'Tu propio segundo factor se quita desde el panel de Supabase' });
      const { data, error } = await admin.auth.admin.mfa.listFactors({ userId: p.id });
      if (error) throw error;
      for (const f of data?.factors ?? []) {
        const { error: e2 } = await admin.auth.admin.mfa.deleteFactor({ id: f.id, userId: p.id });
        if (e2) throw e2;
      }
      registro(`${p.id} mfa quitado`);
      return responder(req, 200, { ok: true });
    }

    if (p.accion === 'activar' || p.accion === 'restablecer') {
      if (!UUID.test(String(p.id ?? ''))) return responder(req, 400, { error: 'Cuenta no válida' });
      if (p.id === yo.id) return responder(req, 400, { error: 'No puedes hacerlo sobre tu propia cuenta' });

      if (p.accion === 'activar') {
        const { error } = await admin.auth.admin.updateUserById(p.id, { ban_duration: p.activo ? 'none' : '876000h' });
        if (error) throw error;
        registro(`${p.id} activo=${!!p.activo}`);
        return responder(req, 200, { ok: true });
      }

      const password = contrasenaTemporal();
      const { error } = await admin.auth.admin.updateUserById(p.id, { password });
      if (error) throw error;
      registro(p.id);
      return responder(req, 200, { password });
    }

    return responder(req, 400, { error: 'Acción desconocida' });
  } catch (e) {
    console.error(e);
    return responder(req, 500, { error: 'Error interno' });
  }
});
