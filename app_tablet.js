const escHtml = t => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/* ============ CONFIG SUPABASE ============ */
const SUPABASE_URL = 'https://tnwdjqihhvozairamrua.supabase.co';
const SUPABASE_KEY = 'sb_publishable_sCusV0l70pEQLXYnL4kCSA_wPwk8GJO';
const sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

/* ============ ESTADO ============ */
let state = {
  estacion: JSON.parse(localStorage.getItem('estacion') || 'null'),
  turno: JSON.parse(localStorage.getItem('turno_actual') || 'null'), // {turno_id, empleado_id, empleado_nombre, turno_tipo_id, sku_raiz}
  cicloActivo: false,
  paradaActiva: null, // {motivo_id, categoria, ts_inicio}
  piezasTurno: 0,
  retrabajosTurno: 0,
  cicloInicioTs: null,
  cicloTiempoPausadoMs: 0,
};

const app = document.getElementById('app');
const toastEl = document.getElementById('toast');

function toast(msg){
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  setTimeout(()=> toastEl.classList.remove('show'), 2200);
}

function fmtReloj(){
  const d = new Date();
  return d.toLocaleTimeString('es-ES', {hour:'2-digit', minute:'2-digit', second:'2-digit'});
}

function fmtCron(segundos){
  const m = Math.floor(segundos/60).toString().padStart(2,'0');
  const s = Math.floor(segundos%60).toString().padStart(2,'0');
  return `${m}:${s}`;
}

function fmtFechaEs(fechaIso){
  if(!fechaIso) return null;
  const partes = String(fechaIso).slice(0, 10).split('-');
  if(partes.length !== 3) return fechaIso;
  const [anio, mes, dia] = partes;
  return `${dia}/${mes}/${anio}`;
}

let programasCache = null;
async function getProgramas(){
  if(!programasCache){
    const { data } = await sb.from('sku_mapeo').select('cod_programa');
    const set = new Set((data || []).map(r => r.cod_programa).filter(Boolean));
    programasCache = [...set].sort();
  }
  return programasCache;
}

async function getSkuRaizPorPrograma(programa){
  const { data: mapeos } = await sb.from('sku_mapeo').select('sku_raiz').eq('cod_programa', programa);
  const raices = [...new Set((mapeos || []).map(m => m.sku_raiz))];
  if(raices.length === 0) return [];
  const { data: raizInfo } = await sb.from('sku_raiz').select('sku_raiz, descripcion').in('sku_raiz', raices).order('sku_raiz');
  return raizInfo || [];
}

/* ============ ÓRDENES DE FABRICACIÓN (OT) ============ */
async function getOTsPorPrograma(programa){
  const { data } = await sb.from('ordenes')
    .select('numero_ot, producto_final, producto_linea, variante_linea, color, cantidad, fecha_vencimiento')
    .eq('codigo_programa', programa)
    .order('fecha_vencimiento', { ascending: true });
  return data || [];
}

async function getSkuRaizDeProducto(codigo){
  if(!codigo) return null;
  const { data } = await sb.from('sku_mapeo').select('sku_raiz').eq('sku', codigo).maybeSingle();
  return data ? data.sku_raiz : null;
}

async function getDescripcionArticulo(codigo){
  if(!codigo) return null;
  const { data } = await sb.from('descripcion_articulos').select('descripcion').eq('sku', codigo).maybeSingle();
  return data ? data.descripcion : null;
}

async function resolverOT(ot){
  const principal = ot.producto_linea;
  const alterno = ot.producto_final;
  let skuRaiz = await getSkuRaizDeProducto(principal);
  if(!skuRaiz && alterno) skuRaiz = await getSkuRaizDeProducto(alterno);
  let descripcion = await getDescripcionArticulo(principal);
  if(!descripcion && alterno) descripcion = await getDescripcionArticulo(alterno);
  return { skuRaiz, descripcion };
}

// Bloque informativo de la OT en curso, para pintar en las distintas pantallas de producción
function htmlInfoOT(){
  const ot = state.turno.ot;
  if(!ot) return '';
  return `
    <div class="card" style="margin:12px 0;text-align:left;">
      <div class="subtitulo">OT ${escHtml(ot.numero_ot)}</div>
      <div style="font-weight:600;">${escHtml(ot.descripcion || '(sin descripción)')}</div>
      <div style="font-size:13px;color:var(--ink-suave);margin-top:6px;line-height:1.6;">
        SKU original: <b>${escHtml(ot.sku_original)}</b><br>
        Código de programa: <b>${escHtml(ot.codigo_programa || '—')}</b><br>
        Color: <b>${escHtml(ot.color || '—')}</b><br>
        Fecha de vencimiento: <b>${fmtFechaEs(ot.fecha_vencimiento) || '—'}</b>
      </div>
    </div>`;
}

/* ============ ARRANQUE ============ */
async function init(){
  // Configuración automática al abrir la dirección de un QR: ...?est=CODIGO
  const estQr = new URLSearchParams(location.search).get('est');
  if(estQr){
    const { data: todas } = await sb.from('estaciones').select('id, codigo, proceso_id, procesos(nombre)').eq('activa', true);
    const e = (todas || []).find(x => String(x.codigo).toLowerCase() === estQr.trim().toLowerCase());
    if(e){
      state.estacion = { id: e.id, codigo: e.codigo, proceso_id: e.proceso_id, proceso_nombre: e.procesos?.nombre || '' };
      localStorage.setItem('estacion', JSON.stringify(state.estacion));
      history.replaceState(null, '', location.pathname);
    } else {
      state.estacion = null;
    }
  }
  const vincQr = new URLSearchParams(location.search).get('vincular');   // QR de monitor abierto con la cámara del móvil
  if(vincQr && state.estacion){
    history.replaceState(null, '', location.pathname);
    const err = await vincularMonitor(vincQr.trim());
    alert(err || 'Monitor vinculado a ' + state.estacion.codigo);
  }
  if(!state.estacion){
    await renderSetupEstacion();
  } else if(!state.turno){
    await renderIniciarTurno();
  } else {
    // el turno guardado en este dispositivo podría haberse cerrado desde otro sitio
    // (dirección, otra tablet, etc.) — lo comprobamos contra la base de datos antes de reanudar
    const { data: turnoBD } = await sb.from('turnos').select('hora_fin').eq('id', state.turno.turno_id).maybeSingle();
    if(!turnoBD || turnoBD.hora_fin !== null){
      localStorage.removeItem('turno_actual');
      state.turno = null;
      state.cicloActivo = false;
      state.paradaActiva = null;
      await renderIniciarTurno();
      return;
    }
    await renderProduccion();
  }
}

