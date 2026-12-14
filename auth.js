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
  @keyframes maEntra{from{opacity:0;transform:translateY(18px) scale(.985)}to{opacity:1;transform:none}}
  @keyframes maFlota{0%,100%{transform:translate(0,0)}50%{transform:translate(18px,-14px)}}
  #molyn-auth{position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;overflow:hidden;
    font-family:"Kave Haffer Text",-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;color:#0B0B0A;
    background:
      radial-gradient(900px 560px at 90% -10%, rgba(164,9,40,.16), transparent 60%),
      radial-gradient(820px 620px at 6% 110%, rgba(214,190,160,.55), transparent 60%),
      linear-gradient(135deg,#F2F0EC 0%,#EEE8E2 50%,#F4E8E6 100%)}
  #molyn-auth .blob{position:absolute;border-radius:50%;filter:blur(60px);opacity:.55;animation:maFlota 11s ease-in-out infinite;pointer-events:none}
  #molyn-auth .b1{width:340px;height:340px;background:rgba(164,9,40,.22);left:-80px;top:8%}
  #molyn-auth .b2{width:300px;height:300px;background:rgba(214,190,160,.7);right:-60px;bottom:6%;animation-delay:-5s}
  #molyn-auth .caja{position:relative;width:min(400px,92vw);background:rgba(255,255,255,.86);border:1px solid rgba(255,255,255,.95);
    border-radius:32px;padding:34px 32px 30px;box-shadow:0 2px 4px rgba(60,40,30,.05),0 34px 70px -22px rgba(60,40,30,.34);
    animation:maEntra .7s cubic-bezier(.2,.8,.2,1) both}
  #molyn-auth .logo{width:54px;height:54px;border-radius:18px;background:#A40928;color:#fff;display:grid;place-items:center;
    font:700 26px "Kave Haffer Display","Kave Haffer Text",sans-serif;letter-spacing:-.04em;box-shadow:0 14px 26px -10px rgba(164,9,40,.6)}
  #molyn-auth .marca{font-size:11px;font-weight:600;letter-spacing:.16em;text-transform:uppercase;color:#6C6C66;margin-top:22px}
  #molyn-auth h1{font:500 34px "Kave Haffer Display","Kave Haffer Text",sans-serif;margin:4px 0 22px;letter-spacing:-.025em}
  #molyn-auth label{display:block;font-size:12.5px;font-weight:600;color:#383831;margin:14px 0 6px}
  #molyn-auth input{width:100%;padding:14px 16px;font-size:16px;border:1px solid rgba(11,11,10,.16);border-radius:16px;background:#fff;
    box-sizing:border-box;transition:border-color .2s,box-shadow .2s}
  #molyn-auth input:focus{outline:none;border-color:#0B0B0A;box-shadow:0 0 0 4px rgba(11,11,10,.08)}
  #molyn-auth button{width:100%;margin-top:22px;padding:15px;font-size:16px;font-weight:600;color:#fff;background:#A40928;border:0;
    border-radius:99px;cursor:pointer;box-shadow:0 14px 26px -12px rgba(164,9,40,.7);transition:transform .15s,box-shadow .2s,background .2s}
  #molyn-auth button:hover{background:#8A0722;transform:translateY(-1px)}
  #molyn-auth button:active{transform:scale(.985)}
  #molyn-auth button:disabled{opacity:.6;cursor:default;transform:none}
  #molyn-auth .err{min-height:20px;margin-top:12px;font-size:14px;color:#A40928}
  #molyn-salir{position:fixed;left:10px;bottom:10px;z-index:9999;padding:7px 12px;font-size:12px;color:#6C6C66;
    background:#fff;border:1px solid rgba(11,11,10,.1);border-radius:99px;cursor:pointer;opacity:.75}
  #molyn-salir:hover{opacity:1}
  @media (prefers-reduced-motion:reduce){#molyn-auth .caja,#molyn-auth .blob{animation:none}}`;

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
      <span class="blob b1"></span><span class="blob b2"></span>
      <form class="caja" autocomplete="on">
        <div class="logo">M</div>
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
