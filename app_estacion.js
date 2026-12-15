const escHtml = t => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/* ============ CONFIG SUPABASE ============ */
const SUPABASE_URL = 'https://tnwdjqihhvozairamrua.supabase.co';
const SUPABASE_KEY = 'sb_publishable_sCusV0l70pEQLXYnL4kCSA_wPwk8GJO';
const sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

const app = document.getElementById('app');
let estacion = JSON.parse(localStorage.getItem('dashboard_estacion') || 'null');

let tiempoPorSkuProceso = {};   // `${sku_raiz}|${proceso_id}` -> tiempo_min
let motivosPorId = {};          // id -> categoria
let motivosAfecta = {};         // id -> 'disponibilidad' | 'rendimiento'
// Mientras la columna motivos_parada.afecta_a no exista, CAMBIO DE PIEZA y RETRABAJO restan Rendimiento y el resto Disponibilidad
const MOTIVOS_RENDIMIENTO_POR_DEFECTO = ['CAMBIO DE PIEZA', 'RETRABAJO'];
const afectaRend = id => motivosAfecta[id] === 'rendimiento';
let descripcionPorSku = {};     // sku_raiz -> descripcion
let setupStdSeg = {};           // proceso_id -> segundos de setup estándar (null = sin definir)
let procesoEstacion = null;     // proceso de esta estación
let pausaPorTipo = {};          // turno_tipo_id -> minutos de parada programada (comida)
let nominalPorTipo = {};        // turno_tipo_id -> minutos de duración del turno
let empleadoNombre = {};        // empleado_id -> nombre
let descArtCache = {};          // sku -> descripción
let colaCache = { t: 0, empleado: null, filas: [] };
let siguienteTrabajo = null;
const LIMITE_INACTIVIDAD_MIN = 180;   // un turno sin ningún evento durante 3 h se cierra solo
const MARGEN_CIERRE_MIN = 15;         // ... 15 min después de su último evento
let cargaCatalogosHecha = false;
let metasConfig = { disponibilidad: 90, rendimiento: 85, retrabajo: 2, calidad: 99, oee: 75.7 }; // valores por defecto si falla la carga

/* La política de contenido no admite onclick= en el HTML: se delega aquí. */
document.addEventListener('click', e => { if(e.target.closest && e.target.closest('[data-cambiar-estacion]')) cambiarEstacion(); });

/* ============ ARRANQUE ============ */
// Olvida la estación guardada en este monitor y vuelve a la pantalla de elegir (por si se eligió mal).
function cambiarEstacion(){
  if(!confirm('¿Cambiar la estación que muestra este monitor?')) return;
  try{ localStorage.removeItem('dashboard_estacion'); }catch(e){}
  location.href = location.pathname;
}

async function init(){
  // Cuenta de dispositivo: estación fijada por la cuenta
  const disp = window.molynDispositivo;
  if(disp){
    const { data: e } = await sb.from('estaciones').select('id, codigo').eq('id', disp.estacion_id).maybeSingle();
    if(!e){ document.body.insertAdjacentHTML('beforeend', '<div style="padding:24px;">Esta cuenta está ligada a una estación que ya no existe. Avisa a Dirección.</div>'); return; }
    estacion = { id: e.id, codigo: e.codigo };
    try{ localStorage.setItem('dashboard_estacion', JSON.stringify(estacion)); }catch(err){}
    history.replaceState(null, '', location.pathname);
    await cargarCatalogos();
    renderHeaderYLoop();
    return;
  }
  // También se puede forzar abriendo la dirección con ?cambiar
  if(new URLSearchParams(location.search).has('cambiar')){
    try{ localStorage.removeItem('dashboard_estacion'); }catch(e){}
    estacion = null;
  }
  // Configuración automática al abrir la dirección de un QR: ...?est=CODIGO
  const estQr = new URLSearchParams(location.search).get('est');
  if(estQr){
    const { data: todas } = await sb.from('estaciones').select('id, codigo').eq('activa', true);
    const hallada = (todas || []).find(e => String(e.codigo).toLowerCase() === estQr.trim().toLowerCase());
    if(hallada){
      estacion = { id: hallada.id, codigo: hallada.codigo };
      try{ localStorage.setItem('dashboard_estacion', JSON.stringify(estacion)); }catch(e){}
      history.replaceState(null, '', location.pathname);
    } else {
      estacion = null;
    }
  }
  if(!estacion){
    await renderSetup();
  } else {
    await cargarCatalogos();
    renderHeaderYLoop();
  }
}

