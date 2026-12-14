/* Molyn MES · acceso con Supabase Auth
 *
 * Uso:  await molynAuth(sb, ['direccion'])   // o ['planta','direccion']
 * Resuelve cuando hay sesión válida con un rol permitido; mientras tanto muestra la pantalla de acceso.
 *
 * El rol sale de app_metadata.role del usuario (lo asigna el administrador en Supabase; el usuario no puede
 * cambiarlo). Este control solo evita enseñar pantallas a quien no corresponde: la protección real de los datos
 * son las políticas RLS de la base de datos.
 */
(function () {
  const CSS = `
  #molyn-auth{position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;
    background:#F0EFEB;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;color:#000}
  #molyn-auth .caja{width:min(380px,92vw);background:#fff;border:1px solid #E2E1DC;border-left:4px solid #A40928;padding:28px 26px}
  #molyn-auth .marca{font-size:12px;font-weight:600;letter-spacing:.16em;text-transform:uppercase;color:#6C6C66}
  #molyn-auth h1{font-size:28px;font-weight:500;margin:6px 0 20px;letter-spacing:-.02em}
  #molyn-auth label{display:block;font-size:13px;color:#6C6C66;margin:12px 0 4px}
  #molyn-auth input{width:100%;padding:12px;font-size:16px;border:1px solid #E2E1DC;background:#fff;box-sizing:border-box}
  #molyn-auth input:focus{outline:2px solid #000;outline-offset:-1px}
  #molyn-auth button{width:100%;margin-top:20px;padding:14px;font-size:16px;font-weight:600;color:#fff;background:#A40928;
    border:0;cursor:pointer}
  #molyn-auth button:disabled{opacity:.6;cursor:default}
  #molyn-auth .err{min-height:20px;margin-top:12px;font-size:14px;color:#A40928}
  #molyn-salir{position:fixed;left:10px;bottom:10px;z-index:9999;padding:6px 10px;font-size:12px;color:#6C6C66;
    background:#fff;border:1px solid #E2E1DC;cursor:pointer;opacity:.75}
  #molyn-salir:hover{opacity:1}`;

  function rolDe(session) {
    const u = session && session.user;
    return (u && u.app_metadata && u.app_metadata.role) || null;
  }

  function pintar(sb, roles, resolver) {
    if (!document.getElementById('molyn-auth-css')) {
      const st = document.createElement('style');
      st.id = 'molyn-auth-css';
      st.textContent = CSS;
      document.head.appendChild(st);
    }
    const capa = document.createElement('div');
    capa.id = 'molyn-auth';
    capa.innerHTML = `
      <form class="caja" autocomplete="on">
        <div class="marca">Kave Home · Yecla</div>
        <h1>Molyn MES</h1>
        <label for="ma-email">Correo</label>
        <input id="ma-email" type="email" autocomplete="username" required>
        <label for="ma-pass">Contraseña</label>
        <input id="ma-pass" type="password" autocomplete="current-password" required>
        <div class="err" id="ma-err" role="alert"></div>
        <button type="submit">Entrar</button>
      </form>`;
    document.body.appendChild(capa);
    const err = capa.querySelector('#ma-err');
    const btn = capa.querySelector('button');
    capa.querySelector('#ma-email').focus();

    capa.querySelector('form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      err.textContent = '';
      btn.disabled = true;
      btn.textContent = 'Entrando…';
      const { data, error } = await sb.auth.signInWithPassword({
        email: capa.querySelector('#ma-email').value.trim(),
        password: capa.querySelector('#ma-pass').value,
      });
      btn.disabled = false;
      btn.textContent = 'Entrar';
      if (error) { err.textContent = 'Correo o contraseña incorrectos.'; return; }
      if (!roles.includes(rolDe(data.session))) {
        await sb.auth.signOut();
        err.textContent = 'Esta cuenta no tiene permiso para esta pantalla.';
        return;
      }
      capa.remove();
      resolver(data.session);
    });
  }

  function botonSalir(sb) {
    if (document.getElementById('molyn-salir')) return;
    const b = document.createElement('button');
    b.id = 'molyn-salir';
    b.type = 'button';
    b.textContent = 'Cerrar sesión';
    b.onclick = async () => { await sb.auth.signOut(); location.reload(); };
    document.body.appendChild(b);
  }

  window.molynAuth = async function (sb, roles) {
    const { data } = await sb.auth.getSession();
    let session = data && data.session;
    if (!(session && roles.includes(rolDe(session)))) {
      if (session) await sb.auth.signOut();
      session = await new Promise((resolver) => pintar(sb, roles, resolver));
    }
    // Las tablets de planta no muestran "Cerrar sesión": si un operario la pulsara no podría volver a entrar.
    if (rolDe(session) === 'direccion') botonSalir(sb);
    // Si la sesión caduca o se cierra en otra pestaña, volver a la pantalla de acceso.
    sb.auth.onAuthStateChange((evento) => { if (evento === 'SIGNED_OUT') location.reload(); });
    return session;
  };
})();
