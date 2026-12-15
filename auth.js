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
  #molyn-auth .sec{background:none;color:#6C6C66;box-shadow:none;margin-top:8px;padding:10px;font-size:14px;font-weight:600}
  #molyn-auth .sec:hover{background:rgba(11,11,10,.05);transform:none}
  #molyn-auth .txt{font-size:14px;line-height:1.5;color:#383831;margin:0 0 14px}
  #molyn-auth .pasos{font-size:13.5px;line-height:1.55;color:#383831;margin:0 0 12px;padding-left:18px}
  #molyn-auth .qr{display:grid;place-items:center;margin:8px 0 10px}
  #molyn-auth .qr img{width:176px;height:176px;border-radius:16px;background:#fff;padding:8px;box-shadow:0 10px 24px -14px rgba(0,0,0,.4)}
  #molyn-auth .clave{font:600 13px ui-monospace,Menlo,Consolas,monospace;letter-spacing:.06em;word-break:break-all;text-align:center;
    background:#F3EFEA;border-radius:12px;padding:10px 12px;user-select:all}
  #molyn-auth input.codigo{font-size:26px;letter-spacing:.35em;text-align:center;font-weight:700}
  #molyn-salir{position:fixed;left:10px;bottom:10px;z-index:9999;padding:7px 12px;font-size:12px;color:#6C6C66;
    background:#fff;border:1px solid rgba(11,11,10,.1);border-radius:99px;cursor:pointer;opacity:.75}
  #molyn-salir:hover{opacity:1}
  @media (prefers-reduced-motion:reduce){#molyn-auth .caja,#molyn-auth .blob{animation:none}}`;

  function rolDe(session) {
    const u = session && session.user;
    return (u && u.app_metadata && u.app_metadata.role) || null;
  }

  function asegurarCSS() {
    if (document.getElementById('molyn-auth-css')) return;
    const st = document.createElement('style');
    st.id = 'molyn-auth-css';
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  function pintar(sb, roles, resolver) {
    asegurarCSS();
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

  /* ——— Segundo factor (TOTP) obligatorio para Dirección ———
     Sin sesión "aal2" no se entra. La protección real está en la base de datos (sql/06_mfa_obligatorio.sql) y en la
     Edge Function: esta pantalla solo guía el alta y la verificación. */
  function capaMFA(html) {
    asegurarCSS();
    const capa = document.createElement('div');
    capa.id = 'molyn-auth';
    capa.innerHTML = '<span class="blob b1"></span><span class="blob b2"></span><form class="caja" autocomplete="off">' +
      '<div class="logo">M</div><div class="marca">Kave Home · Yecla</div>' + html + '</form>';
    document.body.appendChild(capa);
    return capa;
  }

  async function sesionActual(sb) { const { data } = await sb.auth.getSession(); return data && data.session; }

  function pantallaVerificar(sb, resolver) {
    const capa = capaMFA(
      '<h1>Verificación</h1>' +
      '<p class="txt">Introduce el código de 6 dígitos de tu app de autenticación.</p>' +
      '<input id="ma-code" class="codigo" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" aria-label="Código de 6 dígitos">' +
      '<div class="err" id="ma-err" role="alert"></div>' +
      '<button type="submit">Verificar</button><button type="button" class="sec" id="ma-salir">Cerrar sesión</button>');
    const input = capa.querySelector('#ma-code'), err = capa.querySelector('#ma-err'), btn = capa.querySelector('button[type=submit]');
    input.focus();
    let ocupado = false;
    const enviar = async () => {
      const code = input.value.replace(/\D/g, '');
      if (ocupado || code.length !== 6) return;
      ocupado = true; err.textContent = ''; btn.disabled = true;
      try {
        const { data: fl, error: e1 } = await sb.auth.mfa.listFactors();
        const factor = !e1 && fl && fl.totp && fl.totp[0];
        if (!factor) throw new Error('sin factor');
        const { error } = await sb.auth.mfa.challengeAndVerify({ factorId: factor.id, code });
        if (error) throw error;
        capa.remove(); resolver(await sesionActual(sb));
      } catch (e) {
        err.textContent = 'Código incorrecto o caducado. Comprueba la hora de tu móvil.';
        input.value = ''; input.focus();
      }
      ocupado = false; btn.disabled = false;
    };
    capa.querySelector('form').addEventListener('submit', (ev) => { ev.preventDefault(); enviar(); });
    input.addEventListener('input', () => { if (input.value.replace(/\D/g, '').length === 6) enviar(); });
    capa.querySelector('#ma-salir').onclick = async () => { await sb.auth.signOut(); location.reload(); };
  }

  async function pantallaActivar(sb, resolver) {
    const capa = capaMFA(
      '<h1>Protege tu cuenta</h1>' +
      '<ol class="pasos"><li>Instala una app de autenticación (Microsoft Authenticator, Google Authenticator…).</li>' +
      '<li>Escanea este código o escribe la clave.</li><li>Escribe el código de 6 dígitos que muestra la app.</li></ol>' +
      '<div class="qr"><img id="ma-qr" alt="Código QR para la app de autenticación" hidden></div>' +
      '<div class="clave" id="ma-clave">Preparando…</div>' +
      '<input id="ma-code" class="codigo" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" aria-label="Código de 6 dígitos" style="margin-top:14px">' +
      '<div class="err" id="ma-err" role="alert"></div>' +
      '<button type="submit">Activar</button><button type="button" class="sec" id="ma-salir">Cerrar sesión</button>');
    const input = capa.querySelector('#ma-code'), err = capa.querySelector('#ma-err'), btn = capa.querySelector('button[type=submit]');
    capa.querySelector('#ma-salir').onclick = async () => { await sb.auth.signOut(); location.reload(); };
    let factorId = null;
    try {
      // un alta que se dejó a medias no debe bloquear la siguiente
      const { data: fl } = await sb.auth.mfa.listFactors();
      for (const f of ((fl && fl.all) || [])) if (f.status === 'unverified') await sb.auth.mfa.unenroll({ factorId: f.id });
      const { data, error } = await sb.auth.mfa.enroll({ factorType: 'totp', issuer: 'Molyn MES', friendlyName: 'Móvil ' + Date.now() });
      if (error) throw error;
      factorId = data.id;
      const img = capa.querySelector('#ma-qr');
      img.src = data.totp.qr_code; img.hidden = false;
      capa.querySelector('#ma-clave').textContent = data.totp.secret;
    } catch (e) {
      capa.querySelector('#ma-clave').textContent = 'No se pudo preparar el alta.';
      err.textContent = 'Revisa que el segundo factor (TOTP) esté activado en Supabase → Authentication → Multi-Factor.';
      return;
    }
    input.focus();
    let ocupado = false;
    const enviar = async () => {
      const code = input.value.replace(/\D/g, '');
      if (ocupado || code.length !== 6 || !factorId) return;
      ocupado = true; err.textContent = ''; btn.disabled = true;
      const { error } = await sb.auth.mfa.challengeAndVerify({ factorId, code });
      if (error) {
        err.textContent = 'Código incorrecto. Comprueba la hora de tu móvil y que escaneaste este QR.';
        input.value = ''; input.focus(); ocupado = false; btn.disabled = false; return;
      }
      capa.remove(); resolver(await sesionActual(sb));
    };
    capa.querySelector('form').addEventListener('submit', (ev) => { ev.preventDefault(); enviar(); });
    input.addEventListener('input', () => { if (input.value.replace(/\D/g, '').length === 6) enviar(); });
  }

  async function exigirMFA(sb, session) {
    const { data, error } = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
    if (!error && data && data.currentLevel === 'aal2') return session;
    return new Promise((resolver) => {
      if (!error && data && data.nextLevel === 'aal2') pantallaVerificar(sb, resolver);
      else pantallaActivar(sb, resolver);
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
    // Dirección (y el superusuario) necesitan segundo factor; planta no, porque trabaja en tablets compartidas.
    if (rolDe(session) === 'direccion') session = await exigirMFA(sb, session);
    // Las tablets de planta no muestran "Cerrar sesión": si un operario la pulsara no podría volver a entrar.
    if (rolDe(session) === 'direccion') botonSalir(sb);
    // Las cuentas de dispositivo llevan su estación en app_metadata: las páginas la leen de aquí
    const am = (session && session.user && session.user.app_metadata) || {};
    window.molynDispositivo = (am.role === 'planta' && am.estacion_id) ? { estacion_id: Number(am.estacion_id), tipo: am.dispositivo || 'tablet' } : null;
    // Si la sesión caduca o se cierra en otra pestaña, volver a la pantalla de acceso.
    sb.auth.onAuthStateChange((evento) => { if (evento === 'SIGNED_OUT') location.reload(); });
    return session;
  };
})();