async function cargarCatalogos(){
  if(cargaCatalogosHecha) return;
  let { data: tiposTurno, error: errTipos } = await sb.from('turnos_tipo')
    .select('id, hora_inicio_std, hora_fin_std, parada_programada_min');
  if(errTipos){   // la columna aún no existe: se trabaja sin descontar la comida
    ({ data: tiposTurno } = await sb.from('turnos_tipo').select('id, hora_inicio_std, hora_fin_std'));
  }
  (tiposTurno || []).forEach(t => {
    pausaPorTipo[t.id] = Number(t.parada_programada_min) || 0;
    if(t.hora_inicio_std && t.hora_fin_std){
      const [hi, mi] = String(t.hora_inicio_std).split(':').map(Number);
      const [hf, mf] = String(t.hora_fin_std).split(':').map(Number);
      nominalPorTipo[t.id] = (hf * 60 + mf) - (hi * 60 + mi);
    }
  });
  let { data: procs, error: errProcs } = await sb.from('procesos').select('id, setup_estandar_seg');
  if(errProcs) procs = [];   // la columna aún no existe: sin setup estándar
  (procs || []).forEach(p => {
    setupStdSeg[p.id] = (p.setup_estandar_seg === null || p.setup_estandar_seg === undefined) ? null : Number(p.setup_estandar_seg);
  });
  const [{ data: tiempos }, { data: motivosBrutos, error: errMotivos }, { data: metas }, { data: skus }] = await Promise.all([
    sb.from('tiempos_operacion').select('sku_raiz, seq, proceso_id, tiempo_min').order('seq'),
    sb.from('motivos_parada').select('id, categoria, afecta_a'),
    sb.from('metas').select('clave, valor'),
    sb.from('sku_raiz').select('sku_raiz, descripcion')
  ]);
  // nos quedamos con el tiempo de la fila de menor seq para cada combinación sku_raiz+proceso
  (tiempos || []).forEach(t => {
    const key = `${t.sku_raiz}|${t.proceso_id}`;
    if(!(key in tiempoPorSkuProceso)) tiempoPorSkuProceso[key] = t.tiempo_min;
  });
  let motivos = motivosBrutos;
  if(errMotivos){   // la columna afecta_a aún no existe
    ({ data: motivos } = await sb.from('motivos_parada').select('id, categoria'));
  }
  (motivos || []).forEach(m => {
    motivosPorId[m.id] = m.categoria;
    motivosAfecta[m.id] = m.afecta_a || (MOTIVOS_RENDIMIENTO_POR_DEFECTO.includes(m.categoria) ? 'rendimiento' : 'disponibilidad');
  });
  (metas || []).forEach(x => { metasConfig[x.clave] = x.valor; });
  (skus || []).forEach(s => { descripcionPorSku[s.sku_raiz] = s.descripcion; });
  cargaCatalogosHecha = true;
}

function nombreSku(sku){
  if(!sku) return '—';
  return descripcionPorSku[sku] || sku;
}

function htmlFichaOT(){
  const info = otInfoActual;
  if(!info) return '';
  return `
    <div class="ficha-ot">
      <div class="producto">${escHtml(info.descripcion || '(sin descripción)')}</div>
      <div class="detalle">
        OT <b>${escHtml(info.numero_ot)}</b> · SKU original <b>${escHtml(info.sku_original || '—')}</b><br>
        Color <b>${escHtml(info.color || '—')}</b> · Vence <b>${fmtFechaEs(info.fecha_vencimiento) || '—'}</b>
      </div>
    </div>`;
}

/* ============ INFO DE LA OT EN CURSO ============ */
const otInfoCache = {}; // numero_ot -> { numero_ot, descripcion, sku_original, codigo_programa, color, fecha_vencimiento }
let otInfoActual = null;

async function cargarInfoOT(numeroOt){
  if(!numeroOt){
    otInfoActual = null;
    return;
  }
  if(otInfoCache[numeroOt]){
    otInfoActual = otInfoCache[numeroOt];
    return;
  }
  const { data: orden } = await sb.from('ordenes')
    .select('numero_ot, producto_final, producto_linea, codigo_programa, color, fecha_vencimiento')
    .eq('numero_ot', numeroOt)
    .maybeSingle();
  if(!orden){
    otInfoActual = null;
    return;
  }
  const codigoSku = orden.producto_linea || orden.producto_final;
  let descripcion = null;
  if(codigoSku){
    const { data: desc } = await sb.from('descripcion_articulos').select('descripcion').eq('sku', codigoSku).maybeSingle();
    descripcion = desc ? desc.descripcion : null;
  }
  const info = {
    numero_ot: orden.numero_ot,
    descripcion,
    sku_original: codigoSku,
    codigo_programa: orden.codigo_programa,
    color: orden.color,
    fecha_vencimiento: orden.fecha_vencimiento
  };
  otInfoCache[numeroOt] = info;
  otInfoActual = info;
}


async function cargarNombreEmpleado(id){
  if(!id || id in empleadoNombre) return;
  const { data } = await sb.from('empleados').select('nombre').eq('id', id).maybeSingle();
  empleadoNombre[id] = data ? data.nombre : null;
}

/* ============ SIGUIENTE TRABAJO EN COLA (del plan activo) ============ */
async function cargarSiguiente(empleadoId, otEnCurso){
  siguienteTrabajo = null;
  if(!empleadoId) return;
  if(colaCache.empleado !== empleadoId || Date.now() - colaCache.t > 30000){
    let filas = [];
    const { data: plan } = await sb.from('plan_diario').select('id').eq('activo', true).maybeSingle();
    if(plan){
      const { data } = await sb.from('asignaciones')
        .select('numero_ot, sku, cantidad, hora_inicio, hora_fin, fecha_vencimiento')
        .eq('plan_id', plan.id).eq('empleado_id', empleadoId).eq('estado', 'planificado')
        .gt('hora_fin', new Date().toISOString())
        .order('hora_inicio', { ascending: true }).limit(12);
      filas = data || [];
    }
    colaCache = { t: Date.now(), empleado: empleadoId, filas };
  }
  // si ahora se está produciendo una OT, el siguiente trabajo es el primero que sea otra OT
  const f = colaCache.filas.find(x => !otEnCurso || x.numero_ot !== otEnCurso);
  if(!f) return;
  if(f.sku && !(f.sku in descArtCache)){
    const { data } = await sb.from('descripcion_articulos').select('descripcion').eq('sku', f.sku).maybeSingle();
    descArtCache[f.sku] = data ? data.descripcion : null;
  }
  siguienteTrabajo = { ...f, descripcion: f.sku ? descArtCache[f.sku] : null };
}