/* ============ PANTALLA: SETUP ESTACIÓN (una vez por tablet) ============ */
async function renderSetupEstacion(){
  const { data: estaciones, error } = await sb.from('estaciones')
    .select('id, codigo, seccion, proceso_id, procesos(nombre)')
    .eq('activa', true)
    .order('codigo');

  if(error){ app.innerHTML = errorBox(error); return; }

  app.innerHTML = `
    <div class="setup-wrap">
      <div class="card setup-card">
        <h2>Configurar esta tablet</h2>
        <p style="font-size:13px;color:var(--ink-suave);margin-top:-8px;line-height:1.5;">
          Esta pantalla solo aparece una vez. Elige la estación fija a la que pertenece esta tablet.
        </p>
        <div class="field">
          <label>Estación</label>
          <select id="sel-estacion">
            ${estaciones.map(e => `<option value="${e.id}" data-proceso="${e.proceso_id}" data-proceso-nombre="${e.procesos?.nombre || ''}" data-codigo="${e.codigo}">${e.codigo} — ${e.procesos?.nombre || ''}</option>`).join('')}
          </select>
        </div>
        <button class="btn btn-terracota btn-grande" id="btn-confirmar-estacion">Confirmar estación</button>
        <button type="button" class="btn-qr" id="btn-escanear"><svg viewBox="0 0 24 24"><path d="M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3"/><path d="M7 12h10"/></svg> Escanear QR de la estación</button>
        <div class="qr-caja" id="qr-caja"></div>
      </div>
    </div>
  `;

  document.getElementById('btn-escanear').onclick = () => {
    window.molynQR.escanear(document.getElementById('qr-caja'), (codigo, estado) => {
      const e = estaciones.find(x => String(x.codigo).toLowerCase() === codigo.toLowerCase());
      if(!e){ estado.className = 'qr-estado mal'; estado.textContent = 'QR no reconocido: ' + codigo; return true; }
      estado.className = 'qr-estado ok'; estado.textContent = 'Estación ' + e.codigo;
      state.estacion = { id: e.id, codigo: e.codigo, proceso_id: e.proceso_id, proceso_nombre: e.procesos?.nombre || '' };
      localStorage.setItem('estacion', JSON.stringify(state.estacion));
      setTimeout(init, 400);
      return false;
    });
  };

  document.getElementById('btn-confirmar-estacion').onclick = () => {
    const sel = document.getElementById('sel-estacion');
    const opt = sel.selectedOptions[0];
    state.estacion = {
      id: parseInt(sel.value),
      codigo: opt.dataset.codigo,
      proceso_id: parseInt(opt.dataset.proceso),
      proceso_nombre: opt.dataset.procesoNombre
    };
    localStorage.setItem('estacion', JSON.stringify(state.estacion));
    init();
  };
}

