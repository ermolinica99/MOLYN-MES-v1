#!/usr/bin/env node
/* Molyn MES · Auditoría externa (lo que ve cualquiera en internet con la clave pública)
 *
 * Solo hace lecturas y peticiones que deben ser rechazadas. NO crea cuentas ni escribe datos.
 * Uso (Node 18 o superior):
 *   SUPABASE_URL=https://xxxx.supabase.co SUPABASE_ANON_KEY=sb_publishable_... node scripts/auditoria_externa.js
 * La clave publicable es la misma que ya está en la web (es pública). NO uses aquí la service_role.
 */
const URL_BASE = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const KEY = process.env.SUPABASE_ANON_KEY || '';
if (!URL_BASE || !KEY) { console.error('Faltan SUPABASE_URL y SUPABASE_ANON_KEY.'); process.exit(2); }
if (/service_role/.test(KEY) || (KEY.startsWith('eyJ') && Buffer.from(KEY.split('.')[1] || '', 'base64').toString().includes('service_role'))) {
  console.error('Esa parece una clave service_role. NO la uses aquí: usa la publicable (anon).'); process.exit(2);
}
const H = { apikey: KEY, Authorization: 'Bearer ' + KEY };
const filas = [];
const anota = (gravedad, tema, detalle) => filas.push({ gravedad, tema, detalle });
const OK = 'OK', ALTO = 'ALTO', CRIT = 'CRÍTICO', AVISO = 'AVISO', INFO = 'INFO';

async function pide(ruta, opc = {}) {
  try {
    const r = await fetch(URL_BASE + ruta, { ...opc, headers: { ...H, ...(opc.headers || {}) } });
    let cuerpo = null; const txt = await r.text();
    try { cuerpo = JSON.parse(txt); } catch { cuerpo = txt; }
    return { estado: r.status, cuerpo };
  } catch (e) { return { estado: 0, cuerpo: String(e.message || e) }; }
}

(async () => {
  // 1) Ajustes públicos de autenticación
  const s = await pide('/auth/v1/settings');
  if (s.estado === 200 && s.cuerpo && typeof s.cuerpo === 'object') {
    const c = s.cuerpo;
    anota(c.disable_signup ? OK : ALTO, 'Registro de usuarios', c.disable_signup ? 'Cerrado: nadie puede crearse una cuenta' : 'ABIERTO: cualquiera puede registrarse (Authentication → Sign In / Providers → desactivar "Allow new users to sign up")');
    anota(c.mailer_autoconfirm ? AVISO : OK, 'Confirmación de correo', c.mailer_autoconfirm ? 'Autoconfirmación activada (las cuentas se confirman solas)' : 'Requiere confirmar el correo');
    const ext = Object.entries(c.external || {}).filter(([k, v]) => v && k !== 'email' && k !== 'phone').map(([k]) => k);
    anota(ext.length ? AVISO : OK, 'Proveedores externos de login', ext.length ? 'Activos: ' + ext.join(', ') : 'Ninguno (solo correo y contraseña)');
    anota(c.external?.phone ? AVISO : OK, 'Login por teléfono', c.external?.phone ? 'Activado' : 'Desactivado');
    anota(c.external?.anonymous_users || c.anonymous_users ? ALTO : OK, 'Usuarios anónimos', (c.external?.anonymous_users || c.anonymous_users) ? 'Activados: cualquiera obtiene una sesión sin registrarse' : 'Desactivados');
  } else anota(INFO, 'Ajustes de autenticación', 'No se pudieron leer (HTTP ' + s.estado + ')');

  // 2) Esquema expuesto (OpenAPI)
  const api = await pide('/rest/v1/', { headers: { Accept: 'application/openapi+json' } });
  let tablas = [], rpcs = [];
  if (api.estado === 200 && api.cuerpo && api.cuerpo.paths) {
    for (const p of Object.keys(api.cuerpo.paths)) {
      if (p.startsWith('/rpc/')) rpcs.push(p.slice(5)); else if (p !== '/') tablas.push(p.slice(1));
    }
    anota(AVISO, 'Esquema visible con la clave pública', `La API publica ${tablas.length} tablas y ${rpcs.length} funciones a cualquiera con la clave. No es un fallo (la protección es RLS) pero da un mapa a un atacante.`);
  } else anota(OK, 'Esquema visible con la clave pública', 'La API no publica el esquema sin sesión (HTTP ' + api.estado + ')');

  // 3) Lectura anónima de cada tabla
  const lista = tablas.length ? tablas : ['eventos_produccion', 'turnos', 'turnos_tipo', 'ordenes', 'sku_mapeo', 'sku_raiz', 'descripcion_articulos', 'motivos_parada', 'estaciones', 'empleados', 'empleados_procesos', 'procesos', 'planta_zonas', 'tiempos_operacion', 'metas', 'plan_diario', 'asignaciones', 'etiquetas_impresas', 'dashboard_ventanas', 'emparejamientos'];
  for (const t of lista) {
    const r = await pide(`/rest/v1/${encodeURIComponent(t)}?select=*&limit=1`);
    if (r.estado === 200 && Array.isArray(r.cuerpo) && r.cuerpo.length) anota(CRIT, 'Lectura anónima: ' + t, 'DEVUELVE DATOS sin sesión');
    else if (r.estado === 200) anota(AVISO, 'Lectura anónima: ' + t, 'Responde 200 con 0 filas (¿vacía o RLS filtrando? Comprueba con el bloque SQL 2)');
    else anota(OK, 'Lectura anónima: ' + t, 'Rechazada (HTTP ' + r.estado + ')');
  }

  // 4) Edge Function de cuentas: debe rechazar sin sesión y con la clave pública
  for (const [nombre, cab] of [['sin sesión', {}], ['con la clave pública como token', { Authorization: 'Bearer ' + KEY }]]) {
    const r = await pide('/functions/v1/admin-usuarios', { method: 'POST', headers: { 'Content-Type': 'application/json', ...cab }, body: JSON.stringify({ accion: 'listar' }) });
    const bien = [401, 403].includes(r.estado);
    anota(bien ? OK : (r.estado === 404 ? INFO : CRIT), 'Función admin-usuarios ' + nombre, bien ? 'Rechazada (HTTP ' + r.estado + ')' : r.estado === 404 ? 'No está desplegada' : 'RESPUESTA INESPERADA HTTP ' + r.estado);
  }

  // 5) Funciones RPC publicadas: solo se listan (no se ejecutan)
  if (rpcs.length) anota(INFO, 'Funciones RPC publicadas', rpcs.join(', ') + ' (revisa que cada una compruebe el rol; el bloque SQL 1 lista cuáles son SECURITY DEFINER)');

  // Informe
  const orden = { 'CRÍTICO': 0, ALTO: 1, AVISO: 2, INFO: 3, OK: 4 };
  filas.sort((a, b) => orden[a.gravedad] - orden[b.gravedad]);
  const pad = (x, n) => String(x).padEnd(n);
  console.log('\nAuditoría externa de ' + URL_BASE + '\n');
  for (const f of filas) console.log(pad(f.gravedad, 8) + pad(f.tema, 46) + f.detalle);
  const malos = filas.filter(f => f.gravedad === 'CRÍTICO' || f.gravedad === 'ALTO').length;
  console.log('\n' + (malos ? malos + ' hallazgo(s) CRÍTICO/ALTO a corregir.' : 'Sin hallazgos críticos ni altos.') + '\n');
  process.exit(malos ? 1 : 0);
})();