function htmlSiguiente(){
  const s = siguienteTrabajo;
  if(!s) return `<div class="siguiente"><div class="tit">Siguiente trabajo en cola</div><div>Sin más trabajos planificados</div></div>`;
  const hora = s.hora_inicio ? new Date(s.hora_inicio).toLocaleString('es-ES', { weekday:'short', day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit' }) : '—';
  const cant = s.cantidad !== null && s.cantidad !== undefined ? `${Math.round(Number(s.cantidad))} uds` : '';
  return `
    <div class="siguiente">
      <div class="tit">Siguiente trabajo en cola</div>
      <div class="desc">${s.descripcion || s.sku || '(sin descripción)'}</div>
      <div>OT <b>${s.numero_ot}</b> · ${cant} · Vence <b>${fmtFechaEs(s.fecha_vencimiento) || '—'}</b><br>Previsto: ${hora}</div>
    </div>`;
}

/* ============ SETUP (una vez por monitor) ============ */
async function renderSetup(){
  const { data: estaciones, error } = await sb.from('estaciones')
    .select('id, codigo, seccion, proceso_id, procesos(nombre)')
    .eq('activa', true).order('codigo');
  if(error){ app.innerHTML = `<div class="setup-wrap"><div class="setup-card">Error: ${error.message}</div></div>`; return; }

  app.innerHTML = `
    <div class="setup-wrap">
      <div class="setup-card">
        <h2>Configurar este monitor</h2>
        <p style="font-size:13px;color:var(--ink-suave);line-height:1.5;">Elige la estación que muestra este monitor. Solo se pregunta una vez.</p>
        <select id="sel-estacion">
          ${estaciones.map(e => `<option value="${e.id}" data-codigo="${escHtml(e.codigo)}">${escHtml(e.codigo)} — ${escHtml(e.procesos?.nombre || '')}</option>`).join('')}
        </select>
        <button id="btn-confirmar">Confirmar</button>
        <button type="button" class="btn-qr" id="btn-escanear"><svg viewBox="0 0 24 24"><path d="M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3"/><path d="M7 12h10"/></svg> Escanear QR de la estación</button>
        <div class="qr-caja" id="qr-caja"></div>
        <div class="vinculo" id="vinculo" style="display:none;">
          <div class="vinculo-tit">O vincúlalo desde la tablet</div>
          <div class="vinculo-img" id="vinculo-img"></div>
          <p>En la tablet del operario pulsa «Vincular monitor» (o la cámara de «Escanear cupón») y apunta a este QR. El monitor se configurará solo con la estación de esa tablet.</p>
        </div>
      </div>
    </div>
  `;
  iniciarVinculo(estaciones);
  document.getElementById('btn-escanear').onclick = () => {
    window.molynQR.escanear(document.getElementById('qr-caja'), (codigo, estado) => {
      const e = estaciones.find(x => String(x.codigo).toLowerCase() === codigo.toLowerCase());
      if(!e){ estado.className = 'qr-estado mal'; estado.textContent = 'QR no reconocido: ' + codigo; return true; }
      estado.className = 'qr-estado ok'; estado.textContent = 'Estación ' + e.codigo;
      estacion = { id: e.id, codigo: e.codigo };
      localStorage.setItem('dashboard_estacion', JSON.stringify(estacion));
      setTimeout(init, 400);
      return false;
    });
  };
  document.getElementById('btn-confirmar').onclick = () => {
    const sel = document.getElementById('sel-estacion');
    estacion = { id: parseInt(sel.value), codigo: sel.selectedOptions[0].dataset.codigo };
    localStorage.setItem('dashboard_estacion', JSON.stringify(estacion));
    init();
  };
}

/* Vínculo con la tablet: este monitor crea un código, lo muestra como QR y espera a que una tablet le asigne su estación. */
let vinculoTimer = null;
async function iniciarVinculo(estaciones){
  clearInterval(vinculoTimer);
  const alfabeto = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const buf = new Uint8Array(10); crypto.getRandomValues(buf);
  const codigo = Array.from(buf, b => alfabeto[b % alfabeto.length]).join('');
  const { error } = await sb.from('emparejamientos').insert({ codigo });
  if(error) return;   // la tabla aún no existe (sql/04_vincular_monitor.sql): solo quedan la lista y el escáner
  const url = new URL('tablet_operador.html', location.href).href.split('?')[0].split('#')[0] + '?vincular=' + codigo;
  const q = qrcode(0, 'M'); q.addData(url); q.make();
  const caja = document.getElementById('vinculo'), img = document.getElementById('vinculo-img');
  if(!caja) return;
  img.innerHTML = q.createSvgTag({ scalable:true, cellSize:4, margin:2 });
  caja.style.display = 'block';
  vinculoTimer = setInterval(async () => {
    if(!document.getElementById('vinculo')){ clearInterval(vinculoTimer); sb.from('emparejamientos').delete().eq('codigo', codigo); return; }
    const { data } = await sb.from('emparejamientos').select('estacion_codigo').eq('codigo', codigo).maybeSingle();
    if(!data || !data.estacion_codigo) return;
    const e = estaciones.find(x => String(x.codigo).toLowerCase() === String(data.estacion_codigo).toLowerCase());
    clearInterval(vinculoTimer);
    await sb.from('emparejamientos').delete().eq('codigo', codigo);
    if(!e) return;
    estacion = { id: e.id, codigo: e.codigo };
    try{ localStorage.setItem('dashboard_estacion', JSON.stringify(estacion)); }catch(_){}
    init();
  }, 2000);
}

/* ============ ESTRUCTURA PRINCIPAL ============ */
/* QR en pantalla: la tablet del operario lo escanea (Configurar esta tablet → Escanear QR) y queda fijada a esta estación. */
function mostrarQrTablet(){
  const url = new URL('tablet_operador.html', location.href).href.split('?')[0].split('#')[0] + '?est=' + encodeURIComponent(estacion.codigo);
  const q = qrcode(0, 'M'); q.addData(url); q.make();
  const ov = document.createElement('div');
  ov.className = 'qr-overlay';
  ov.innerHTML = `<div class="qr-modal">
      <div class="qr-modal-tit">${escHtml(estacion.codigo)}</div>
      <div class="qr-modal-img">${q.createSvgTag({ scalable:true, cellSize:4, margin:2 })}</div>
      <p>Escanea este QR con la tablet del operario para abrir aquí su panel.</p>
      <button type="button" class="qr-modal-cerrar">Cerrar</button>
    </div>`;
  ov.onclick = e => { if(e.target === ov || e.target.classList.contains('qr-modal-cerrar')) ov.remove(); };
  document.body.appendChild(ov);
}

function renderHeaderYLoop(){
  app.innerHTML = `
    <header>
      <div class="estacion" id="titulo-estacion">${escHtml(estacion.codigo)}</div>
      <div class="acciones">
        <div class="fecha" id="fecha">-</div>
        <button class="btn-cambiar" id="btn-qr-tablet"${window.molynDispositivo ? ' hidden style="display:none"' : ''} type="button">QR para la tablet</button>
        <button class="btn-cambiar" id="btn-cambiar-estacion"${window.molynDispositivo ? ' hidden style="display:none"' : ''} type="button">Cambiar estación</button>
      </div>
    </header>
    <main id="main-contenido">
      <div class="panel"><div class="sin-turno"><div class="titulo">Cargando...</div></div></div>
    </main>
  `;
  document.getElementById('btn-cambiar-estacion').onclick = cambiarEstacion;
  document.getElementById('btn-qr-tablet').onclick = mostrarQrTablet;
  actualizarFecha();
  setInterval(actualizarFecha, 1000);
  cargarYPintar();
  setInterval(cargarYPintar, 4000);
}

function actualizarFecha(){
  const el = document.getElementById('fecha');
  if(el) el.textContent = new Date().toLocaleString('es-ES', { day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit', second:'2-digit' });
}

/* ============ CARGA Y CÁLCULO DE MÉTRICAS ============ */
async function cargarYPintar(){
  await cargarCatalogos();

  const { data: turnos } = await sb.from('turnos')
    .select('id, hora_inicio, empleado_id, turno_tipo_id')
    .eq('estacion_id', estacion.id)
    .is('hora_fin', null)
    .order('hora_inicio', { ascending: false })
    .limit(1);

  const main = document.getElementById('main-contenido');
  if(procesoEstacion === null){
    const { data: est } = await sb.from('estaciones').select('proceso_id').eq('id', estacion.id).maybeSingle();
    procesoEstacion = est ? est.proceso_id : 0;
  }
  const tituloEl = document.getElementById('titulo-estacion');
  if(!turnos || !turnos.length){
    if(tituloEl) tituloEl.textContent = estacion.codigo;
    main.innerHTML = `<div class="panel" style="grid-column: 1 / -1;"><div class="sin-turno">
      <div class="titulo">SIN TURNO ACTIVO</div>
      <div class="sub">Esta estación no tiene ningún turno abierto ahora mismo</div>
      <button class="btn-cambiar" type="button" data-cambiar-estacion${window.molynDispositivo ? ' hidden style="display:none"' : ''}>¿Estación equivocada? Cambiar</button>
    </div></div>`;
    return;
  }

  const turno = turnos[0];
  await cargarNombreEmpleado(turno.empleado_id);
  if(tituloEl){
    const nom = empleadoNombre[turno.empleado_id];
    tituloEl.textContent = nom ? `${estacion.codigo} - ${nom}` : estacion.codigo;
  }
  const { data: eventos } = await sb.from('eventos_produccion')
    .select('tipo_evento, motivo_parada_id, sku_raiz, proceso_id, cantidad_pza, ts, ot_numero')
    .eq('turno_id', turno.id)
    .order('ts', { ascending: true });

  // turno abandonado: más de 3 h sin ningún evento -> se cierra 15 min después del último evento (o del inicio)
  const evs = eventos || [];
  const refMs = evs.length ? new Date(evs[evs.length - 1].ts).getTime() : new Date(turno.hora_inicio).getTime();
  if(Date.now() - refMs > LIMITE_INACTIVIDAD_MIN * 60000){
    const { error: errCierre } = await sb.from('turnos')
      .update({ hora_fin: new Date(refMs + MARGEN_CIERRE_MIN * 60000).toISOString() })
      .eq('id', turno.id).is('hora_fin', null);
    if(!errCierre){
      if(tituloEl) tituloEl.textContent = estacion.codigo;
      main.innerHTML = `<div class="panel" style="grid-column: 1 / -1;"><div class="sin-turno">
        <div class="titulo">SIN TURNO ACTIVO</div>
        <div class="sub">El turno anterior se cerró solo por llevar más de 3 horas sin actividad</div>
        <button class="btn-cambiar" type="button" data-cambiar-estacion${window.molynDispositivo ? ' hidden style="display:none"' : ''}>¿Estación equivocada? Cambiar</button>
      </div></div>`;
      return;
    }
  }

  const m = calcularMetricas(turno, eventos || []);
  await cargarInfoOT(m.otEnCurso || m.ultimaOt);
  await cargarSiguiente(turno.empleado_id, m.otEnCurso);
  pintarDashboard(m);
}

function calcularMetricas(turno, eventos){
  const turnoInicio = new Date(turno.hora_inicio).getTime();
  const ahora = Date.now();
  // la parada programada (comida) no cuenta como tiempo de turno efectivo; mientras el turno
  // sigue abierto se descuenta de forma proporcional a lo transcurrido (al cerrar, entera)
  const tiempoBrutoMin = (ahora - turnoInicio) / 60000;
  const pausaProg = pausaPorTipo[turno.turno_tipo_id] || 0;
  const nominalMin = nominalPorTipo[turno.turno_tipo_id] || 510;
  const tiempoTurnoMin = Math.max(tiempoBrutoMin - pausaProg * Math.min(1, tiempoBrutoMin / nominalMin), 0);

  let cicloAbiertoTs = null;
  let cicloAbiertoSkuProceso = null;
  let cicloAbiertoSkuRaiz = null;
  let cicloAbiertoOtNumero = null;
  let ultimaOtNumero = null;
  let paradaAbierta = null; // { motivoId, ts }
  let tiempoParadaMin = 0;          // paradas que restan Disponibilidad
  let tiempoParadaTotalMin = 0;     // todas las paradas (sirven para el objetivo)
  let tiempoRendMin = 0;            // paradas que restan Rendimiento (cambio de pieza, retrabajo)
  let tiempoRetrabajoRealMin = 0;   // tiempo realmente perdido en retrabajo
  const clasificarParada = (motivoId, cat, dur) => {
    tiempoParadaTotalMin += dur;
    if(afectaRend(motivoId)) tiempoRendMin += dur; else tiempoParadaMin += dur;
    if(cat === 'RETRABAJO') tiempoRetrabajoRealMin += dur;
  };
  const paradasPorCategoria = {}; // categoria -> { minutos, veces }
  let piezasBuenas = 0;
  let retrabajos = 0;
  const stdSegProc = setupStdSeg[procesoEstacion];
  const stdMin = (stdSegProc === null || stdSegProc === undefined) ? null : stdSegProc / 60;
  let setupRealMin = 0;         // minutos reales de paradas de CAMBIO DE PIEZA
  let setupAcreditadoMin = 0;   // la parte de esas paradas que entra en el estándar (se descuenta del objetivo)
  let tiempoTeoricoMin = 0;
  let ultimoSkuProceso = null;

  // seguimiento de cambios de referencia (setup): se detecta comparando la referencia
  // del ciclo_inicio con la referencia anterior, no con un evento "setup" aparte
  let refAnterior = null;              // última referencia que estuvo en producción
  let ultimaParadaCambioPieza = null;  // { minutos } de la última parada CAMBIO DE PIEZA ya cerrada, pendiente de asociar
  const cambiosReales = [];            // { skuAnterior, skuNuevo, minutos }

  for(const e of eventos){
    const ts = new Date(e.ts).getTime();
    if(e.tipo_evento === 'ciclo_inicio'){
      cicloAbiertoTs = ts;
      cicloAbiertoSkuProceso = `${e.sku_raiz}|${e.proceso_id}`;
      cicloAbiertoSkuRaiz = e.sku_raiz;
      cicloAbiertoOtNumero = e.ot_numero || null;
      if(cicloAbiertoOtNumero) ultimaOtNumero = cicloAbiertoOtNumero;
      const esCambioReal = refAnterior !== null && e.sku_raiz !== null && e.sku_raiz !== refAnterior;
      if(esCambioReal){
        const minutos = ultimaParadaCambioPieza ? ultimaParadaCambioPieza.minutos : null;
        cambiosReales.push({ skuAnterior: refAnterior, skuNuevo: e.sku_raiz, minutos });
        ultimaParadaCambioPieza = null; // ya consumida
      }
      refAnterior = e.sku_raiz;
    }
    if(e.tipo_evento === 'ciclo_fin'){
      cicloAbiertoTs = null;
      cicloAbiertoSkuProceso = null;
      cicloAbiertoSkuRaiz = null;
      cicloAbiertoOtNumero = null;
      piezasBuenas += (e.cantidad_pza || 1);
      const key = `${e.sku_raiz}|${e.proceso_id}`;
      const tMin = tiempoPorSkuProceso[key];
      if(tMin) tiempoTeoricoMin += tMin;
      ultimoSkuProceso = key;
    }
    if(e.tipo_evento === 'retrabajo'){
      const nRetr = (e.cantidad_pza || 1);
      retrabajos += nRetr;
    }
    if(e.tipo_evento === 'parada_inicio'){
      paradaAbierta = { motivoId: e.motivo_parada_id, ts };
      ultimoSkuProceso = `${e.sku_raiz}|${e.proceso_id}`;
    }
    if(e.tipo_evento === 'parada_fin' && paradaAbierta){
      const dur = (ts - paradaAbierta.ts) / 60000;
      const cat = motivosPorId[paradaAbierta.motivoId] || 'DESCONOCIDO';
      clasificarParada(paradaAbierta.motivoId, cat, dur);
      if(!paradasPorCategoria[cat]) paradasPorCategoria[cat] = { minutos:0, veces:0 };
      paradasPorCategoria[cat].minutos += dur;
      paradasPorCategoria[cat].veces += 1;
      if(cat.toUpperCase().includes('CAMBIO DE PIEZA')){
        ultimaParadaCambioPieza = { minutos: dur };
        setupRealMin += dur;
        if(stdMin !== null) setupAcreditadoMin += Math.min(stdMin, dur);
      }
      paradaAbierta = null;
    }
  }

  // si la parada sigue abierta ahora mismo, sumamos el tiempo transcurrido hasta este instante
  let paradaAbiertaInfo = null;
  if(paradaAbierta){
    const durAbierta = (ahora - paradaAbierta.ts) / 60000;
    const cat = motivosPorId[paradaAbierta.motivoId] || 'DESCONOCIDO';
    clasificarParada(paradaAbierta.motivoId, cat, durAbierta);
    paradaAbiertaInfo = { categoria: cat, ts: paradaAbierta.ts };
    if(cat.toUpperCase().includes('CAMBIO DE PIEZA')){
      setupRealMin += durAbierta;
      if(stdMin !== null) setupAcreditadoMin += Math.min(stdMin, durAbierta);
    }
  }

  const tiempoDisponibleMin = Math.max(tiempoTurnoMin - tiempoParadaMin, 0.0001);
  const dispPct = Math.min((tiempoDisponibleMin / Math.max(tiempoTurnoMin, 0.0001)) * 100, 100);
  const rendPct = Math.min((tiempoTeoricoMin / tiempoDisponibleMin) * 100, 999);
  const totalPiezasCalidad = piezasBuenas;   // piezas terminadas; los retrabajos son un subconjunto de ellas

  // calidad: distinguimos si hay datos reales, si hay una pieza en curso sin terminar,
  // o si todavía no hay ninguna actividad
  let calidadEstado, calidadPct;
  if(totalPiezasCalidad > 0){
    calidadEstado = 'validada';
    calidadPct = Math.max(0, (piezasBuenas - retrabajos) / totalPiezasCalidad) * 100;
  } else if(cicloAbiertoTs){
    calidadEstado = 'pendiente';
    calidadPct = null;
  } else {
    calidadEstado = 'sin_datos';
    calidadPct = null;
  }
  const retrabajoPct = totalPiezasCalidad > 0 ? (retrabajos / totalPiezasCalidad) * 100 : 0;
  const calidadParaOee = calidadPct !== null ? calidadPct : 100;
  const oeePct = (dispPct * rendPct * calidadParaOee) / 10000;

  // tiempo base de la última referencia trabajada; en la primera pieza del turno (aún sin ninguna
  // terminada) se usa la de la pieza en curso, para que el objetivo salga "0 de 0" y no "0 de —"
  const skuRefObjetivo = ultimoSkuProceso || cicloAbiertoSkuProceso;
  const tiempoMinUltimaRef = skuRefObjetivo ? tiempoPorSkuProceso[skuRefObjetivo] : null;
  const tiempoBaseActual = cicloAbiertoTs && cicloAbiertoSkuProceso
    ? (tiempoPorSkuProceso[cicloAbiertoSkuProceso] || null)
    : null;
  // Objetivo: piezas completas que caben en el tiempo disponible. Con setup estándar definido, el
  // tiempo de cambio que pase del estándar no se descuenta, así que se nota como retraso.
  const tiempoObjetivoMin = stdMin === null
    ? Math.max(tiempoTurnoMin - tiempoParadaTotalMin, 0.0001)
    : Math.max(tiempoTurnoMin - (tiempoParadaTotalMin - setupRealMin) - setupAcreditadoMin, 0);
  const objetivoHastaAhora = tiempoMinUltimaRef ? Math.floor(tiempoObjetivoMin / tiempoMinUltimaRef) : null;
  const metaPct = (objetivoHastaAhora && objetivoHastaAhora > 0) ? (piezasBuenas / objetivoHastaAhora) * 100 : null;

  const mayoresParadas = Object.entries(paradasPorCategoria)
    .sort((a,b) => b[1].minutos - a[1].minutos)
    .slice(0, 3)
    .map(([cat, d]) => ({ categoria: cat, minutos: d.minutos, veces: d.veces }));

  // resumen de setup: solo cambios reales de modelo/referencia
  const cantidadSetup = cambiosReales.length;
  const tiempoTotalSetupMin = cambiosReales.reduce((acc, s) => acc + (s.minutos || 0), 0);
  const ultimoSetup = cantidadSetup ? cambiosReales[cantidadSetup - 1] : null;

  return {
    cicloAbiertoTs, paradaAbiertaInfo, piezasBuenas, retrabajos, tiempoRetrabajoMin: tiempoRetrabajoRealMin,
    dispPct, rendPct, calidadPct, calidadEstado, retrabajoPct, oeePct,
    objetivoHastaAhora, metaPct, cantidadSetup, tiempoTotalSetupMin, ultimoSetup,
    mayoresParadas, tiempoBaseActual, referenciaEnCurso: cicloAbiertoSkuRaiz, ultimaReferencia: refAnterior,
    otEnCurso: cicloAbiertoOtNumero, ultimaOt: ultimaOtNumero
  };
}

/* ============ PINTADO ============ */
let cronInterval = null;

function fmtCron(mins){
  const totalSeg = Math.floor(mins * 60);
  const m = Math.floor(totalSeg/60).toString().padStart(2,'0');
  const s = (totalSeg%60).toString().padStart(2,'0');
  return `${m}:${s}`;
}

function fmtMinutos(min){
  if(!min || min < 0.5) return '0 min';
  if(min < 60) return `${Math.round(min)} min`;
  return `${Math.floor(min / 60)} h ${String(Math.round(min % 60)).padStart(2, '0')} min`;
}

function fmtFechaEs(fechaIso){
  if(!fechaIso) return null;
  const partes = String(fechaIso).slice(0, 10).split('-');
  if(partes.length !== 3) return fechaIso;
  const [anio, mes, dia] = partes;
  return `${dia}/${mes}/${anio}`;
}

function claseKpi(valor, metaMin){
  if(valor >= metaMin) return 'ok';
  if(valor >= metaMin * 0.85) return 'warn';
  return 'bad';
}

function pintarCalidadKpi(m){
  if(m.calidadEstado === 'validada'){
    const clase = dispClase(m.calidadPct, metasConfig.calidad);
    const sub = m.retrabajos > 0
      ? `Defectos registrados: ${m.retrabajos}`
      : `Defectos registrados: 0`;
    return `
      <div class="kpi ${clase}">
        <div class="fila"><span class="label">${chip('check','Calidad validada')}</span><span class="meta">meta ${metasConfig.calidad}%</span></div>
        <div class="valor">${m.calidadPct.toFixed(1)}%</div>
        <div class="sub">${sub}</div>
      </div>`;
  }
  if(m.calidadEstado === 'pendiente'){
    return `
      <div class="kpi info">
        <div class="fila"><span class="label">${chip('check','Calidad')}</span></div>
        <div class="valor" style="font-size:20px;">Control pendiente</div>
        <div class="sub">Aún no hay ninguna pieza terminada este turno</div>
      </div>`;
  }
  return `
    <div class="kpi info">
      <div class="fila"><span class="label">${chip('check','Calidad')}</span></div>
      <div class="valor" style="font-size:20px;">Sin datos suficientes</div>
      <div class="sub">Sin producción registrada en este turno</div>
    </div>`;
}

function pintarSetupKpi(m){
  if(m.cantidadSetup === 0){
    return `
      <div class="kpi full info">
        <div class="fila"><span class="label">${chip('swap','Cambios de referencia')}</span></div>
        <div class="valor" style="font-size:18px;color:var(--ink-suave);">Sin cambios de modelo en este turno</div>
      </div>`;
  }
  const u = m.ultimoSetup;
  const stdSegSetup = setupStdSeg[procesoEstacion];
  const tiempoEstandar = (stdSegSetup !== null && stdSegSetup !== undefined) ? stdSegSetup / 60 : (metasConfig.tiempo_setup_cambio || null);
  let lineaEstandar = '';
  if(u.minutos !== null){
    if(tiempoEstandar){
      const diff = u.minutos - tiempoEstandar;
      const signo = diff > 0 ? '+' : '';
      lineaEstandar = `Estándar: ${fmtCron(tiempoEstandar)} · Real: ${fmtCron(u.minutos)} (${signo}${fmtCron(Math.abs(diff))})`;
    } else {
      lineaEstandar = `Tiempo real del último cambio: ${fmtCron(u.minutos)} (sin estándar definido)`;
    }
  }
  return `
    <div class="kpi full info" style="flex-direction:row; align-items:center; gap:36px;">
      <div>
        <div class="fila"><span class="label">${chip('swap','Cambios de referencia')}</span></div>
        <div class="valor" style="font-size:38px;">${m.cantidadSetup}</div>
      </div>
      <div style="font-size:15px;color:var(--ink-suave);line-height:1.7;">
        Tiempo total de setup: <b style="color:var(--ink);">${fmtCron(m.tiempoTotalSetupMin)}</b><br>
        Último cambio: <b style="color:var(--ink);">${escHtml(nombreSku(u.skuAnterior))} → ${escHtml(nombreSku(u.skuNuevo))}</b><br>
        ${lineaEstandar}
      </div>
    </div>`;
}


const ICO = {
  gauge:'<svg viewBox="0 0 24 24"><path d="M12 14l4-4"/><path d="M3.3 17a9 9 0 1 1 17.4 0"/></svg>',
  bolt:'<svg viewBox="0 0 24 24"><path d="M13 2L4 14h7l-1 8 9-12h-7z"/></svg>',
  target:'<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/></svg>',
  box:'<svg viewBox="0 0 24 24"><path d="M21 8l-9-5-9 5v8l9 5 9-5z"/><path d="M3 8l9 5 9-5M12 13v8"/></svg>',
  clock:'<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  redo:'<svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/><path d="M3 21v-5h5"/></svg>',
  check:'<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M8 12.5l3 3 5-6"/></svg>',
  swap:'<svg viewBox="0 0 24 24"><path d="M7 4L3 8l4 4"/><path d="M3 8h14"/><path d="M17 20l4-4-4-4"/><path d="M21 16H7"/></svg>'
};
const chip = (n, t) => `<i class="chip">${ICO[n]}</i>${t}`;

function pintarDashboard(m){
  clearInterval(cronInterval);
  const main = document.getElementById('main-contenido');

  let estadoHtml;
  let cronTsRef = null;
  let cronClase = 'produccion';

  if(m.paradaAbiertaInfo){
    cronTsRef = m.paradaAbiertaInfo.ts;
    cronClase = 'parada';
    const refParada = otInfoActual ? htmlFichaOT() : (m.ultimaReferencia ? `<div class="referencia">${escHtml(nombreSku(m.ultimaReferencia))}</div>` : '');
    estadoHtml = `<div class="estado-box parada"><div class="titulo">${escHtml(m.paradaAbiertaInfo.categoria)}</div><div class="cron" id="cron-estado">00:00</div>${refParada}</div>`;
  } else if(m.cicloAbiertoTs){
    cronTsRef = m.cicloAbiertoTs;
    cronClase = 'produccion';
    const refProduccion = otInfoActual ? htmlFichaOT() : (m.referenciaEnCurso ? `<div class="referencia">${escHtml(nombreSku(m.referenciaEnCurso))}</div>` : '');
    estadoHtml = `<div class="estado-box produccion"><div class="titulo">EN PRODUCCIÓN</div><div class="cron" id="cron-estado">00:00</div>${refProduccion}${htmlSiguiente()}</div>`;
  } else {
    const refEspera = otInfoActual ? htmlFichaOT() : (m.ultimaReferencia ? `<div class="referencia">Última: ${escHtml(nombreSku(m.ultimaReferencia))}</div>` : '');
    estadoHtml = `<div class="estado-box espera"><div class="titulo">EN ESPERA</div>${refEspera}${htmlSiguiente()}</div>`;
  }

  main.innerHTML = `
    <div class="panel">
      ${estadoHtml}
      <div class="paradas-lista">
        <h3>Mayores paradas del turno</h3>
        ${m.mayoresParadas.length ? m.mayoresParadas.map(p => `
          <div class="parada-item">
            <div class="cat">${escHtml(p.categoria)}</div>
            <div class="datos"><b>${p.veces}x</b><br>${fmtCron(p.minutos)}</div>
          </div>
        `).join('') : `<div class="parada-item"><div class="cat" style="color:var(--ink-suave)">Sin paradas registradas</div></div>`}
      </div>
    </div>

    <div class="grid-kpi">
      <div class="kpi ${m.objetivoHastaAhora === null ? 'info' : claseKpi(m.piezasBuenas, m.objetivoHastaAhora)}">
        <div class="fila"><span class="label">${chip('box','Producido / Objetivo hasta ahora')}</span></div>
        <div class="valor">${m.piezasBuenas} de ${m.objetivoHastaAhora !== null ? m.objetivoHastaAhora : '—'}</div>
        <div class="barra"><i style="width:${m.objetivoHastaAhora ? Math.min(100, m.piezasBuenas / m.objetivoHastaAhora * 100) : 0}%"></i></div>
      </div>
      <div class="kpi info">
        <div class="fila"><span class="label">${chip('clock','Tiempo base')}</span></div>
        <div class="valor" style="font-size:30px;">${m.tiempoBaseActual ? fmtCron(m.tiempoBaseActual) + ' /pza' : '—'}</div>
      </div>
      <div class="kpi k-anillo ${dispClase(m.dispPct, metasConfig.disponibilidad)}">
        <div class="fila"><span class="label">${chip('gauge','Disponibilidad')}</span><span class="meta">meta ${metasConfig.disponibilidad}%</span></div>
        <div class="anillo" style="--p:${Math.max(0,Math.min(100,m.dispPct))};--m:${metasConfig.disponibilidad}"><span class="valor">${m.dispPct.toFixed(1)}%</span></div>
        <div class="delta">${m.dispPct >= metasConfig.disponibilidad ? '▲' : '▼'} ${Math.abs(m.dispPct - metasConfig.disponibilidad).toFixed(1)} pts ${m.dispPct >= metasConfig.disponibilidad ? 'sobre' : 'bajo'} meta ${metasConfig.disponibilidad}%</div>
      </div>
      <div class="kpi k-anillo ${dispClase(m.rendPct, metasConfig.rendimiento)}">
        <div class="fila"><span class="label">${chip('bolt','Rendimiento')}</span><span class="meta">meta ${metasConfig.rendimiento}%</span></div>
        <div class="anillo" style="--p:${Math.max(0,Math.min(100,m.rendPct))};--m:${metasConfig.rendimiento}"><span class="valor">${m.rendPct.toFixed(1)}%</span></div>
        <div class="delta">${m.rendPct >= metasConfig.rendimiento ? '▲' : '▼'} ${Math.abs(m.rendPct - metasConfig.rendimiento).toFixed(1)} pts ${m.rendPct >= metasConfig.rendimiento ? 'sobre' : 'bajo'} meta ${metasConfig.rendimiento}%</div>
      </div>
      <div class="kpi ${m.retrabajoPct <= metasConfig.retrabajo ? 'ok' : (m.retrabajoPct <= metasConfig.retrabajo * 2.5 ? 'warn' : 'bad')}">
        <div class="fila"><span class="label">${chip('redo','Retrabajo')}</span><span class="meta">meta ${metasConfig.retrabajo}%</span></div>
        <div class="valor">${m.retrabajos} uds</div>
        <div class="sub">Tiempo perdido: <b>${fmtMinutos(m.tiempoRetrabajoMin)}</b> · ${m.retrabajoPct.toFixed(1)}% de las piezas</div>
      </div>
      ${pintarCalidadKpi(m)}
      <div class="kpi k-anillo ${dispClase(m.oeePct, metasConfig.oee)}">
        <div class="fila"><span class="label">${chip('target','OEE')}</span><span class="meta">meta ${metasConfig.oee}%</span></div>
        <div class="anillo" style="--p:${Math.max(0,Math.min(100,m.oeePct))};--m:${metasConfig.oee}"><span class="valor">${m.oeePct.toFixed(1)}%</span></div>
        <div class="delta">${m.oeePct >= metasConfig.oee ? '▲' : '▼'} ${Math.abs(m.oeePct - metasConfig.oee).toFixed(1)} pts ${m.oeePct >= metasConfig.oee ? 'sobre' : 'bajo'} meta ${metasConfig.oee}%</div>
      </div>
      ${pintarSetupKpi(m)}
    </div>
  `;

  if(cronTsRef){
    const pintaCron = () => {
      const mins = (Date.now() - cronTsRef) / 60000;
      const el = document.getElementById('cron-estado');
      if(el) el.textContent = fmtCron(mins);
    };
    pintaCron();
    cronInterval = setInterval(pintaCron, 1000);
  }
}

function dispClase(valor, meta = 90){
  if(valor >= meta) return 'ok';
  if(valor >= meta * 0.85) return 'warn';
  return 'bad';
}

molynAuth(sb, ['planta','direccion']).then(init);