/* ============ PANTALLA: INICIAR TURNO ============ */
async function renderIniciarTurno(){
  let [{ data: empleados, error: e1 }, { data: turnosTipo, error: e2 }, { data: estacionesTodas }] = await Promise.all([
    sb.from('empleados').select('id, codigo, nombre, estacion_habitual_id').eq('activo', true).order('codigo'),
    sb.from('turnos_tipo').select('id, nombre').order('id'),
    sb.from('estaciones').select('id, codigo, proceso_id, procesos(nombre)').eq('activa', true).order('codigo')
  ]);
  if(e1){   // la columna estacion_habitual_id aún no existe: se trabaja sin estación habitual
    ({ data: empleados, error: e1 } = await sb.from('empleados').select('id, codigo, nombre').eq('activo', true).order('codigo'));
  }
  if(e1 || e2){ app.innerHTML = errorBox(e1 || e2); return; }
  estacionesTodas = estacionesTodas || [];

  app.innerHTML = `
    <header>
      <div class="estacion">${escHtml(state.estacion.codigo)}<small>${escHtml(state.estacion.proceso_nombre)}</small></div>
      <div class="reloj" id="reloj">${fmtReloj()}</div>
      <button class="link" id="btn-vincular-monitor">Vincular monitor</button>
      <button class="link" id="btn-cambiar-estacion">Cambiar estación</button>
    </header>
    <main>
      <div class="card">
        <h2>Iniciar turno</h2>
        <button class="btn btn-amarillo btn-grande" id="btn-escanear-operario" type="button" style="margin-bottom:14px;">Escanear mi QR</button>
        <div class="field">
          <label>Empleado</label>
          <select id="sel-empleado">
            ${empleados.map(e => `<option value="${e.id}">${e.codigo} — ${e.nombre}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label>Estación</label>
          <select id="sel-estacion-turno">
            ${estacionesTodas.map(x => `<option value="${x.id}" ${x.id === state.estacion.id ? 'selected' : ''}>${escHtml(x.codigo)}${x.procesos?.nombre ? ' — ' + escHtml(x.procesos.nombre) : ''}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label>Turno</label>
          <select id="sel-turno">
            ${turnosTipo.map(t => `<option value="${t.id}">${t.nombre}</option>`).join('')}
          </select>
        </div>
        <button class="btn btn-verde btn-grande" id="btn-empezar">Comenzar turno</button>
      </div>
    </main>
  `;

  setInterval(()=>{ const r = document.getElementById('reloj'); if(r) r.textContent = fmtReloj(); }, 1000);

  document.getElementById('btn-vincular-monitor').onclick = () => abrirEscaner(async cod => {
    const v = codigoVinculo(cod);
    if(!v) return 'Eso no es el QR de un monitor. Pulsa «Configurar este monitor» en el monitor.';
    const err = await vincularMonitor(v);
    if(!err) alert('Monitor vinculado a ' + state.estacion.codigo);
    return err;
  });
  document.getElementById('btn-escanear-operario').onclick = () => abrirEscaner(async cod => {
    const m = /^MOLYN-EMP:(.+)$/.exec(String(cod).trim());
    const codigo = (m ? m[1] : String(cod).trim()).toLowerCase();
    const e = empleados.find(x => String(x.codigo).toLowerCase() === codigo);
    if(!e) return m ? 'Ese QR no corresponde a ningún operario activo.' : 'Eso no es el QR de un operario.';
    document.getElementById('sel-empleado').value = String(e.id);
    // su estación habitual (si la tiene) se propone en el selector; puede cambiarla antes de empezar
    if(e.estacion_habitual_id && estacionesTodas.some(x => x.id === e.estacion_habitual_id)){
      document.getElementById('sel-estacion-turno').value = String(e.estacion_habitual_id);
    }
    toast('Hola, ' + e.nombre + '. Comprueba estación y turno y pulsa «Comenzar turno».');
    return null;
  }, { titulo: 'Escanear mi QR de operario', ayuda: 'Apunta la cámara a tu QR personal (o escribe tu código)' });
  document.getElementById('btn-cambiar-estacion').onclick = () => {
    localStorage.removeItem('estacion');
    state.estacion = null;
    init();
  };

  document.getElementById('btn-empezar').onclick = async () => {
    const empleado_id = parseInt(document.getElementById('sel-empleado').value);
    const empleado_nombre = document.getElementById('sel-empleado').selectedOptions[0].textContent;
    const turno_tipo_id = parseInt(document.getElementById('sel-turno').value);
    // si ha elegido otra estación, esta tablet pasa a trabajar en ella
    const estElegida = estacionesTodas.find(x => String(x.id) === document.getElementById('sel-estacion-turno').value);
    if(estElegida && estElegida.id !== state.estacion.id){
      state.estacion = { id: estElegida.id, codigo: estElegida.codigo, proceso_id: estElegida.proceso_id, proceso_nombre: estElegida.procesos?.nombre || '' };
      localStorage.setItem('estacion', JSON.stringify(state.estacion));
    }

    // ¿Hay ya un turno abierto para este empleado en esta estación?
    const { data: abiertos } = await sb.from('turnos')
      .select('id')
      .eq('estacion_id', state.estacion.id)
      .eq('empleado_id', empleado_id)
      .is('hora_fin', null)
      .order('hora_inicio', { ascending: false })
      .limit(1);

    let turno_id;
    if(abiertos && abiertos.length){
      turno_id = abiertos[0].id;
    } else {
      const { data: nuevo, error } = await sb.from('turnos').insert({
        estacion_id: state.estacion.id,
        empleado_id,
        turno_tipo_id,
        hora_inicio: new Date().toISOString()
      }).select('id').single();
      if(error){ toast('Error al crear el turno: ' + error.message); return; }
      turno_id = nuevo.id;
    }

    state.turno = { turno_id, empleado_id, empleado_nombre, turno_tipo_id, sku_raiz: null };
    localStorage.setItem('turno_actual', JSON.stringify(state.turno));

    // sincronizar contador de piezas ya registradas en este turno (por si se refrescó la tablet)
    const { count } = await sb.from('eventos_produccion')
      .select('id', { count: 'exact', head: true })
      .eq('turno_id', turno_id)
      .eq('tipo_evento', 'ciclo_fin');
    state.piezasTurno = count || 0;

    renderProduccion();
  };
}

/* ============ RECONSTRUIR ESTADO TRAS UN RECARGADO ============ */
async function reconstruirEstadoDesdeEventos(){
  const { data: eventos, error } = await sb.from('eventos_produccion')
    .select('id, tipo_evento, motivo_parada_id, ts')
    .eq('turno_id', state.turno.turno_id)
    .order('ts', { ascending: true });
  if(error){ toast('No se pudo recuperar el estado: ' + error.message); return; }

  let piezas = 0, retrabajos = 0;
  let cicloAbiertoTs = null;
  let cicloTiempoPausadoMs = 0;
  let paradaAbierta = null; // { id, motivo_id, ts, duranteCiclo }

  (eventos || []).forEach(e => {
    const tsMs = new Date(e.ts).getTime();
    if(e.tipo_evento === 'ciclo_inicio'){ cicloAbiertoTs = tsMs; cicloTiempoPausadoMs = 0; }
    if(e.tipo_evento === 'ciclo_fin'){ cicloAbiertoTs = null; piezas++; }
    if(e.tipo_evento === 'retrabajo') retrabajos++;
    if(e.tipo_evento === 'parada_inicio') paradaAbierta = { id: e.id, motivo_id: e.motivo_parada_id, ts: tsMs, duranteCiclo: !!cicloAbiertoTs };
    if(e.tipo_evento === 'parada_fin' && paradaAbierta){
      if(paradaAbierta.duranteCiclo) cicloTiempoPausadoMs += (tsMs - paradaAbierta.ts);
      paradaAbierta = null;
    }
  });

  state.piezasTurno = piezas;
  state.retrabajosTurno = retrabajos;
  state.cicloActivo = !!cicloAbiertoTs;
  state.cicloInicioTs = cicloAbiertoTs;
  state.cicloTiempoPausadoMs = cicloTiempoPausadoMs;

  state.paradaActiva = null;
  if(paradaAbierta){
    let categoria = null;
    if(paradaAbierta.motivo_id){
      const { data: m } = await sb.from('motivos_parada').select('categoria').eq('id', paradaAbierta.motivo_id).single();
      categoria = m ? m.categoria : null;
    }
    state.paradaActiva = { id: paradaAbierta.id, motivo_id: paradaAbierta.motivo_id, categoria, ts_inicio: paradaAbierta.ts };
  }
}

/* ============ PANTALLA: PRODUCCIÓN ============ */
async function renderProduccion(){
  await reconstruirEstadoDesdeEventos();
  app.innerHTML = `
    <header>
      <div class="estacion">${escHtml(state.estacion.codigo)}<small>${escHtml(state.turno.empleado_nombre)} · ${state.turno.sku_raiz ? 'SKU ' + escHtml(state.turno.sku_raiz) : 'Sin SKU seleccionado'}</small></div>
      <div class="reloj" id="reloj">${fmtReloj()}</div>
      <button class="link" id="btn-finalizar-turno">Finalizar turno</button>
    </header>
    <main>

      <div class="stats">
        <div class="stat"><div class="num" id="stat-piezas">${state.piezasTurno}</div><div class="label">Piezas turno</div></div>
        <div class="stat"><div class="num" id="stat-retrabajos">${state.retrabajosTurno}</div><div class="label">Retrabajos</div></div>
        <div class="stat"><div class="num" id="stat-cron">00:00</div><div class="label" id="stat-cron-label">Ciclo actual</div></div>
      </div>

      <div class="card" id="vista-ciclo">
        <!-- se rellena según estado -->
      </div>

      <div class="fila-botones">
        <button class="btn btn-amarillo" id="btn-retrabajo">Retrabajo</button>
        <button class="btn btn-rojo" id="btn-parar">Parar</button>
      </div>

    </main>
  `;

  setInterval(()=>{ const r = document.getElementById('reloj'); if(r) r.textContent = fmtReloj(); }, 1000);
  pintarVistaCiclo();

  document.getElementById('btn-parar').onclick = iniciarParada;
  document.getElementById('btn-retrabajo').onclick = iniciarRetrabajo;

  document.getElementById('btn-finalizar-turno').onclick = async () => {
    if(!confirm('¿Finalizar el turno actual?')) return;
    await sb.from('turnos').update({ hora_fin: new Date().toISOString() }).eq('id', state.turno.turno_id);
    localStorage.removeItem('turno_actual');
    state = { ...state, turno: null, cicloActivo:false, paradaActiva:null, piezasTurno:0, retrabajosTurno:0, cicloInicioTs:null };
    init();
  };
}

let cronInterval = null;

function pintarVistaCiclo(){
  const cont = document.getElementById('vista-ciclo');
  const cronLabel = document.getElementById('stat-cron-label');
  const btnParar = document.getElementById('btn-parar');
  const btnRetrabajo = document.getElementById('btn-retrabajo');
  clearInterval(cronInterval);

  if(btnParar) btnParar.disabled = !!state.paradaActiva;
  if(btnRetrabajo) btnRetrabajo.disabled = !!state.paradaActiva;

  if(state.paradaActiva){
    if(state.paradaActiva.categoria === 'CAMBIO DE PIEZA'){
      cronLabel.textContent = 'Cambio de pieza';
      const inicio = state.paradaActiva.ts_inicio;

      if(state.turno.sku_raiz){
        const progreso = state.turno.cantidadPrevista
          ? `<div class="subtitulo">Pieza ${state.turno.piezasHechasSku || 0} de ${state.turno.cantidadPrevista}</div>`
          : '';
        cont.innerHTML = `
          <div class="subtitulo">CAMBIO DE PIEZA</div>
          <div class="timer-grande" id="cron-parada">00:00</div>
          <div class="subtitulo" style="margin-top:6px;">Pieza en curso: <strong>${escHtml(state.turno.sku_raiz)}</strong></div>
          ${progreso}
          ${htmlInfoOT()}
          <button class="btn btn-outline" id="btn-cambiar-pieza" style="width:100%;margin:14px 0;">Cambiar de pieza</button>
          <button class="btn btn-verde btn-grande" id="btn-iniciar-ciclo">Iniciar ciclo</button>
        `;
        document.getElementById('btn-cambiar-pieza').onclick = () => {
          state.turno.sku_raiz = null;
          state.turno.ot = null;
          localStorage.setItem('turno_actual', JSON.stringify(state.turno));
          const header = document.querySelector('header .estacion small');
          if(header) header.textContent = `${state.turno.empleado_nombre} · Sin SKU seleccionado`;
          pintarVistaCiclo();
        };
        document.getElementById('btn-iniciar-ciclo').onclick = async () => {
          await cerrarParadaActiva();
          iniciarCiclo();
        };
      } else {
        cont.innerHTML = `
          <div class="subtitulo">CAMBIANDO DE PIEZA</div>
          <div class="timer-grande" id="cron-parada">00:00</div>
          <div id="selector-cambio-pieza"></div>
        `;
        renderSelectorPieza(document.getElementById('selector-cambio-pieza'), true);
      }

      cronInterval = setInterval(()=>{
        const seg = (Date.now() - inicio) / 1000;
        const el = document.getElementById('cron-parada');
        if(el) el.textContent = fmtCron(seg);
      }, 1000);
      return;
    }
    cronLabel.textContent = state.paradaActiva.categoria === 'RETRABAJO' ? 'Retrabajo en curso'
      : state.paradaActiva.categoria ? ('Parada · ' + state.paradaActiva.categoria) : 'Parada · sin motivo';
    if(state.paradaActiva.categoria){
      const esRetrabajo = state.paradaActiva.categoria === 'RETRABAJO';
      cont.innerHTML = `
        <div class="subtitulo">${esRetrabajo ? 'RETRABAJO EN CURSO' : 'PARADA EN CURSO'}</div>
        <div class="timer-grande" id="cron-parada">00:00</div>
        <button class="btn btn-verde btn-grande" id="btn-reanudar">${esRetrabajo ? 'Terminar retrabajo' : 'Reanudar'}</button>
      `;
      document.getElementById('btn-reanudar').onclick = reanudarProduccion;
    } else {
      cont.innerHTML = `
        <div class="subtitulo">PARADA EN CURSO — elige el motivo</div>
        <div class="timer-grande" id="cron-parada">00:00</div>
      `;
      renderMotivosParada(cont);
    }
    const inicio = state.paradaActiva.ts_inicio;
    cronInterval = setInterval(()=>{
      const seg = (Date.now() - inicio) / 1000;
      const el = document.getElementById('cron-parada');
      if(el) el.textContent = fmtCron(seg);
    }, 1000);
    return;
  }

  if(!state.cicloActivo){
    cronLabel.textContent = 'Ciclo actual';
    document.getElementById('stat-cron').textContent = '00:00';

    if(state.turno.sku_raiz){
      const progreso = state.turno.cantidadPrevista
        ? `<div class="subtitulo">Pieza ${state.turno.piezasHechasSku || 0} de ${state.turno.cantidadPrevista}</div>`
        : '';
      cont.innerHTML = `
        <div class="subtitulo">Pieza en curso</div>
        <div class="timer-grande" style="font-size:34px;">${escHtml(state.turno.sku_raiz)}</div>
        ${progreso}
        ${htmlInfoOT()}
        <button class="btn btn-outline" id="btn-cambiar-pieza" style="width:100%;margin-bottom:16px;">Cambiar de pieza</button>
        <button class="btn btn-verde btn-grande" id="btn-iniciar-ciclo">Iniciar ciclo</button>
      `;
      document.getElementById('btn-iniciar-ciclo').onclick = iniciarCiclo;
      document.getElementById('btn-cambiar-pieza').onclick = iniciarCambioPieza;
    } else {
      renderSelectorPieza(cont);
    }
  } else {
    cronLabel.textContent = 'Ciclo actual';
    cont.innerHTML = `${htmlInfoOT()}<button class="btn btn-terracota btn-grande" id="btn-pieza-terminada">Pieza terminada</button>`;
    cronInterval = setInterval(()=>{
      const segTotal = (Date.now() - state.cicloInicioTs) / 1000;
      const segPausado = (state.cicloTiempoPausadoMs || 0) / 1000;
      const seg = Math.max(segTotal - segPausado, 0);
      const el = document.getElementById('stat-cron');
      if(el) el.textContent = fmtCron(seg);
    }, 1000);
    document.getElementById('btn-pieza-terminada').onclick = finalizarPieza;
  }
}

/* ============ ESCANEO DE CÓDIGOS DE BARRAS (Code 128 de los partes) ============ */
/* Cupón = numero_ot de una línea (ej. CH2735583810000). Cabecera = pedido, los 10 primeros caracteres
   (ej. CH27355838): sale la lista de todas las líneas del pedido para elegir. */
let escaneoStream = null, escaneoTimer = null, escaneoZxing = null;

function cerrarEscaner(){
  if(escaneoTimer){ clearInterval(escaneoTimer); escaneoTimer = null; }
  if(escaneoZxing){ try{ escaneoZxing.reset(); }catch(e){} escaneoZxing = null; }
  if(escaneoStream){ escaneoStream.getTracks().forEach(t => t.stop()); escaneoStream = null; }
  const ov = document.getElementById('overlay-escaner');
  if(ov) ov.remove();
}

/* ——— Vincular un monitor: el monitor sin configurar muestra un QR con un código; al leerlo aquí se le asigna la estación de esta tablet ——— */
function codigoVinculo(texto){
  const t = String(texto || '').trim();
  try{ const v = new URL(t).searchParams.get('vincular'); if(v) return v.trim(); }catch(_){}
  const m = t.match(/^MOLYN-VINC:([A-Za-z0-9]+)$/);
  return m ? m[1] : null;
}
async function vincularMonitor(cod){
  if(!state.estacion) return 'Esta tablet aún no tiene estación configurada.';
  const { data, error } = await sb.from('emparejamientos')
    .update({ estacion_codigo: state.estacion.codigo }).eq('codigo', cod).is('estacion_codigo', null).select();
  if(error) return 'No se pudo vincular: ' + error.message;
  if(!data || !data.length) return 'Ese QR ya no es válido: pulsa «Actualizar» en el monitor y vuelve a escanearlo.';
  return null;
}

async function buscarOTsPorCodigo(codigoBruto){
  const codigo = String(codigoBruto || '').replace(/[^A-Za-z0-9_\-\.]/g, '');
  if(!codigo) return { filas: [], tipo: null, agotadas: 0 };
  const campos = 'numero_ot, producto_final, producto_linea, variante_linea, color, cantidad, fecha_vencimiento, codigo_programa';
  const exacta = await sb.from('ordenes').select(campos).eq('numero_ot', codigo).order('variante_linea');
  // las líneas con cantidad pendiente 0 ya están hechas: no se ofrecen (cantidad vacía = desconocida, se deja)
  const conPendiente = lista => (lista || []).filter(o => o.cantidad === null || o.cantidad === undefined || Number(o.cantidad) > 0);
  if(exacta.data && exacta.data.length){
    const filas = conPendiente(exacta.data);
    return { filas, tipo: 'linea', agotadas: exacta.data.length - filas.length };
  }
  const pedido = await sb.from('ordenes').select(campos).like('numero_ot', codigo + '%').order('numero_ot').limit(100);
  const filas = conPendiente(pedido.data);
  return { filas, tipo: 'pedido', agotadas: (pedido.data || []).length - filas.length };
}

async function mostrarListaOTs(filas, alElegir){
  cerrarEscaner();
  const skus = [...new Set(filas.map(o => o.producto_linea || o.producto_final).filter(Boolean))];
  const desc = {};
  if(skus.length){
    const { data } = await sb.from('descripcion_articulos').select('sku, descripcion').in('sku', skus);
    (data || []).forEach(d => { desc[d.sku] = d.descripcion; });
  }
  const ov = document.createElement('div');
  ov.id = 'overlay-escaner'; ov.className = 'overlay-escaner';
  ov.innerHTML = `<div class="esc-caja">
    <div class="esc-tit">Pedido ${filas[0].numero_ot.slice(0, 10)}: ¿cuál vas a hacer?</div>
    <div class="esc-msg">${filas.length} líneas en esta orden</div>
    <div class="esc-lista">${filas.map((o, i) => {
      const sku = o.producto_linea || o.producto_final;
      return `<button class="esc-item" data-i="${i}"><b>${desc[sku] || sku || '(sin descripción)'}</b>
        <span>OT ${o.numero_ot} · cant. ${o.cantidad ?? '?'}${o.color ? ' · ' + o.color : ''}${o.fecha_vencimiento ? ' · vence ' + fmtFechaEs(o.fecha_vencimiento) : ''}</span></button>`;
    }).join('')}</div>
    <button class="btn" id="esc-cerrar" type="button">Cancelar</button></div>`;
  document.body.appendChild(ov);
  ov.querySelectorAll('.esc-item').forEach(b => {
    b.onclick = async () => { const ot = filas[parseInt(b.dataset.i)]; cerrarEscaner(); await alElegir(ot); };
  });
  document.getElementById('esc-cerrar').onclick = cerrarEscaner;
}

function cargarZxing(){
  return new Promise((ok, ko) => {
    if(window.ZXing) return ok();
    const sc = document.createElement('script');
    sc.src = 'vendor/zxing.min.js';
    sc.onload = () => ok(); sc.onerror = () => ko(new Error('No se pudo cargar el lector de respaldo'));
    document.head.appendChild(sc);
  });
}

async function abrirEscaner(alLeer, opc){
  opc = opc || {};
  cerrarEscaner();
  const ov = document.createElement('div');
  ov.id = 'overlay-escaner'; ov.className = 'overlay-escaner';
  ov.innerHTML = `<div class="esc-caja">
    <div class="esc-tit">${escHtml(opc.titulo || 'Escanear código de barras')}</div>
    <video id="esc-video" playsinline muted autoplay></video>
    <div class="esc-msg" id="esc-msg">${escHtml(opc.ayuda || 'Apunta la cámara al código del cupón o de la cabecera del parte')}</div>
    <div class="esc-manual"><input type="text" id="esc-input" placeholder="o escribe el código y pulsa Enter" autocomplete="off">
      <button class="btn" id="esc-ok" type="button">Buscar</button></div>
    <button class="btn" id="esc-cerrar" type="button">Cerrar</button></div>`;
  document.body.appendChild(ov);
  const msgEl = document.getElementById('esc-msg');
  const ponerMsg = (t, error) => { msgEl.textContent = t; msgEl.classList.toggle('error', !!error); };
  let procesando = false;
  const lanzar = async (cod) => {
    if(procesando || !cod) return;
    procesando = true;
    ponerMsg('Buscando ' + cod + '...');
    let res;
    try{ res = await alLeer(cod); }catch(e){ res = 'Error: ' + (e.message || e); }
    if(res){ ponerMsg(res, true); procesando = false; }   // error: se queda abierto para reintentar
    else cerrarEscaner();                                 // ya se ha rellenado o se ha abierto la lista
  };
  document.getElementById('esc-cerrar').onclick = cerrarEscaner;
  const input = document.getElementById('esc-input');
  document.getElementById('esc-ok').onclick = () => lanzar(input.value.trim());
  input.onkeydown = e => { if(e.key === 'Enter') lanzar(input.value.trim()); };

  if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia){
    ponerMsg('La cámara solo funciona con HTTPS. Escribe el código a mano.', true);
    return;
  }
  const video = document.getElementById('esc-video');
  try{
    if('BarcodeDetector' in window){
      const formatos = await BarcodeDetector.getSupportedFormats();
      if(formatos.includes('code_128')){
        const fmts = formatos.includes('qr_code') ? ['code_128', 'qr_code'] : ['code_128'];
        escaneoStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
        video.srcObject = escaneoStream; await video.play();
        const det = new BarcodeDetector({ formats: fmts });
        escaneoTimer = setInterval(async () => {
          if(procesando || video.readyState < 2) return;
          try{
            const r = await det.detect(video);
            if(r.length) lanzar(r[0].rawValue);
          }catch(e){}
        }, 250);
        return;
      }
    }
    // respaldo (iPad/Safari, navegadores sin BarcodeDetector): librería ZXing
    await cargarZxing();
    const hints = new Map([[ZXing.DecodeHintType.POSSIBLE_FORMATS, [ZXing.BarcodeFormat.CODE_128, ZXing.BarcodeFormat.QR_CODE]]]);
    escaneoZxing = new ZXing.BrowserMultiFormatReader(hints);
    escaneoZxing.decodeFromConstraints({ video: { facingMode: 'environment' }, audio: false }, video, (res) => {
      if(res) lanzar(res.getText());
    });
  }catch(e){
    ponerMsg('No se pudo usar la cámara (' + (e.message || e.name) + '). Escribe el código a mano.', true);
  }
}

/* ============ SELECTOR DE PIEZA: PROGRAMA -> REFERENCIA ============ */
async function renderSelectorPieza(cont, cerrandoCambioPieza){
  const programas = await getProgramas();
  cont.innerHTML = `
    <button class="btn btn-amarillo btn-grande" id="btn-escanear" type="button" style="margin-bottom:14px;">Escanear cupón o cabecera del parte</button>
    <div class="field">
      <label>Código de programa</label>
      <select id="sel-programa">
        <option value="">Selecciona un programa...</option>
        ${programas.map(p => `<option value="${p}">${p}</option>`).join('')}
      </select>
    </div>
    <div class="field">
      <label>Orden de fabricación (OT) — opcional</label>
      <select id="sel-ot" disabled>
        <option value="">Elige antes un programa</option>
      </select>
    </div>
    <div class="field">
      <label>Referencia</label>
      <select id="sel-sku-raiz" disabled>
        <option value="">Elige antes un programa</option>
      </select>
    </div>
    <div class="field">
      <label>Cantidad a fabricar (opcional)</label>
      <input type="text" inputmode="numeric" id="input-cantidad-prevista" placeholder="ej. 10 — déjalo vacío si no lo sabes">
    </div>
    <div id="info-ot-seleccionada"></div>
    <button class="btn btn-verde btn-grande" id="btn-iniciar-ciclo" disabled>Iniciar ciclo</button>
  `;
  const selPrograma = document.getElementById('sel-programa');
  const selOt = document.getElementById('sel-ot');
  const selSku = document.getElementById('sel-sku-raiz');
  const inputCantidad = document.getElementById('input-cantidad-prevista');
  const infoOtDiv = document.getElementById('info-ot-seleccionada');
  const btnIniciar = document.getElementById('btn-iniciar-ciclo');
  let programaActual = null;
  let otElegida = null;

  // --- escaneo del código de barras (cupón = una línea de OT; cabecera = el pedido entero) ---
  async function aplicarOtEscaneada(ot){
    if(!ot.codigo_programa){ return 'Esa OT no tiene código de programa: elígela a mano.'; }
    selPrograma.value = ot.codigo_programa;
    if(selPrograma.value !== ot.codigo_programa){ return `El programa ${ot.codigo_programa} no está en la lista: elige la OT a mano.`; }
    await selPrograma.onchange();
    const ots = JSON.parse(selOt.dataset.ots || '[]');
    const idx = ots.findIndex(o => o.numero_ot === ot.numero_ot
      && (o.variante_linea || null) === (ot.variante_linea || null)
      && (o.producto_linea || null) === (ot.producto_linea || null));
    if(idx < 0){ return 'No encuentro esa OT en la lista del programa: elígela a mano.'; }
    selOt.value = String(idx);
    await selOt.onchange();
    // con la OT ya resuelta, el ciclo arranca solo (sin pulsar "Iniciar ciclo")
    if(btnIniciar.disabled) return 'No se pudo preparar esa OT para iniciar: revísala a mano.';
    btnIniciar.click();
    return null;
  }
  async function manejarCodigoEscaneado(codigo){
    const vinculo = codigoVinculo(codigo);          // el QR de un monitor sin configurar
    if(vinculo){
      const err = await vincularMonitor(vinculo);
      if(!err) alert('Monitor vinculado a ' + state.estacion.codigo);
      return err;
    }
    const { filas, agotadas } = await buscarOTsPorCodigo(codigo);
    if(!filas.length){
      return agotadas > 0
        ? `Todo lo de ${codigo} ya está fabricado: no queda cantidad pendiente.`
        : `No encuentro ninguna OT con el código ${codigo}.`;
    }
    if(filas.length === 1) return await aplicarOtEscaneada(filas[0]);
    // cabecera del parte (o varias variantes): el operario elige cuál va a hacer
    // sin await: la lista se abre cuando el escáner ya se ha cerrado (si no, lo cerraría al volver)
    mostrarListaOTs(filas, async ot => {
      const err = await aplicarOtEscaneada(ot);
      if(err) alert(err);
    });
    return null;
  }
  document.getElementById('btn-escanear').onclick = () => abrirEscaner(manejarCodigoEscaneado);

  selPrograma.onchange = async () => {
    const programa = selPrograma.value;
    programaActual = programa || null;
    otElegida = null;
    infoOtDiv.innerHTML = '';
    if(!programa){
      selSku.innerHTML = '<option value="">Elige antes un programa</option>';
      selSku.disabled = true;
      selOt.innerHTML = '<option value="">Elige antes un programa</option>';
      selOt.disabled = true;
      btnIniciar.disabled = true;
      return;
    }
    selSku.disabled = true;
    selOt.disabled = true;
    selSku.innerHTML = '<option value="">Cargando...</option>';
    selOt.innerHTML = '<option value="">Cargando...</option>';
    btnIniciar.disabled = true;
    const [refs, ots] = await Promise.all([
      getSkuRaizPorPrograma(programa),
      getOTsPorPrograma(programa)
    ]);
    selSku.innerHTML = `<option value="">Selecciona una referencia...</option>` +
      refs.map(r => `<option value="${escHtml(r.sku_raiz)}">${escHtml(r.sku_raiz)} — ${escHtml(r.descripcion || '')}</option>`).join('');
    selSku.disabled = false;

    selOt.innerHTML = `<option value="">Sin OT concreta (elegir referencia a mano)</option>` +
      ots.map((o, i) => `<option value="${i}">${o.numero_ot}${o.variante_linea ? ' (' + o.variante_linea + ')' : ''} — cant. ${o.cantidad ?? '?'}${o.color ? ' · ' + o.color : ''}${o.fecha_vencimiento ? ' · vence ' + fmtFechaEs(o.fecha_vencimiento) : ''}</option>`).join('');
    selOt.disabled = false;
    selOt.dataset.ots = JSON.stringify(ots);
  };

  selOt.onchange = async () => {
    const idx = selOt.value;
    otElegida = null;
    if(idx === ''){
      infoOtDiv.innerHTML = '';
      selSku.disabled = false;
      btnIniciar.disabled = !selSku.value;
      return;
    }
    const ots = JSON.parse(selOt.dataset.ots || '[]');
    const ot = ots[parseInt(idx)];
    infoOtDiv.innerHTML = `<div class="subtitulo">Cargando datos de la OT...</div>`;
    selSku.disabled = true;
    btnIniciar.disabled = true;
    const { skuRaiz, descripcion } = await resolverOT(ot);
    if(!skuRaiz){
      infoOtDiv.innerHTML = `<div class="subtitulo" style="color:var(--rojo);">No se encontró la referencia de producción para esta OT. Elige la referencia manualmente.</div>`;
      selSku.disabled = false;
      btnIniciar.disabled = !selSku.value;
      return;
    }
    selSku.value = skuRaiz;
    selSku.disabled = true;
    if(ot.cantidad != null) inputCantidad.value = ot.cantidad;
    otElegida = {
      numero_ot: ot.numero_ot,
      sku_original: ot.producto_linea || ot.producto_final,
      codigo_programa: programaActual,
      color: ot.color,
      fecha_vencimiento: ot.fecha_vencimiento,
      descripcion: descripcion || null
    };
    infoOtDiv.innerHTML = `
      <div class="card" style="margin-top:8px;text-align:left;">
        <div class="subtitulo">OT ${escHtml(ot.numero_ot)}</div>
        <div style="font-weight:600;">${descripcion || '(sin descripción)'}</div>
        <div style="font-size:13px;color:var(--ink-suave);margin-top:6px;line-height:1.6;">
          SKU original: <b>${escHtml(otElegida.sku_original)}</b><br>
          Color: <b>${escHtml(ot.color || '—')}</b><br>
          Vence: <b>${fmtFechaEs(ot.fecha_vencimiento) || '—'}</b>
        </div>
      </div>`;
    btnIniciar.disabled = false;
  };

  selSku.onchange = () => {
    btnIniciar.disabled = !selSku.value;
  };

  btnIniciar.onclick = async () => {
    state.turno.sku_raiz = selSku.value;
    state.turno.ot = otElegida;
    const cantidad = parseInt(inputCantidad.value);
    state.turno.cantidadPrevista = (cantidad && cantidad > 0) ? cantidad : null;
    state.turno.piezasHechasSku = 0;
    localStorage.setItem('turno_actual', JSON.stringify(state.turno));
    const header = document.querySelector('header .estacion small');
    if(header) header.textContent = `${state.turno.empleado_nombre} · SKU ${state.turno.sku_raiz}${state.turno.ot ? ' · OT ' + state.turno.ot.numero_ot : ''}`;

    if(cerrandoCambioPieza && state.paradaActiva){
      await cerrarParadaActiva();
    }
    iniciarCiclo();
  };
}

async function cerrarParadaActiva(){
  if(!state.paradaActiva) return;
  await sb.from('eventos_produccion').insert({
    estacion_id: state.estacion.id,
    empleado_id: state.turno.empleado_id,
    turno_id: state.turno.turno_id,
    sku_raiz: state.turno.sku_raiz,
    proceso_id: state.estacion.proceso_id,
    tipo_evento: 'parada_fin',
    motivo_parada_id: state.paradaActiva.motivo_id
  });
  state.paradaActiva = null;
}

async function abrirParadaEntrePiezas(){
  const motivo_id = await getMotivoCambioPieza();
  if(motivo_id){
    await sb.from('eventos_produccion').insert({
      estacion_id: state.estacion.id,
      empleado_id: state.turno.empleado_id,
      turno_id: state.turno.turno_id,
      sku_raiz: state.turno.sku_raiz,
      proceso_id: state.estacion.proceso_id,
      tipo_evento: 'parada_inicio',
      motivo_parada_id: motivo_id,
      ot_numero: state.turno.ot ? state.turno.ot.numero_ot : null
    });
  }
  state.paradaActiva = { motivo_id, categoria: 'CAMBIO DE PIEZA', ts_inicio: Date.now() };
}

async function iniciarCambioPieza(){
  const motivo_id = await getMotivoCambioPieza();
  if(motivo_id){
    await sb.from('eventos_produccion').insert({
      estacion_id: state.estacion.id,
      empleado_id: state.turno.empleado_id,
      turno_id: state.turno.turno_id,
      sku_raiz: state.turno.sku_raiz,
      proceso_id: state.estacion.proceso_id,
      tipo_evento: 'parada_inicio',
      motivo_parada_id: motivo_id,
      ot_numero: state.turno.ot ? state.turno.ot.numero_ot : null
    });
  }
  state.paradaActiva = { motivo_id, categoria: 'CAMBIO DE PIEZA', ts_inicio: Date.now() };
  state.turno.sku_raiz = null;
  state.turno.ot = null;
  state.turno.cantidadPrevista = null;
  state.turno.piezasHechasSku = 0;
  localStorage.setItem('turno_actual', JSON.stringify(state.turno));
  const header = document.querySelector('header .estacion small');
  if(header) header.textContent = `${state.turno.empleado_nombre} · Sin SKU seleccionado`;
  pintarVistaCiclo();
}

let motivoCambioPiezaId = null;
async function getMotivoCambioPieza(){
  if(motivoCambioPiezaId === null){
    const { data } = await sb.from('motivos_parada').select('id').eq('categoria', 'CAMBIO DE PIEZA').single();
    motivoCambioPiezaId = data ? data.id : null;
  }
  return motivoCambioPiezaId;
}

async function iniciarCiclo(){
  const { error } = await sb.from('eventos_produccion').insert({
    estacion_id: state.estacion.id,
    empleado_id: state.turno.empleado_id,
    turno_id: state.turno.turno_id,
    sku_raiz: state.turno.sku_raiz,
    proceso_id: state.estacion.proceso_id,
    tipo_evento: 'ciclo_inicio',
    ot_numero: state.turno.ot ? state.turno.ot.numero_ot : null
  });
  if(error){ toast('Error: ' + error.message); return; }
  state.cicloActivo = true;
  state.cicloInicioTs = Date.now();
  state.cicloTiempoPausadoMs = 0;
  pintarVistaCiclo();
}

async function finalizarPieza(){
  const { error } = await sb.from('eventos_produccion').insert({
    estacion_id: state.estacion.id,
    empleado_id: state.turno.empleado_id,
    turno_id: state.turno.turno_id,
    sku_raiz: state.turno.sku_raiz,
    proceso_id: state.estacion.proceso_id,
    tipo_evento: 'ciclo_fin',
    cantidad_pza: 1,
    ot_numero: state.turno.ot ? state.turno.ot.numero_ot : null
  });
  if(error){ toast('Error: ' + error.message); return; }
  state.piezasTurno++;
  state.turno.piezasHechasSku = (state.turno.piezasHechasSku || 0) + 1;
  localStorage.setItem('turno_actual', JSON.stringify(state.turno));
  document.getElementById('stat-piezas').textContent = state.piezasTurno;
  toast('Pieza registrada');
  state.cicloActivo = false;

  // descontamos la pieza de la cantidad pendiente de la OT en la base de datos
  // (resta atómica en el propio servidor, para que sea seguro aunque otra tablet
  // esté descontando la misma OT al mismo tiempo)
  if(state.turno.ot){
    await sb.rpc('descontar_cantidad_ot', { p_numero_ot: state.turno.ot.numero_ot });
  }

  // el tiempo entre piezas cuenta siempre como parada de "cambio de pieza"
  await abrirParadaEntrePiezas();

  if(state.turno.cantidadPrevista && state.turno.piezasHechasSku >= state.turno.cantidadPrevista){
    state.turno.sku_raiz = null;
    state.turno.ot = null;
    state.turno.cantidadPrevista = null;
    state.turno.piezasHechasSku = 0;
    localStorage.setItem('turno_actual', JSON.stringify(state.turno));
    const header = document.querySelector('header .estacion small');
    if(header) header.textContent = `${state.turno.empleado_nombre} · Sin SKU seleccionado`;
    toast('Cantidad completada — elige la siguiente pieza');
  }

  pintarVistaCiclo();
}

/* ============ RETRABAJO: cuenta la pieza y mide el tiempo que se tarda ============ */
// Se guarda como un evento "retrabajo" (la pieza) y una parada con el motivo RETRABAJO (el tiempo).
// Ese tiempo resta Rendimiento, no Disponibilidad (columna motivos_parada.afecta_a).
async function motivoIdPorCategoria(categoria){
  const { data } = await sb.from('motivos_parada').select('id').eq('categoria', categoria).limit(1);
  return (data && data.length) ? data[0].id : null;
}

async function iniciarRetrabajo(){
  const base = {
    estacion_id: state.estacion.id,
    empleado_id: state.turno.empleado_id,
    turno_id: state.turno.turno_id,
    sku_raiz: state.turno.sku_raiz,
    proceso_id: state.estacion.proceso_id,
    ot_numero: state.turno.ot ? state.turno.ot.numero_ot : null
  };
  const { error } = await sb.from('eventos_produccion').insert({ ...base, tipo_evento: 'retrabajo', cantidad_pza: 1 });
  if(error){ toast('Error: ' + error.message); return; }
  state.retrabajosTurno++;
  const stat = document.getElementById('stat-retrabajos');
  if(stat) stat.textContent = state.retrabajosTurno;

  const motivoId = await motivoIdPorCategoria('RETRABAJO');
  if(!motivoId){ toast('Retrabajo registrado (falta el motivo RETRABAJO para medir el tiempo)'); return; }
  const { data, error: e2 } = await sb.from('eventos_produccion')
    .insert({ ...base, tipo_evento: 'parada_inicio', motivo_parada_id: motivoId }).select('id').single();
  if(e2){ toast('Retrabajo registrado, pero no se pudo iniciar el cronómetro: ' + e2.message); return; }
  state.paradaActiva = { id: data.id, motivo_id: motivoId, categoria: 'RETRABAJO', ts_inicio: Date.now() };
  toast('Retrabajo registrado: cronómetro en marcha');
  pintarVistaCiclo();
}

/* ============ PARADA: arranca al instante, el motivo se asigna después ============ */
async function iniciarParada(){
  const { data, error } = await sb.from('eventos_produccion').insert({
    estacion_id: state.estacion.id,
    empleado_id: state.turno.empleado_id,
    turno_id: state.turno.turno_id,
    sku_raiz: state.turno.sku_raiz,
    proceso_id: state.estacion.proceso_id,
    tipo_evento: 'parada_inicio',
    motivo_parada_id: null,
    ot_numero: state.turno.ot ? state.turno.ot.numero_ot : null
  }).select('id').single();
  if(error){ toast('Error: ' + error.message); return; }

  state.paradaActiva = { id: data.id, motivo_id: null, categoria: null, ts_inicio: Date.now() };
  pintarVistaCiclo();
}

async function asignarMotivoParada(motivo_id, categoria, comentario){
  const { error } = await sb.from('eventos_produccion')
    .update({ motivo_parada_id: motivo_id, comentario })
    .eq('id', state.paradaActiva.id);
  if(error){ toast('Error: ' + error.message); return; }
  state.paradaActiva.motivo_id = motivo_id;
  state.paradaActiva.categoria = categoria;
  pintarVistaCiclo();
}

async function renderMotivosParada(cont){
  const { data: motivos, error } = await sb.from('motivos_parada')
    .select('id, categoria, subtipo, requiere_comentario')
    .neq('categoria', 'CAMBIO DE PIEZA')
    .neq('categoria', 'RETRABAJO')    // el retrabajo tiene su propio botón (con cronómetro)
    .order('id');
  if(error){ cont.innerHTML = `<p style="color:var(--rojo)">Error: ${error.message}</p>`; return; }

  cont.innerHTML += `
    <div class="grid-motivos" style="margin-top:14px;">
      ${motivos.map(m => `<button data-id="${escHtml(m.id)}" data-req="${m.requiere_comentario}" data-cat="${escHtml(m.categoria)}">${escHtml(m.categoria)}</button>`).join('')}
    </div>
    <button class="btn btn-outline" id="btn-reanudar-sin-motivo" style="margin-top:16px;width:100%;">Reanudar sin motivo (parada accidental)</button>
  `;

  document.getElementById('btn-reanudar-sin-motivo').onclick = reanudarProduccion;

  cont.querySelectorAll('.grid-motivos button').forEach(b => {
    b.onclick = async () => {
      let comentario = null;
      if(b.dataset.req === 'true'){
        comentario = prompt('Añade un comentario para: ' + b.dataset.cat) || null;
      }
      await asignarMotivoParada(parseInt(b.dataset.id), b.dataset.cat, comentario);
    };
  });
}

async function reanudarProduccion(){
  const { error } = await sb.from('eventos_produccion').insert({
    estacion_id: state.estacion.id,
    empleado_id: state.turno.empleado_id,
    turno_id: state.turno.turno_id,
    sku_raiz: state.turno.sku_raiz,
    proceso_id: state.estacion.proceso_id,
    tipo_evento: 'parada_fin',
    motivo_parada_id: state.paradaActiva.motivo_id
  });
  if(error){ toast('Error: ' + error.message); return; }
  if(state.cicloActivo){
    const duracionMs = Date.now() - state.paradaActiva.ts_inicio;
    state.cicloTiempoPausadoMs = (state.cicloTiempoPausadoMs || 0) + duracionMs;
  }
  state.paradaActiva = null;
  pintarVistaCiclo();
}

function errorBox(error){
  return `<div class="setup-wrap"><div class="card setup-card">
    <h2 style="color:var(--rojo)">Error de conexión</h2>
    <p style="font-size:14px;color:var(--ink-suave);line-height:1.5;">${error.message}</p>
  </div></div>`;
}

molynAuth(sb, ['planta','direccion']).then(init);
