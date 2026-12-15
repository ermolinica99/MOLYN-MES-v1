const SUPABASE_URL = 'https://tnwdjqihhvozairamrua.supabase.co';
const SUPABASE_KEY = 'sb_publishable_sCusV0l70pEQLXYnL4kCSA_wPwk8GJO';
const sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

let vistaActiva = 'resumen';

/* Cierre automático de turnos abandonados: si un turno abierto lleva más de 3 horas sin ningún evento
   se cierra solo, 15 minutos después de su último evento (o de su inicio, si no tuvo ninguno). */
const LIMITE_INACTIVIDAD_MIN = 180;
const MARGEN_CIERRE_MIN = 15;
async function cerrarTurnosInactivos(){
  try{
    const { data: abiertos } = await sb.from('turnos').select('id, hora_inicio').is('hora_fin', null);
    if(!abiertos || !abiertos.length) return 0;
    const ahora = Date.now();
    let cerrados = 0;
    await Promise.all(abiertos.map(async t => {
      const { data: ult } = await sb.from('eventos_produccion').select('ts')
        .eq('turno_id', t.id).order('ts', { ascending: false }).limit(1);
      const ref = (ult && ult.length) ? new Date(ult[0].ts).getTime() : new Date(t.hora_inicio).getTime();
      if(ahora - ref <= LIMITE_INACTIVIDAD_MIN * 60000) return;
      const { error } = await sb.from('turnos')
        .update({ hora_fin: new Date(ref + MARGEN_CIERRE_MIN * 60000).toISOString() })
        .eq('id', t.id).is('hora_fin', null);
      if(!error) cerrados++;
    }));
    return cerrados;
  }catch(err){
    console.warn('No se pudieron cerrar los turnos inactivos:', err);
    return 0;
  }
}

const ICONOS_MENU = {
  resumen: '<rect x="3" y="3" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="2"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="2"/>',
  planta: '<path d="M3 21V10l6 4v-4l6 4V5h3a1 1 0 0 1 1 1v15z"/><path d="M8 18h2M13 18h2"/>',
  planificacion: '<rect x="3.5" y="4.5" width="17" height="16" rx="3"/><path d="M3.5 10h17M8 2.5v4M16 2.5v4"/>',
  trazabilidad: '<circle cx="11" cy="11" r="6.5"/><path d="m20.5 20.5-4.8-4.8"/>',
  informe: '<path d="M5 20V11M12 20V4M19 20v-6"/>',
  configuracion: '<path d="M4 7h9M18 7h2M4 12h3M12 12h8M4 17h11M19 17h1"/><circle cx="15.5" cy="7" r="2.3"/><circle cx="9.5" cy="12" r="2.3"/><circle cx="17" cy="17" r="2.3"/>',
  salir: '<path d="M9 21H5.5A2.5 2.5 0 0 1 3 18.5v-13A2.5 2.5 0 0 1 5.5 3H9M16 16.5 21 12l-5-4.5M21 12H9"/>'
};
function itemMenu(id, texto, extra){
  return `<div class="sidebar-item ${vistaActiva===id?'activo':''}" ${extra || `data-id="${id}"`} data-t="${texto}" title="${texto}">
    <svg viewBox="0 0 24 24" aria-hidden="true">${ICONOS_MENU[id]}</svg><span>${texto}</span></div>`;
}
function renderSidebar(){
  const nav = document.getElementById('lista-ventanas');
  nav.innerHTML = `
    ${itemMenu('resumen','Resumen')}
    ${itemMenu('planta','Planta')}
    ${itemMenu('planificacion','Planificación')}
    ${itemMenu('trazabilidad','Trazabilidad')}
    ${itemMenu('informe','Informe')}
    ${itemMenu('configuracion','Configuración')}
    ${itemMenu('salir','Cerrar sesión','id="btn-salir-sesion"')}
  `;
  document.getElementById('btn-salir-sesion').addEventListener('click', async () => {
    await sb.auth.signOut();
    location.reload();
  });
  nav.querySelectorAll('.sidebar-item[data-id]').forEach(el => {
    el.addEventListener('click', () => {
      vistaActiva = el.dataset.id;
      cerrarDetallePlanta();
      renderSidebar();
      molynVista();
      renderContenido();
    });
  });
}

document.getElementById('btn-cerrar-detalle').addEventListener('click', cerrarDetallePlanta);
function cerrarDetallePlanta(){
  document.getElementById('detalle-planta').classList.remove('abierto');
}

function renderContenido(){
  const cont = document.getElementById('contenido');
  if(vistaActiva === 'planta'){ renderPlanta(cont); return; }
  if(vistaActiva === 'planificacion'){ renderPlanificacion(cont); return; }
  if(vistaActiva === 'trazabilidad'){ renderTrazabilidad(cont); return; }
  if(vistaActiva === 'informe'){ renderInforme(cont); return; }
  if(vistaActiva === 'configuracion'){ renderConfiguracion(cont); return; }
  renderResumen(cont);

}

/* ============ CATÁLOGOS COMPARTIDOS ============ */
let tiempoPorSkuProceso = {};
let motivosPorId = {};
let motivosAfecta = {};   // id -> 'disponibilidad' | 'rendimiento'

/* Un motivo resta Disponibilidad o resta Rendimiento (columna motivos_parada.afecta_a). Mientras esa columna
   no exista, CAMBIO DE PIEZA y RETRABAJO van a Rendimiento y el resto a Disponibilidad. */
const MOTIVOS_RENDIMIENTO_POR_DEFECTO = ['CAMBIO DE PIEZA', 'RETRABAJO'];
function afectaRend(motivoId){
  const a = motivosAfecta[motivoId];
  return a === 'rendimiento';
}
function calidadPct(piezas, retrabajos){
  // un retrabajo es una pieza ya terminada que salió mal a la primera
  return piezas > 0 ? Math.max(0, (piezas - retrabajos) / piezas) * 100 : 100;
}
/* Suma el tiempo de una parada al factor que le toca */
function acumularParada(acc, motivoId, dur){
  if(afectaRend(motivoId)) acc.tiempoRendMin = (acc.tiempoRendMin || 0) + dur;
  else acc.tiempoParadaMin += dur;
  if(motivosPorId[motivoId] === 'RETRABAJO') acc.tiempoRetrabajoMin = (acc.tiempoRetrabajoMin || 0) + dur;
}
let catalogosCargados = false;
let pausaPorTipo = {};    // turno_tipo_id -> minutos de parada programada (comida)
let nominalPorTipo = {};  // turno_tipo_id -> minutos de duración del turno

// Minutos de turno efectivos = lo transcurrido − la parada programada (comida). Mientras el
// turno está abierto (o cortado por el rango) se descuenta proporcional a lo transcurrido.
function minutosTurnoEfectivos(turno, inicioMs, finMs){
  const bruto = Math.max(finMs - inicioMs, 0) / 60000;
  const pausa = pausaPorTipo[turno.turno_tipo_id] || 0;
  if(!pausa) return bruto;
  const nominal = nominalPorTipo[turno.turno_tipo_id] || 510;
  return Math.max(bruto - pausa * Math.min(1, bruto / nominal), 0);
}

async function cargarCatalogos(){
  if(catalogosCargados) return;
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
  const [tiempos, { data: motivosBrutos, error: errMotivos }] = await Promise.all([
    sbTodo(() => sb.from('tiempos_operacion').select('sku_raiz, seq, proceso_id, tiempo_min')
      .order('seq').order('sku_raiz').order('proceso_id')),
    sb.from('motivos_parada').select('id, categoria, afecta_a')
  ]);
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
  catalogosCargados = true;
}

function rangoFechas(tipo){
  const ahora = new Date();
  const inicioHoy = new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate());
  if(tipo === 'hoy') return { desde: inicioHoy, hasta: new Date(inicioHoy.getTime() + 24*3600*1000) };
  if(tipo === 'ayer'){
    const ini = new Date(inicioHoy.getTime() - 24*3600*1000);
    return { desde: ini, hasta: inicioHoy };
  }
  if(tipo === '7dias'){
    const ini = new Date(inicioHoy.getTime() - 7*24*3600*1000);
    return { desde: ini, hasta: new Date(inicioHoy.getTime() + 24*3600*1000) };
  }
  if(tipo === 'semana_actual'){
    const diaSemana = ahora.getDay();
    const diffHastaLunes = (diaSemana === 0 ? -6 : 1) - diaSemana;
    const lunes = new Date(inicioHoy.getTime() + diffHastaLunes*24*3600*1000);
    return { desde: lunes, hasta: new Date(inicioHoy.getTime() + 24*3600*1000) };
  }
  return null;
}

function etiquetaEstadoCorta(estado, categoria){
  return {
    produccion: 'Producción',
    parada: categoria ? categoria : 'Parada',
    espera: 'Espera',
    sin_turno: 'Sin turno'
  }[estado];
}

function fmtCron(mins){
  const totalSeg = Math.floor(Math.max(mins,0) * 60);
  const h = Math.floor(totalSeg/3600);
  const m = Math.floor((totalSeg%3600)/60);
  if(h > 0) return `${h}h ${m}min`;
  return `${m} min`;
}

function fmtFechaEs(fechaIso){
  if(!fechaIso) return null;
  const partes = String(fechaIso).slice(0, 10).split('-');
  if(partes.length !== 3) return fechaIso;
  const [anio, mes, dia] = partes;
  return `${dia}/${mes}/${anio}`;
}

/* ---- Info de la OT en curso + trazabilidad reciente del puesto (vista Planta) ---- */
const otInfoCachePlanta = {};
async function cargarInfoOTPlanta(numeroOt){
  if(!numeroOt) return null;
  if(otInfoCachePlanta[numeroOt]) return otInfoCachePlanta[numeroOt];
  const { data: orden } = await sb.from('ordenes')
    .select('numero_ot, producto_final, producto_linea, codigo_programa, color, fecha_vencimiento')
    .eq('numero_ot', numeroOt)
    .maybeSingle();
  if(!orden) return null;
  const codigoSku = orden.producto_linea || orden.producto_final;
  let descripcion = null;
  if(codigoSku){
    const { data: desc } = await sb.from('descripcion_articulos').select('descripcion').eq('sku', codigoSku).maybeSingle();
    descripcion = desc ? desc.descripcion : null;
  }
  const info = {
    numero_ot: orden.numero_ot, descripcion, sku_original: codigoSku,
    codigo_programa: orden.codigo_programa, color: orden.color, fecha_vencimiento: orden.fecha_vencimiento
  };
  otInfoCachePlanta[numeroOt] = info;
  return info;
}

async function cargarHistorialEstacion(estacionId){
  const { data } = await sb.from('eventos_produccion')
    .select('sku_raiz, ot_numero, ts')
    .eq('estacion_id', estacionId)
    .eq('tipo_evento', 'ciclo_fin')
    .order('ts', { ascending: false })
    .limit(5);
  return data || [];
}

/* ============ VISTA: RESUMEN ============ */
/* ============ VISTA: RESUMEN ============ */
let rangoResumen = 'hoy';
let vistaResumenPor = 'puesto'; // 'puesto' | 'trabajador'
let fechaDesdeResumen = '';
let fechaHastaResumen = '';
let zonaFiltroResumenId = null;
let entidadResumenId = null;   // puesto o trabajador seleccionado en la tabla (filtra todo el Resumen)
let ultimoResumen = null;      // últimos datos calculados, para repintar al seleccionar sin recargar

function sumarParada(dest, cat, dur, rend){
  if(!dest[cat]) dest[cat] = { minutos:0, veces:0, rend: !!rend };
  dest[cat].minutos += dur; dest[cat].veces += 1;
}

/* Opciones <option> indentadas para un <select> de zona, a partir del árbol de planta_zonas.
   Se usa tanto en Resumen como en Trazabilidad. */
function opcionesZonaHtml(zonas){
  const filas = [];
  (function aplanar(nodos, profundidad){
    nodos.forEach(n => { filas.push({ zona:n, profundidad }); aplanar(n.hijos, profundidad + 1); });
  })(construirArbolZonas(zonas || []), 0);
  return filas.map(fa => `<option value="${fa.zona.id}">${'— '.repeat(fa.profundidad)}${fa.zona.titulo}</option>`).join('');
}

async function renderResumen(cont){
  const { data: zonasResumen } = await sb.from('planta_zonas').select('*');
  cont.innerHTML = `
    <h1 class="titulo-vista">Resumen</h1>
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;margin-bottom:16px;">
      <div class="rango-btns" id="rango-btns-resumen">
        <button data-rango="hoy">Hoy</button>
        <button data-rango="ayer">Ayer</button>
        <button data-rango="7dias">Últimos 7 días</button>
        <button data-rango="semana_actual">Semana actual</button>
        <button data-rango="personalizado">Rango concreto</button>
      </div>
      <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
        <select id="zona-filtro-resumen" style="height:33px;padding:0 10px;border:1px solid var(--borde-fuerte);background:var(--card);font-family:var(--sans);font-size:12.5px;">
          <option value="">Toda la planta</option>
          ${opcionesZonaHtml(zonasResumen)}
        </select>
        <div class="rango-btns" id="vista-por-btns">
          <button data-vista="puesto">Por puesto</button>
          <button data-vista="trabajador">Por trabajador</button>
        </div>
      </div>
    </div>
    <div id="fechas-personalizadas-resumen" style="display:none;gap:12px;align-items:end;margin-bottom:16px;" class="rango-btns">
      <div>
        <label style="display:block;font-size:12px;font-family:system-ui,sans-serif;color:var(--ink-suave);margin-bottom:4px;">Desde</label>
        <input type="date" id="fecha-desde-resumen" value="${fechaDesdeResumen}">
      </div>
      <div>
        <label style="display:block;font-size:12px;font-family:system-ui,sans-serif;color:var(--ink-suave);margin-bottom:4px;">Hasta</label>
        <input type="date" id="fecha-hasta-resumen" value="${fechaHastaResumen}">
      </div>
      <button id="btn-aplicar-fechas" style="padding:9px 18px;border:none;border-radius:5px;color:white;background:var(--terracota);cursor:pointer;font-weight:600;">Aplicar</button>
    </div>
    <div id="resumen-cuerpo"><div class="vacio">Cargando...</div></div>
  `;

  document.querySelectorAll('#rango-btns-resumen button').forEach(b => {
    b.classList.toggle('activo', b.dataset.rango === rangoResumen);
    b.onclick = () => {
      rangoResumen = b.dataset.rango;
      document.getElementById('fechas-personalizadas-resumen').style.display = rangoResumen === 'personalizado' ? 'flex' : 'none';
      document.querySelectorAll('#rango-btns-resumen button').forEach(x => x.classList.toggle('activo', x === b));
      if(rangoResumen !== 'personalizado') cargarYPintarResumen();
    };
  });
  document.getElementById('fechas-personalizadas-resumen').style.display = rangoResumen === 'personalizado' ? 'flex' : 'none';
  document.getElementById('btn-aplicar-fechas').onclick = () => {
    fechaDesdeResumen = document.getElementById('fecha-desde-resumen').value;
    fechaHastaResumen = document.getElementById('fecha-hasta-resumen').value;
    if(!fechaDesdeResumen || !fechaHastaResumen){ alert('Elige las dos fechas.'); return; }
    cargarYPintarResumen();
  };

  document.querySelectorAll('#vista-por-btns button').forEach(b => {
    b.classList.toggle('activo', b.dataset.vista === vistaResumenPor);
    b.onclick = () => {
      vistaResumenPor = b.dataset.vista;
      entidadResumenId = null;
      document.querySelectorAll('#vista-por-btns button').forEach(x => x.classList.toggle('activo', x === b));
      cargarYPintarResumen();
    };
  });

  const selectorZonaResumen = document.getElementById('zona-filtro-resumen');
  selectorZonaResumen.value = zonaFiltroResumenId || '';
  selectorZonaResumen.onchange = () => {
    zonaFiltroResumenId = selectorZonaResumen.value || null;
    cargarYPintarResumen();
  };

  await cargarYPintarResumen();
}

function obtenerRangoResumen(){
  if(rangoResumen === 'personalizado' && fechaDesdeResumen && fechaHastaResumen){
    const desde = new Date(fechaDesdeResumen + 'T00:00:00');
    const hasta = new Date(fechaHastaResumen + 'T00:00:00');
    hasta.setDate(hasta.getDate() + 1);
    return { desde, hasta };
  }
  return rangoFechas(rangoResumen === 'personalizado' ? 'hoy' : rangoResumen);
}

/* Supabase devuelve como mucho 1000 filas por consulta: si no se pagina, los KPIs se calculan
   en silencio con una parte de los datos. `construir` debe devolver la consulta SIN .range();
   incluir siempre un .order() con desempate por id para que las páginas no se solapen. */
async function sbTodo(construir, tamPagina = 1000){
  const todo = [];
  let desde = 0;
  while(true){
    const { data, error } = await construir().range(desde, desde + tamPagina - 1);
    if(error) throw error;
    todo.push(...(data || []));
    if(!data || data.length < tamPagina) break;
    desde += tamPagina;
  }
  return todo;
}

/* Igual, pero troceando una lista larga de ids (un .in() con cientos de ids revienta la URL). */
async function sbTodoIn(construir, ids, tamLote = 100){
  const todo = [];
  for(let i = 0; i < ids.length; i += tamLote){
    const trozo = ids.slice(i, i + tamLote);
    todo.push(...await sbTodo(() => construir(trozo)));
  }
  return todo;
}

async function cargarYPintarResumen(){
  await cargarCatalogos();
  await cerrarTurnosInactivos();
  const { desde, hasta } = obtenerRangoResumen();

  const porTrabajador = vistaResumenPor === 'trabajador';
  const campoDimension = porTrabajador ? 'empleado_id' : 'estacion_id';

  const [{ data: entidades }, { data: turnos }, { data: zonasResumen }, { data: estacionesZonaMapa }] = await Promise.all([
    porTrabajador
      ? sb.from('empleados').select('id, codigo, nombre').eq('activo', true).order('codigo')
      : sb.from('estaciones').select('id, codigo, seccion, proceso_id, zona_id').eq('activa', true).order('codigo'),
    sbTodo(() => sb.from('turnos').select('id, estacion_id, empleado_id, turno_tipo_id, hora_inicio, hora_fin')
      .gte('hora_inicio', desde.toISOString())
      .lt('hora_inicio', hasta.toISOString())
      .order('id', { ascending: true })).then(data => ({ data })),
    zonaFiltroResumenId ? sb.from('planta_zonas').select('*') : Promise.resolve({ data: null }),
    zonaFiltroResumenId ? sb.from('estaciones').select('id, zona_id') : Promise.resolve({ data: null })
  ]);

  let entidadesFiltradas = entidades || [];
  let turnosFiltrados = turnos || [];
  if(zonaFiltroResumenId){
    const idsEnZona = new Set(
      estacionesDeZona(zonaFiltroResumenId, zonasResumen || [], estacionesZonaMapa || []).map(e => e.id)
    );
    if(!porTrabajador) entidadesFiltradas = entidadesFiltradas.filter(e => idsEnZona.has(e.id));
    turnosFiltrados = turnosFiltrados.filter(t => idsEnZona.has(t.estacion_id));
  }

  const turnoIds = turnosFiltrados.map(t => t.id);
  let eventos = [];
  if(turnoIds.length){
    eventos = await sbTodoIn(trozo => sb.from('eventos_produccion')
      .select('turno_id, tipo_evento, motivo_parada_id, sku_raiz, proceso_id, cantidad_pza, ts')
      .in('turno_id', trozo)
      .order('ts', { ascending: true }).order('id', { ascending: true }), turnoIds);
  }

  const eventosPorTurno = {};
  eventos.forEach(e => { (eventosPorTurno[e.turno_id] = eventosPorTurno[e.turno_id] || []).push(e); });

  const porEntidad = {};
  entidadesFiltradas.forEach(en => {
    porEntidad[en.id] = { entidad:en, tiempoTurnoMin:0, tiempoParadaMin:0, tiempoRendMin:0, tiempoRetrabajoMin:0, piezasBuenas:0, retrabajos:0, tiempoTeoricoMin:0 };
  });

  const paradasGlobales = {};
  const paradasPorEntidad = {};
  const finRangoMs = Math.min(Date.now(), hasta.getTime());

  turnosFiltrados.forEach(turno => {
    const acc = porEntidad[turno[campoDimension]];
    if(!acc) return;
    const inicioMs = new Date(turno.hora_inicio).getTime();
    const finMs = turno.hora_fin ? Math.min(new Date(turno.hora_fin).getTime(), finRangoMs) : finRangoMs;
    acc.tiempoTurnoMin += minutosTurnoEfectivos(turno, inicioMs, finMs);

    const evs = eventosPorTurno[turno.id] || [];
    let paradaAbierta = null;
    evs.forEach(e => {
      const ts = new Date(e.ts).getTime();
      if(e.tipo_evento === 'ciclo_fin'){
        acc.piezasBuenas += (e.cantidad_pza || 1);
        const key = `${e.sku_raiz}|${e.proceso_id}`;
        const tMin = tiempoPorSkuProceso[key];
        if(tMin) acc.tiempoTeoricoMin += tMin;
      }
      if(e.tipo_evento === 'retrabajo') acc.retrabajos += (e.cantidad_pza || 1);
      if(e.tipo_evento === 'parada_inicio') paradaAbierta = { motivoId: e.motivo_parada_id, ts };
      if(e.tipo_evento === 'parada_fin' && paradaAbierta){
        const dur = (ts - paradaAbierta.ts) / 60000;
        acumularParada(acc, paradaAbierta.motivoId, dur);
        const cat = motivosPorId[paradaAbierta.motivoId] || 'DESCONOCIDO';
        sumarParada(paradasGlobales, cat, dur, afectaRend(paradaAbierta.motivoId));
        sumarParada(paradasPorEntidad[turno[campoDimension]] = paradasPorEntidad[turno[campoDimension]] || {}, cat, dur, afectaRend(paradaAbierta.motivoId));
        paradaAbierta = null;
      }
    });
    if(paradaAbierta){
      const dur = (finMs - paradaAbierta.ts) / 60000;
      if(dur > 0){
        acumularParada(acc, paradaAbierta.motivoId, dur);
        const cat = motivosPorId[paradaAbierta.motivoId] || 'DESCONOCIDO';
        sumarParada(paradasGlobales, cat, dur, afectaRend(paradaAbierta.motivoId));
        sumarParada(paradasPorEntidad[turno[campoDimension]] = paradasPorEntidad[turno[campoDimension]] || {}, cat, dur, afectaRend(paradaAbierta.motivoId));
      }
    }
  });

  const { data: turnosAbiertos } = await sb.from('turnos').select('id, estacion_id, empleado_id').is('hora_fin', null);
  const estadoPorEntidad = {};
  if(turnosAbiertos && turnosAbiertos.length){
    const idsAbiertos = turnosAbiertos.map(t => t.id);
    const ultimosEventos = await sbTodoIn(trozo => sb.from('eventos_produccion')
      .select('turno_id, tipo_evento, motivo_parada_id, ts').in('turno_id', trozo)
      .order('ts', { ascending: false }).order('id', { ascending: false }), idsAbiertos);
    const ultimoPorTurno = {};
    (ultimosEventos || []).forEach(e => { if(!(e.turno_id in ultimoPorTurno)) ultimoPorTurno[e.turno_id] = e; });
    turnosAbiertos.forEach(t => {
      const idEntidad = t[campoDimension];
      const ult = ultimoPorTurno[t.id];
      if(!ult){ estadoPorEntidad[idEntidad] = { estado:'espera' }; return; }
      if(ult.tipo_evento === 'ciclo_inicio') estadoPorEntidad[idEntidad] = { estado:'produccion' };
      else if(ult.tipo_evento === 'parada_inicio') estadoPorEntidad[idEntidad] = { estado:'parada', categoria: motivosPorId[ult.motivo_parada_id] || '' };
      else estadoPorEntidad[idEntidad] = { estado:'espera' };
    });
  }

  ultimoResumen = { porEntidad, paradasGlobales, paradasPorEntidad, estadoPorEntidad, porTrabajador };
  pintarResumen(porEntidad, paradasGlobales, estadoPorEntidad, porTrabajador, paradasPorEntidad);
}

function pintarResumen(porEntidad, paradasGlobales, estadoPorEntidad, porTrabajador, paradasPorEntidad){
  const filas = Object.values(porEntidad);
  // si hay un puesto/trabajador seleccionado, las cifras de arriba y los motivos de parada son solo suyos
  const seleccion = (entidadResumenId !== null && porEntidad[entidadResumenId]) ? porEntidad[entidadResumenId] : null;
  if(!seleccion) entidadResumenId = null;
  const nombreSel = seleccion ? (porTrabajador ? seleccion.entidad.nombre : seleccion.entidad.codigo) : null;
  if(seleccion) paradasGlobales = (paradasPorEntidad || {})[entidadResumenId] || {};
  const m = agregarMetricas(seleccion ? [seleccion] : filas);
  const tTurno = m.tTurno, tParada = m.tParada, piezas = m.piezas, retrabajos = m.retrab, tTeorico = m.tTeorico;
  const tDisponible = Math.max(tTurno - tParada, 0.0001);
  const dispPct = m.disp, rendPct = m.rend, calidadPct = m.cal, oeePct = m.oee;
  const totalCalidad = piezas;

  const mayores = Object.entries(paradasGlobales).sort((a,b)=>b[1].minutos-a[1].minutos).slice(0,5);
  const maxMin = mayores.length ? mayores[0][1].minutos : 1;

  const cabeceraEntidad = porTrabajador ? 'Trabajador' : 'Estación';
  const cabeceraExtra = porTrabajador ? 'Código' : 'Sección';

  const totalParadaMin = Object.values(paradasGlobales).reduce((s,d)=>s+d.minutos, 0);
  const vecesParada = Object.values(paradasGlobales).filter(d => !d.rend).reduce((s,d)=>s+d.veces, 0);
  const vecesParadaTotal = Object.values(paradasGlobales).reduce((s,d)=>s+d.veces, 0);
  const CIRC = 2 * Math.PI * 61;
  const arcoOee = Math.min(oeePct, 100) / 100 * CIRC;
  const colorArco = oeePct >= 65 ? '#3DDC84' : oeePct >= 40 ? '#F5C24B' : '#FF6C86';
  const juicio = oeePct >= 65 ? 'Planta en buen ritmo' : oeePct >= 40 ? 'Margen de mejora' : 'Rendimiento bajo';
  const cuelloBotella = dispPct <= rendPct && dispPct <= calidadPct ? 'la disponibilidad'
    : rendPct <= calidadPct ? 'el rendimiento' : 'la calidad';
  const glosa = tTurno > 0
    ? `El factor que más resta ahora es ${cuelloBotella}. ${fmtCron(tParada)} de parada acumulada en ${vecesParada} episodios.`
    : 'Sin turnos registrados en este periodo.';

  document.getElementById('resumen-cuerpo').innerHTML = `
    ${seleccion ? `<div class="filtro-activo">Filtrando por <b>${nombreSel}</b>
      <button id="btn-quitar-filtro-ent" class="btn-moderno">Quitar filtro</button></div>` : ''}
    <div class="hero">
      <div class="hero-oee">
        <div>
          <div class="label">OEE de ${seleccion ? nombreSel : 'planta'}</div>
          <div class="hero-oee-cuerpo" style="margin-top:22px;">
            <div class="aro">
              <svg width="132" height="132" viewBox="0 0 132 132">
                <circle class="pista" cx="66" cy="66" r="61"></circle>
                <circle class="valor-arco" cx="66" cy="66" r="61" stroke="${colorArco}"
                  stroke-dasharray="${arcoOee.toFixed(1)} ${CIRC.toFixed(1)}" style="--circ:${CIRC.toFixed(1)}"></circle>
              </svg>
              <div class="aro-centro">
                <span class="n">${tTurno>0?oeePct.toFixed(1):'—'}</span>
                <span class="u">por ciento</span>
              </div>
            </div>
            <div class="hero-oee-lectura">
              <span class="juicio">${juicio}</span>
              <span class="glosa">${glosa}</span>
            </div>
          </div>
        </div>
        <div class="hero-piezas">
          <span class="n">${piezas}</span>
          <span class="t">piezas buenas<br>en el periodo</span>
        </div>
      </div>
      <div class="cadena">
        <div class="cadena-cab">
          <h3>Descomposición del OEE</h3>
          <span class="formula">Disponibilidad × Rendimiento × Calidad</span>
        </div>
        <div class="factores">
          <div class="factor">
            <span class="nombre">Disponibilidad</span>
            <span class="cifra">${tTurno>0?dispPct.toFixed(1)+'%':'—'}</span>
            <span class="medida"><i style="width:${Math.min(dispPct,100).toFixed(0)}%"></i></span>
            <span class="pie">${fmtCron(tParada)} de parada sobre ${fmtCron(tTurno)} de turno</span>
          </div>
          <div class="op"><span>×</span></div>
          <div class="factor">
            <span class="nombre">Rendimiento</span>
            <span class="cifra">${tTurno>0?rendPct.toFixed(1)+'%':'—'}</span>
            <span class="medida"><i style="width:${Math.min(rendPct,100).toFixed(0)}%"></i></span>
            <span class="pie">${fmtCron(tTeorico)} teóricos en ${fmtCron(tDisponible)} disponibles</span>
          </div>
          <div class="op"><span>×</span></div>
          <div class="factor">
            <span class="nombre">Calidad</span>
            <span class="cifra">${totalCalidad>0?calidadPct.toFixed(1)+'%':'—'}</span>
            <span class="medida"><i style="width:${Math.min(calidadPct,100).toFixed(0)}%"></i></span>
            <span class="pie">${retrabajos} piezas retrabajadas sobre ${totalCalidad} terminadas</span>
          </div>
        </div>
      </div>
    </div>
    <div class="fila">
      <div class="panel">
        <h2>Motivos de parada</h2>
        ${mayores.length ? `
          <div class="paradas-total">
            <span class="n">${fmtCron(totalParadaMin)}</span>
            <span class="t">${vecesParadaTotal} paradas<br>en el periodo</span>
          </div>
          ${mayores.map(([cat,d], i) => `
          <div class="parada-fila">
            <span class="rank">${String(i+1).padStart(2,'0')}</span>
            <div class="parada-cuerpo">
              <div class="fila-txt">
                <span class="cat">${cat}</span>
                <span class="dur">${fmtCron(d.minutos)}</span>
              </div>
              <span class="parada-medida"><i style="width:${(d.minutos/maxMin*100).toFixed(0)}%"></i></span>
              <span class="meta">${d.veces} paradas · ${totalParadaMin>0?(d.minutos/totalParadaMin*100).toFixed(0):0}% del total · ${fmtCron(d.minutos/d.veces)} de media · resta ${d.rend ? 'Rendimiento' : 'Disponibilidad'}</span>
            </div>
          </div>`).join('')}` : `<div class="vacio">Sin paradas en este periodo</div>`}
      </div>
      <div class="panel">
        <h2>${porTrabajador ? 'Trabajadores' : 'Estaciones'}</h2>
        <table>
          <thead><tr><th>${cabeceraEntidad}</th><th>${cabeceraExtra}</th><th>Estado ahora</th><th>Piezas</th><th>Disp%</th><th>Rend%</th><th>Calidad%</th><th>OEE</th></tr></thead>
          <tbody>${filas.map(f => filaEntidadHtml(f, estadoPorEntidad[f.entidad.id], porTrabajador, seleccion && f === seleccion)).join('')}</tbody>
        </table>
      </div>
    </div>
  `;

  const repintar = () => pintarResumen(ultimoResumen.porEntidad, ultimoResumen.paradasGlobales,
    ultimoResumen.estadoPorEntidad, ultimoResumen.porTrabajador, ultimoResumen.paradasPorEntidad);
  document.querySelectorAll('#resumen-cuerpo tr[data-ent]').forEach(tr => {
    tr.onclick = () => {
      entidadResumenId = (String(entidadResumenId) === tr.dataset.ent) ? null : tr.dataset.ent;
      repintar();
    };
  });
  const btnQuitar = document.getElementById('btn-quitar-filtro-ent');
  if(btnQuitar) btnQuitar.onclick = () => { entidadResumenId = null; repintar(); };
}

function filaEntidadHtml(f, estado, porTrabajador, seleccionada){
  const tDisp = Math.max(f.tiempoTurnoMin - f.tiempoParadaMin, 0.0001);
  const disp = f.tiempoTurnoMin > 0 ? Math.min((tDisp/f.tiempoTurnoMin)*100,100) : 0;
  const rend = tDisp > 0 && f.tiempoTeoricoMin > 0 ? Math.min((f.tiempoTeoricoMin/tDisp)*100,999) : 0;
  const totalCal = f.piezasBuenas;   // piezas terminadas; los retrabajos son un subconjunto de ellas
  const calidad = calidadPct(f.piezasBuenas, f.retrabajos);
  const oee = (disp*rend*calidad)/10000;
  const est = estado || { estado:'sin_turno' };
  const etiquetaEstado = {
    produccion:'En producción', parada:'Parada'+(est.categoria?` · ${est.categoria}`:''),
    espera:'En espera', sin_turno:'Sin turno activo'
  }[est.estado];
  const nombre = porTrabajador ? f.entidad.nombre : f.entidad.codigo;
  const extra = porTrabajador ? f.entidad.codigo : f.entidad.seccion;
  const conTurno = f.tiempoTurnoMin > 0;
  return `<tr data-ent="${f.entidad.id}" class="fila-click${seleccionada ? ' fila-sel' : ''}" title="Clic para filtrar el resumen por ${nombre}">
    <td>${porTrabajador ? '' : `<span class="marca-seccion" style="background:${colorSeccion(f.entidad.seccion)}"></span>`}${nombre}</td>
    <td>${extra}</td>
    <td><span class="badge ${est.estado}"><span class="punto"></span>${etiquetaEstado}</span></td>
    <td class="num">${f.piezasBuenas}</td>
    <td class="num">${conTurno?disp.toFixed(1)+'%':'—'}</td>
    <td class="num">${f.tiempoTeoricoMin>0?rend.toFixed(1)+'%':'—'}</td>
    <td class="num">${totalCal>0?calidad.toFixed(1)+'%':'—'}</td>
    <td><div class="celda-oee">
      <span class="m"><i style="width:${conTurno?Math.min(oee,100).toFixed(0):0}%;background:${colorOee(oee)}"></i></span>
      <span class="n">${conTurno?oee.toFixed(1)+'%':'—'}</span>
    </div></td>
  </tr>`;
}

/* ============ VISTA: INFORME ============ */
let periodoInforme = 'semana';   // periodo de los apartados de trabajadores y modelos: 'semana' | 'mes'
let datosInforme = null;
const MIN_CICLOS_MODELO = 5;     // un modelo necesita al menos estos ciclos en el periodo para entrar en el ranking
const MIN_TURNO_TOP_MIN = 240;   // un trabajador necesita al menos 4 h de turno en el periodo para entrar en el top

function fmtFechaCorta(d){ return `${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}`; }
function semanaIsoNum(d){
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dn = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - dn);
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return Math.ceil(((t - y0) / 86400000 + 1) / 7);
}
function fmtHorasMin(min){ const t = Math.round(min); return `${Math.floor(t / 60)} h ${String(t % 60).padStart(2,'0')} min`; }
function fmtDeltaRatio(r){ const d = (r - 1) * 100; return `${d <= 0 ? '−' : '+'}${Math.abs(d).toFixed(1)} %`; }

/* Semana anterior (lunes a domingo) y mes natural anterior */
function rangosInforme(){
  const hoy = new Date();
  const ini = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate());
  const lunesActual = new Date(ini); lunesActual.setDate(ini.getDate() - ((ini.getDay() + 6) % 7));
  const semDesde = new Date(lunesActual); semDesde.setDate(semDesde.getDate() - 7);
  const semUlt = new Date(lunesActual); semUlt.setDate(semUlt.getDate() - 1);
  const mesDesde = new Date(hoy.getFullYear(), hoy.getMonth() - 1, 1);
  const mesHasta = new Date(hoy.getFullYear(), hoy.getMonth(), 1);
  const mesUlt = new Date(mesHasta); mesUlt.setDate(0);
  const nomMes = mesDesde.toLocaleDateString('es-ES', { month: 'long', year: 'numeric' });
  return {
    semana: { desde: semDesde, hasta: lunesActual,
      etiqueta: `Semana ${semanaIsoNum(semDesde)} (${fmtFechaCorta(semDesde)} – ${fmtFechaCorta(semUlt)})` },
    mes: { desde: mesDesde, hasta: mesHasta,
      etiqueta: `${nomMes.charAt(0).toUpperCase() + nomMes.slice(1)} (${fmtFechaCorta(mesDesde)} – ${fmtFechaCorta(mesUlt)})` }
  };
}

function sumaStatsInforme(lista){
  return agregarMetricas(lista.map(a => ({
    tiempoTurnoMin: a.minTurno, tiempoParadaMin: a.parada, tiempoTeoricoMin: a.teorico,
    piezasBuenas: a.buenas, retrabajos: a.retr
  })));
}
function statsEnPeriodo(stats, r){
  return stats.filter(a => a.inicio >= r.desde.getTime() && a.inicio < r.hasta.getTime());
}

async function cargarDatosInforme(){
  await cargarCatalogos();
  await cerrarTurnosInactivos();
  const R = rangosInforme();
  const desde = new Date(Math.min(R.semana.desde, R.mes.desde));
  const hasta = new Date(Math.max(R.semana.hasta, R.mes.hasta));
  const [{ data: estaciones }, { data: empleados }, { data: zonas }, { data: procesos }, turnos] = await Promise.all([
    sb.from('estaciones').select('id, codigo, zona_id, proceso_id'),
    sb.from('empleados').select('id, nombre, codigo'),
    sb.from('planta_zonas').select('*'),
    sb.from('procesos').select('id, nombre'),
    sbTodo(() => sb.from('turnos').select('id, estacion_id, empleado_id, turno_tipo_id, hora_inicio, hora_fin')
      .gte('hora_inicio', desde.toISOString()).lt('hora_inicio', hasta.toISOString())
      .order('id', { ascending: true }))
  ]);
  const eventos = turnos.length ? await sbTodoIn(trozo => sb.from('eventos_produccion')
    .select('turno_id, tipo_evento, motivo_parada_id, sku_raiz, proceso_id, cantidad_pza, ts')
    .in('turno_id', trozo)
    .order('ts', { ascending: true }).order('id', { ascending: true }), turnos.map(t => t.id)) : [];

  const porTurno = {};
  eventos.forEach(e => { (porTurno[e.turno_id] = porTurno[e.turno_id] || []).push(e); });
  const ahoraMs = Date.now();
  const stats = turnos.map(t => {
    const ini = new Date(t.hora_inicio).getTime();
    const fin = t.hora_fin ? new Date(t.hora_fin).getTime() : ahoraMs;
    const a = { turno: t, inicio: ini, minTurno: minutosTurnoEfectivos(t, ini, fin),
                parada: 0, paradaRend: 0, retrReal: 0, buenas: 0, retr: 0, teorico: 0, ciclos: [], paradas: [] };
    let paradaIni = null, paradaMotivo = null, cicloIni = null;
    (porTurno[t.id] || []).forEach(e => {
      const ts = new Date(e.ts).getTime();
      if(e.tipo_evento === 'ciclo_inicio') cicloIni = ts;
      else if(e.tipo_evento === 'ciclo_fin'){
        a.buenas += (e.cantidad_pza || 1);
        const std = Number(tiempoPorSkuProceso[`${e.sku_raiz}|${e.proceso_id}`]) || 0;
        a.teorico += std;
        if(cicloIni !== null){
          const dur = (ts - cicloIni) / 60000;
          if(std > 0 && dur > 0 && dur <= 480) a.ciclos.push({ sku: e.sku_raiz, proceso: e.proceso_id, real: dur, std });
          cicloIni = null;
        }
      }
      else if(e.tipo_evento === 'retrabajo') a.retr += (e.cantidad_pza || 1);
      else if(e.tipo_evento === 'parada_inicio'){ paradaIni = ts; paradaMotivo = e.motivo_parada_id; }
      else if(e.tipo_evento === 'parada_fin' && paradaIni !== null){
        const dur = (ts - paradaIni) / 60000;
        if(afectaRend(paradaMotivo)) a.paradaRend += dur; else a.parada += dur;
        if(motivosPorId[paradaMotivo] === 'RETRABAJO') a.retrReal += dur;
        a.paradas.push({ cat: motivosPorId[paradaMotivo] || 'DESCONOCIDO', min: dur, rend: afectaRend(paradaMotivo) });
        paradaIni = null;
      }
    });
    if(paradaIni !== null){
      const dur = Math.max(fin - paradaIni, 0) / 60000;
      if(afectaRend(paradaMotivo)) a.paradaRend += dur; else a.parada += dur;
      if(motivosPorId[paradaMotivo] === 'RETRABAJO') a.retrReal += dur;
      a.paradas.push({ cat: motivosPorId[paradaMotivo] || 'DESCONOCIDO', min: dur, rend: afectaRend(paradaMotivo) });
    }
    return a;
  });
  datosInforme = { R, stats, estaciones: estaciones || [], empleados: empleados || [], zonas: zonas || [], procesos: procesos || [] };
}

async function renderInforme(cont){
  cont.innerHTML = `<h1 class="titulo-vista">Informe</h1><div class="vacio">Calculando informe...</div>`;
  try{
    await cargarDatosInforme();
  }catch(err){
    cont.innerHTML = `<h1 class="titulo-vista">Informe</h1><div class="vacio">Error cargando datos: ${err.message || err}</div>`;
    return;
  }
  pintarInforme(cont);
}

function colorOeeBarra(pct){ return colorOee(pct); }
function celdaOeeInforme(m){
  if(!m || !m.conTurno) return '<span style="color:var(--ink-suave)">—</span>';
  return `<span class="inf-bar"><i style="width:${Math.min(m.oee,100).toFixed(0)}%;background:${colorOeeBarra(m.oee)}"></i></span><b>${m.oee.toFixed(1)}%</b>`;
}

function pintarInforme(cont){
  const { R, stats, estaciones, empleados, zonas, procesos } = datosInforme;
  const sem = statsEnPeriodo(stats, R.semana), mes = statsEnPeriodo(stats, R.mes);
  const mSem = sumaStatsInforme(sem), mMes = sumaStatsInforme(mes);
  const per = periodoInforme === 'semana' ? R.semana : R.mes;
  const statsP = periodoInforme === 'semana' ? sem : mes;

  const tarjeta = (titulo, etiqueta, m, extra = '') => `
    <div class="inf-card">
      <div class="inf-tit">${titulo}</div>
      <div class="inf-sub">${etiqueta}</div>
      ${m.conTurno ? `
        <div class="inf-oee" style="color:${colorOeeBarra(m.oee)}">${m.oee.toFixed(1)}%</div>
        <div class="inf-sub">Disponibilidad <b>${m.disp.toFixed(1)}%</b> · Rendimiento <b>${m.rend.toFixed(1)}%</b> · Calidad <b>${m.cal.toFixed(1)}%</b><br>
        ${m.piezas} piezas buenas · ${fmtHorasMin(m.tTurno)} de turno efectivo</div>${extra}`
      : `<div class="inf-oee" style="color:var(--ink-suave)">—</div><div class="inf-sub">Sin turnos registrados en este periodo.</div>`}
    </div>`;

  // OEE de cada semana del mes anterior
  const semanasMes = {};
  mes.forEach(a => {
    const d = new Date(a.inicio); d.setHours(0,0,0,0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    (semanasMes[isoLocal(d)] = semanasMes[isoLocal(d)] || []).push(a);
  });
  const barrasSemanas = Object.keys(semanasMes).sort().map(k => {
    const m = sumaStatsInforme(semanasMes[k]);
    const f = new Date(k + 'T00:00:00');
    return `<div title="Semana ${semanaIsoNum(f)}: OEE ${m.oee.toFixed(1)}%"><i style="height:${Math.max(4, Math.min(m.oee, 100) * 0.55).toFixed(0)}px;background:${colorOeeBarra(m.oee)}"></i>S${semanaIsoNum(f)}<br><b>${m.oee.toFixed(0)}%</b></div>`;
  }).join('');
  const extraMes = barrasSemanas ? `<div class="inf-semanas">${barrasSemanas}</div>` : '';

  // OEE por zona (nave y procesos; no se baja a líneas ni puestos)
  const filasZona = [];
  construirArbolZonas(zonas).forEach(nave => {
    filasZona.push({ z: nave, nivel: 0 });
    nave.hijos.forEach(h => filasZona.push({ z: h, nivel: 1 }));
  });
  const htmlZonas = filasZona.map(({ z, nivel }) => {
    const ids = new Set(estacionesDeZona(z.id, zonas, estaciones).map(e => e.id));
    const aZ = lista => sumaStatsInforme(lista.filter(a => ids.has(a.turno.estacion_id)));
    return `<tr>
      <td style="${nivel ? 'padding-left:28px;' : 'font-weight:700;'}">${nivel ? '— ' : ''}${z.titulo}</td>
      <td class="num">${ids.size}</td>
      <td>${celdaOeeInforme(aZ(sem))}</td>
      <td>${celdaOeeInforme(aZ(mes))}</td>
    </tr>`;
  }).join('');

  // top 5 trabajadores
  const nombreEmp = id => (empleados.find(e => e.id === id) || {}).nombre || `Trabajador ${id}`;
  const codEst = id => (estaciones.find(e => e.id === id) || {}).codigo || `Puesto ${id}`;
  const porEmp = {};
  statsP.forEach(a => { (porEmp[a.turno.empleado_id] = porEmp[a.turno.empleado_id] || []).push(a); });
  const rankEmp = Object.entries(porEmp).map(([id, lista]) => {
    const m = sumaStatsInforme(lista);
    const minPuesto = {};
    lista.forEach(a => { minPuesto[a.turno.estacion_id] = (minPuesto[a.turno.estacion_id] || 0) + a.minTurno; });
    const [puestoId, minMax] = Object.entries(minPuesto).sort((x, y) => y[1] - x[1])[0];
    return { id: Number(id), m, puestoId: Number(puestoId), pctPuesto: m.tTurno > 0 ? minMax / m.tTurno * 100 : 0 };
  }).filter(r => r.m.tTurno >= MIN_TURNO_TOP_MIN).sort((a, b) => b.m.oee - a.m.oee).slice(0, 5);
  const htmlTopEmp = rankEmp.length ? rankEmp.map((r, i) => `<tr>
      <td class="num">${i + 1}</td><td><b>${nombreEmp(r.id)}</b></td>
      <td>${celdaOeeInforme(r.m)}</td><td class="num">${r.m.piezas}</td><td class="num">${fmtHorasMin(r.m.tTurno)}</td>
      <td>${codEst(r.puestoId)} <span style="color:var(--ink-suave)">(${r.pctPuesto.toFixed(0)}% de su tiempo)</span></td>
    </tr>`).join('') : `<tr><td colspan="6" class="vacio">Sin trabajadores con al menos 4 h de turno en este periodo</td></tr>`;

  // modelos: tiempo real de cada ciclo (ciclo_inicio → ciclo_fin) frente al tiempo estándar
  const mod = {};
  statsP.forEach(a => a.ciclos.forEach(c => {
    const m = mod[c.sku] = mod[c.sku] || { sku: c.sku, real: 0, std: 0, n: 0, fases: {}, trab: {} };
    m.real += c.real; m.std += c.std; m.n++;
    const f = m.fases[c.proceso] = m.fases[c.proceso] || { real: 0, std: 0, n: 0 };
    f.real += c.real; f.std += c.std; f.n++;
    const w = m.trab[a.turno.empleado_id] = m.trab[a.turno.empleado_id] || { real: 0, std: 0, n: 0 };
    w.real += c.real; w.std += c.std; w.n++;
  }));
  const modelos = Object.values(mod).filter(m => m.n >= MIN_CICLOS_MODELO).map(m => {
    const trab = Object.values(m.trab).filter(w => w.n >= 2);
    return { ...m, ratio: m.real / m.std, nTrab: trab.length, baten: trab.filter(w => w.real < w.std).length,
      fases: Object.entries(m.fases).filter(([, f]) => f.n >= 2).map(([pid, f]) => ({ pid: Number(pid), ratio: f.real / f.std })) };
  });
  const mejores = modelos.filter(m => m.ratio < 1).sort((a, b) => a.ratio - b.ratio).slice(0, 5);
  const peores = modelos.filter(m => m.ratio > 1).sort((a, b) => b.ratio - a.ratio).slice(0, 5);
  const nomProceso = id => (procesos.find(p => p.id === id) || {}).nombre || `Proceso ${id}`;
  const descModelo = sku => (datosInforme.descModelos || {})[sku];
  const filaModelo = (m, i, bueno) => {
    const fases = m.fases.filter(f => bueno ? f.ratio < 1 : f.ratio > 1).sort((a, b) => bueno ? a.ratio - b.ratio : b.ratio - a.ratio)
      .map(f => `${nomProceso(f.pid)} <span class="${bueno ? 'inf-bueno' : 'inf-malo'}">${fmtDeltaRatio(f.ratio)}</span>`).join(' · ') || '—';
    const nTrab = bueno ? m.baten : (m.nTrab - m.baten);
    return `<tr>
      <td class="num">${i + 1}</td>
      <td><b>${descModelo(m.sku) || m.sku}</b><br><span style="color:var(--ink-suave);font-size:12px;">${m.sku}</span></td>
      <td><span class="${bueno ? 'inf-bueno' : 'inf-malo'}">${fmtDeltaRatio(m.ratio)}</span><br><span style="color:var(--ink-suave);font-size:12px;">${m.n} ciclos</span></td>
      <td class="num">${m.nTrab ? `${nTrab}/${m.nTrab}` : '—'}</td>
      <td>${fases}</td>
    </tr>`;
  };
  const cabModelo = bueno => `<thead><tr><th>#</th><th>Modelo</th><th>Tiempo vs estándar</th>
    <th>${bueno ? 'Trabajadores que lo baten' : 'Trabajadores por encima del estándar'}</th>
    <th>${bueno ? 'Fases en las que se bate' : 'Fases más lentas'}</th></tr></thead>`;

  // motivos de parada del periodo elegido, con la zona (nave/proceso) donde más tiempo se pierde por cada motivo
  const zonasNivel1 = filasZona.filter(f => f.nivel === 1).map(f => ({
    titulo: f.z.titulo, ids: new Set(estacionesDeZona(f.z.id, zonas, estaciones).map(e => e.id)) }));
  const motivosP = {};
  statsP.forEach(a => a.paradas.forEach(pa => {
    const m = motivosP[pa.cat] = motivosP[pa.cat] || { min: 0, veces: 0, zonas: {}, rend: pa.rend };
    m.min += pa.min; m.veces++;
    const z = zonasNivel1.find(zz => zz.ids.has(a.turno.estacion_id));
    if(z) m.zonas[z.titulo] = (m.zonas[z.titulo] || 0) + pa.min;
  }));
  const totalParadaInf = Object.values(motivosP).reduce((x, m) => x + m.min, 0);
  const listaMotivos = Object.entries(motivosP).sort((a, b) => b[1].min - a[1].min).slice(0, 8);
  const maxMotivo = listaMotivos.length ? listaMotivos[0][1].min : 1;
  const mP = sumaStatsInforme(statsP);
  const htmlMotivos = listaMotivos.length ? listaMotivos.map(([cat, m], i) => {
    const zTop = Object.entries(m.zonas).sort((a, b) => b[1] - a[1])[0];
    return `<tr>
      <td class="num">${i + 1}</td><td><b>${cat}</b></td><td>${m.rend ? 'Rendimiento' : 'Disponibilidad'}</td>
      <td><span class="inf-bar" style="width:140px;"><i style="width:${(m.min / maxMotivo * 100).toFixed(0)}%;background:var(--rojo)"></i></span></td>
      <td class="num">${fmtHorasMin(m.min)}</td><td class="num">${m.veces}</td>
      <td class="num">${fmtCron(m.min / m.veces)}</td>
      <td class="num">${totalParadaInf > 0 ? (m.min / totalParadaInf * 100).toFixed(1) : 0}%</td>
      <td>${zTop ? `${zTop[0]} <span style="color:var(--ink-suave)">(${fmtHorasMin(zTop[1])})</span>` : '—'}</td>
    </tr>`;
  }).join('') : `<tr><td colspan="9" class="vacio">Sin paradas registradas en este periodo</td></tr>`;

  const ahoraTxt = new Date().toLocaleString('es-ES', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  cont.innerHTML = `
    <div class="inf-print-cab"><b>Informe de producción · Molyn MES</b>
      Generado el ${ahoraTxt} · ${R.semana.etiqueta} y ${R.mes.etiqueta}</div>
    <h1 class="titulo-vista">Informe</h1>
    <div class="inf-grid">
      ${tarjeta('OEE global · semana anterior', R.semana.etiqueta, mSem)}
      ${tarjeta('OEE global · mes anterior', R.mes.etiqueta, mMes, extraMes)}
    </div>

    <div class="panel">
      <h2>OEE por zona</h2>
      <p class="inf-nota">Naves y procesos (no se baja a líneas ni puestos). Cada zona agrupa todos los puestos que cuelgan de ella.</p>
      <table>
        <thead><tr><th>Zona</th><th>Puestos</th><th>Semana anterior</th><th>Mes anterior</th></tr></thead>
        <tbody>${htmlZonas || '<tr><td colspan="4" class="vacio">No hay zonas definidas (Configuración → Zonas)</td></tr>'}</tbody>
      </table>
    </div>

    <div style="display:flex;align-items:center;gap:14px;margin:22px 0 12px;flex-wrap:wrap;">
      <div class="rango-btns inf-no-print" id="inf-periodo-btns">
        <button data-p="semana">Semana anterior</button>
        <button data-p="mes">Mes anterior</button>
      </div>
      <span class="inf-nota" style="margin:0;">Los apartados de paradas, trabajadores y modelos usan: <b>${per.etiqueta}</b></span>
      <button id="inf-imprimir" class="btn-moderno inf-no-print" style="margin-left:auto;width:auto;" title="Abre el diálogo de impresión: elige 'Guardar como PDF' para exportarlo">Imprimir / guardar PDF</button>
    </div>

    <div class="panel">
      <h2>Motivos de parada</h2>
      <p class="inf-nota">Sobre ${fmtHorasMin(mP.tTurno)} de turno efectivo: <b>${fmtHorasMin(mP.tParada)}</b> restan Disponibilidad
        (${mP.tTurno > 0 ? (mP.tParada / mP.tTurno * 100).toFixed(1) : 0}%) y <b>${fmtHorasMin(Math.max(totalParadaInf - mP.tParada, 0))}</b> restan Rendimiento
        (cambio de pieza y retrabajo). Tiempo perdido en retrabajo: <b>${fmtHorasMin((motivosP['RETRABAJO'] || { min: 0 }).min)}</b>.
        Se muestran los 8 motivos con más tiempo y la zona donde más se pierde por cada uno.</p>
      <table>
        <thead><tr><th>#</th><th>Motivo</th><th>Resta</th><th></th><th>Tiempo</th><th>Paradas</th><th>Media</th><th>% del total</th><th>Zona más afectada</th></tr></thead>
        <tbody>${htmlMotivos}</tbody>
      </table>
    </div>

    <div class="panel">
      <h2>Top 5 trabajadores</h2>
      <p class="inf-nota">Por OEE, con al menos 4 h de turno en el periodo. El puesto es donde más tiempo ha estado.</p>
      <table>
        <thead><tr><th>#</th><th>Trabajador</th><th>OEE</th><th>Piezas</th><th>Turno</th><th>Puesto donde más ha estado</th></tr></thead>
        <tbody>${htmlTopEmp}</tbody>
      </table>
    </div>

    <div class="panel">
      <h2>Top 5 modelos con tiempos batidos</h2>
      <p class="inf-nota">Tiempo real de cada pieza frente al estándar (tiempos de operación), con al menos ${MIN_CICLOS_MODELO} piezas en el periodo.
        "Trabajadores que lo baten" cuenta quienes, con 2 o más piezas de ese modelo, han hecho de media menos tiempo que el estándar.</p>
      <table>${cabModelo(true)}
        <tbody>${mejores.length ? mejores.map((m, i) => filaModelo(m, i, true)).join('') : '<tr><td colspan="5" class="vacio">Ningún modelo ha batido el estándar en este periodo</td></tr>'}</tbody>
      </table>
    </div>

    <div class="panel">
      <h2>Top 5 peores modelos</h2>
      <table>${cabModelo(false)}
        <tbody>${peores.length ? peores.map((m, i) => filaModelo(m, i, false)).join('') : '<tr><td colspan="5" class="vacio">Ningún modelo ha superado el estándar en este periodo</td></tr>'}</tbody>
      </table>
    </div>
  `;

  cont.querySelectorAll('#inf-periodo-btns button').forEach(b => {
    b.classList.toggle('activo', b.dataset.p === periodoInforme);
    b.onclick = () => { periodoInforme = b.dataset.p; pintarInforme(cont); };
  });
  document.getElementById('inf-imprimir').onclick = () => window.print();

  // nombres de los modelos que salen en los rankings (una consulta pequeña); repinta solo si faltaba alguno
  const skus = [...new Set([...mejores, ...peores].map(m => m.sku))].filter(k => !(datosInforme.descModelos || {})[k]);
  if(skus.length){
    sb.from('sku_raiz').select('sku_raiz, descripcion').in('sku_raiz', skus).then(({ data }) => {
      datosInforme.descModelos = datosInforme.descModelos || {};
      (data || []).forEach(d => { datosInforme.descModelos[d.sku_raiz] = d.descripcion; });
      if(vistaActiva === 'informe' && (data || []).length) pintarInforme(cont);
    });
  }
}

/* ============ VISTA: PLANTA ============ */
const SECCION_COLOR = {
  'Tapizado': '#A65A34',
  'Corte': '#4C7A5E'
};
function colorSeccion(seccion){
  return SECCION_COLOR[seccion] || '#6B8CA6';
}

let zoomPlanta = 1, lienzoEncajado = false, refrescandoPlanta = false;
let filtroEstadoPlanta = null;
let filtroNavePlanta = null; // id de la nave activa en las pills de zona (o null = todas)
const ETIQUETA_ESTADO_TILE = { produccion:'En producción', parada:'Parada', espera:'En espera', sin_turno:'Sin turno' };

/* El plano ya no usa coordenadas propias ni panorámica: las cajas de zona se dibujan por flujo
   normal (flex-wrap anidado según la jerarquía de planta_zonas), el zoom solo escala esa capa
   desde la esquina superior izquierda, y el lienzo mide siempre justo lo que ocupa el contenido
   a esa escala (nunca se queda una cuadrícula vacía de sobra). */
const ZOOM_MIN = 0.3, ZOOM_MAX = 2;

function aplicarTransformPlanta(){
  const capa = document.getElementById('lienzo-capa');
  const lienzo = document.getElementById('lienzo-planta');
  if(!capa || !lienzo) return;
  capa.style.transform = `scale(${zoomPlanta})`;
  capa.classList.toggle('compacto', zoomPlanta < 0.5);
  const paso = 24 * zoomPlanta;
  lienzo.style.backgroundSize = `${paso}px ${paso}px`;
  const val = document.getElementById('zoom-valor');
  if(val) val.textContent = Math.round(zoomPlanta * 100) + '%';
  lienzo.style.height = Math.max(capa.scrollHeight * zoomPlanta + 24, 120) + 'px';
}

function fijarZoomPlanta(nuevo){
  zoomPlanta = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, nuevo));
  aplicarTransformPlanta();
}

/* Encaja el ancho del contenido real al ancho visible: funciona igual con 20 o con 300 puestos.
   La altura nunca se fuerza: el lienzo siempre mide justo lo que ocupa el contenido (aplicarTransformPlanta). */
function encajarPlanta(){
  const lienzo = document.getElementById('lienzo-planta');
  const capa = document.getElementById('lienzo-capa');
  if(!lienzo || !capa) return;
  if(!capa.querySelector('.tile-planta, .zona-caja')){ zoomPlanta = 1; aplicarTransformPlanta(); return; }
  const rAncho = lienzo.getBoundingClientRect().width;
  const anchoContenido = capa.scrollWidth;
  const ajuste = anchoContenido > 0 ? (rAncho - 24) / anchoContenido : 1;
  zoomPlanta = Math.min(1, Math.max(ZOOM_MIN, ajuste));
  aplicarTransformPlanta();
}

function textoCronEstado(desde){
  if(!desde) return '';
  const mins = (Date.now() - new Date(desde).getTime()) / 60000;
  if(mins < 1) return 'ahora mismo';
  return 'desde hace ' + fmtCron(mins);
}

function colorOee(pct){
  if(pct >= 65) return 'var(--verde)';
  if(pct >= 40) return 'var(--ambar)';
  return 'var(--rojo)';
}

function metricasEstacion(f){
  const tDisp = Math.max(f.tiempoTurnoMin - f.tiempoParadaMin, 0.0001);
  const disp = f.tiempoTurnoMin > 0 ? Math.min((tDisp/f.tiempoTurnoMin)*100,100) : 0;
  const rend = tDisp > 0 && f.tiempoTeoricoMin > 0 ? Math.min((f.tiempoTeoricoMin/tDisp)*100,999) : 0;
  const totalCal = f.piezasBuenas;   // piezas terminadas; los retrabajos son un subconjunto de ellas
  const calidad = calidadPct(f.piezasBuenas, f.retrabajos);
  return { disp, rend, calidad, oee: (disp*rend*calidad)/10000, conTurno: f.tiempoTurnoMin > 0 };
}

/* ============ JERARQUÍA DE ZONAS (Nave > Proceso > Línea > Puesto) ============ */
/* zona_padre_id null = zona raíz (una "nave"); el nivel se deduce por profundidad en el árbol. */
function construirArbolZonas(zonas){
  const porId = {};
  (zonas || []).forEach(z => { porId[z.id] = Object.assign({}, z, { hijos: [] }); });
  const raices = [];
  Object.values(porId).forEach(z => {
    if(z.zona_padre_id && porId[z.zona_padre_id]) porId[z.zona_padre_id].hijos.push(z);
    else raices.push(z);
  });
  const ordenar = nodos => {
    nodos.sort((a,b) => (a.orden||0) - (b.orden||0) || String(a.titulo).localeCompare(String(b.titulo)));
    nodos.forEach(n => ordenar(n.hijos));
  };
  ordenar(raices);
  return raices;
}

function idsDescendientesZona(zonaId, zonas){
  const set = new Set([zonaId]);
  let cambiado = true;
  while(cambiado){
    cambiado = false;
    (zonas || []).forEach(z => {
      if(z.zona_padre_id && set.has(z.zona_padre_id) && !set.has(z.id)){ set.add(z.id); cambiado = true; }
    });
  }
  return set;
}

function estacionesDeZona(zonaId, zonas, estaciones){
  const ids = idsDescendientesZona(zonaId, zonas);
  return (estaciones || []).filter(e => e.zona_id && ids.has(e.zona_id));
}

/* Agrega un conjunto de filas de métricas (las que produce cada porX en Resumen/Planta)
   en un único bloque de disponibilidad/rendimiento/calidad/OEE. */
function agregarMetricas(filas){
  let tTurno=0, tParada=0, tTeorico=0, piezas=0, retrab=0, tRend=0, tRetr=0;
  (filas || []).forEach(f => {
    tTurno += f.tiempoTurnoMin; tParada += f.tiempoParadaMin; tTeorico += f.tiempoTeoricoMin;
    piezas += f.piezasBuenas; retrab += f.retrabajos;
    tRend += f.tiempoRendMin || 0; tRetr += f.tiempoRetrabajoMin || 0;
  });
  const tDisp = Math.max(tTurno - tParada, 0.0001);
  const disp = tTurno > 0 ? Math.min((tDisp/tTurno)*100,100) : 0;
  const rend = tDisp > 0 && tTeorico > 0 ? Math.min((tTeorico/tDisp)*100,999) : 0;
  const cal = calidadPct(piezas, retrab);
  const oee = (disp*rend*cal)/10000;
  return { tTurno, tParada, tRend, tRetr, tTeorico, piezas, retrab, disp, rend, cal, oee, conTurno: tTurno > 0 };
}

function arrancarCronometrosPlanta(){
  if(window._cronPlanta) clearInterval(window._cronPlanta);
  window._cronPlanta = setInterval(() => {
    const nodos = document.querySelectorAll('.cron-vivo');
    const grandes = document.querySelectorAll('.cron-grande');
    if(!nodos.length && !grandes.length){ clearInterval(window._cronPlanta); window._cronPlanta = null; return; }
    nodos.forEach(n => { n.textContent = textoCronEstado(n.dataset.desde); });
    grandes.forEach(n => { n.textContent = Math.round(minutosDesde(n.dataset.desde)); });
  }, 20000);
}

let estadoPrevioPlanta = {};
let arrastrandoPlanta = false;

function minutosDesde(desde){
  if(!desde) return 0;
  return Math.max(0, (Date.now() - new Date(desde).getTime()) / 60000);
}

function pintarBandaNave(band, filas, estadoPorEstacion){
  if(!band) return;
  const m = agregarMetricas(filas);
  const conteo = { produccion:0, parada:0, espera:0, sin_turno:0 };
  filas.forEach(f => {
    const est = estadoPorEstacion[f.estacion.id] || { estado:'sin_turno' };
    conteo[est.estado] = (conteo[est.estado] || 0) + 1;
  });
  const conTurno = filas.filter(f => estadoPorEstacion[f.estacion.id]).length;
  const critico = filas.slice().sort((a,b)=>b.tiempoParadaMin-a.tiempoParadaMin)[0];
  const criticoParado = critico && critico.tiempoParadaMin > 0.5;
  const enParada = conteo.parada || 0;

  band.innerHTML = `
    <div class="nave-celda">
      <div class="t">OEE de la nave ahora</div>
      <div class="v" style="color:${m.tTurno>0 ? (m.oee>=65?'#3DDC84':m.oee>=40?'#F5C24B':'#FF6C86') : '#fff'}">${m.tTurno>0?m.oee.toFixed(1):'—'}<small>%</small></div>
      <div class="s">Disp ${m.disp.toFixed(0)}% · Rend ${m.rend.toFixed(0)}% · Cal ${m.cal.toFixed(0)}%</div>
    </div>
    <div class="nave-celda">
      <div class="t">Puestos en marcha</div>
      <div class="v">${conteo.produccion||0}<small>de ${conTurno} con turno</small></div>
      <div class="s">${m.piezas} piezas buenas hoy</div>
    </div>
    <div class="nave-celda ${enParada ? 'critica' : ''}">
      <div class="t">Parada acumulada hoy</div>
      <div class="v">${fmtCron(m.tParada)}</div>
      <div class="s">${enParada} ${enParada===1?'puesto parado':'puestos parados'} ahora mismo</div>
    </div>
    <div class="nave-celda ${criticoParado ? 'critica' : ''}">
      <div class="t">Puesto más crítico</div>
      <div class="v" style="font-size:24px;">${criticoParado ? critico.estacion.codigo : '—'}</div>
      <div class="s">${criticoParado ? fmtCron(critico.tiempoParadaMin) + ' de parada · ' + (critico.estacion.seccion || '') : 'Sin paradas relevantes'}</div>
    </div>
    <div class="nave-refresco"><i></i></div>
  `;
}

function aplicarFiltroPlanta(){
  document.querySelectorAll('#lienzo-capa .tile-planta').forEach(t => {
    t.classList.toggle('apagado', !!filtroEstadoPlanta && t.dataset.estado !== filtroEstadoPlanta);
  });
  document.querySelectorAll('.leyenda-chip').forEach(c => {
    c.classList.toggle('activo', c.dataset.estado === filtroEstadoPlanta);
  });
}

function pintarLeyendaPlanta(conteo){
  const cont = document.getElementById('leyenda-estados');
  if(!cont) return;
  cont.innerHTML = ['produccion','parada','espera','sin_turno'].map(e => `
    <button class="leyenda-chip ${filtroEstadoPlanta===e?'activo':''}" data-estado="${e}" title="Ver solo ${ETIQUETA_ESTADO_TILE[e]}">
      <span class="marca-estado ${e}"></span><span class="cifra">${conteo[e]||0}</span>${ETIQUETA_ESTADO_TILE[e]}
    </button>`).join('');
  cont.querySelectorAll('.leyenda-chip').forEach(c => {
    c.onclick = () => {
      filtroEstadoPlanta = filtroEstadoPlanta === c.dataset.estado ? null : c.dataset.estado;
      aplicarFiltroPlanta();
    };
  });
}

function configurarZoomPanPlanta(){
  const lienzo = document.getElementById('lienzo-planta');
  if(!lienzo || lienzo.dataset.zoomListo) return;
  lienzo.dataset.zoomListo = '1';

  document.getElementById('zoom-menos').onclick = () => fijarZoomPlanta(zoomPlanta - 0.15);
  document.getElementById('zoom-mas').onclick = () => fijarZoomPlanta(zoomPlanta + 0.15);
  document.getElementById('zoom-ajustar').onclick = encajarPlanta;
}

async function renderPlanta(cont){
  if(!refrescandoPlanta){ lienzoEncajado = false; estadoPrevioPlanta = {}; }
  refrescandoPlanta = false;
  cont.innerHTML = `
    <h1 class="titulo-vista">Planta</h1>
    <p class="planta-intro">Pulsa un puesto para ver su detalle. El plano se dibuja según la jerarquía de Configuración → Zonas y se refresca solo cada 15 s.</p>
    <div class="planta-barra">
      <div class="zona-pills" id="zona-pills"></div>
      <div class="planta-acciones">
        <div class="leyenda" id="leyenda-estados"></div>
        <div class="zoom-ctrl">
          <button id="zoom-menos" title="Alejar">−</button>
          <button class="zoom-valor" id="zoom-valor">100%</button>
          <button id="zoom-mas" title="Acercar">+</button>
          <span class="sep"></span>
          <button id="zoom-ajustar" title="Ver toda la planta">Ajustar</button>
        </div>
      </div>
    </div>
    <div id="lienzo-planta" class="lienzo-planta"><div class="lienzo-capa" id="lienzo-capa"></div></div>
  `;

  await cargarCatalogos();
  await cerrarTurnosInactivos();
  const { desde, hasta } = rangoFechas('hoy');

  const [{ data: estaciones }, { data: turnos }] = await Promise.all([
    sb.from('estaciones').select('id, codigo, seccion, proceso_id, zona_id').eq('activa', true).order('codigo'),
    sbTodo(() => sb.from('turnos').select('id, estacion_id, turno_tipo_id, hora_inicio, hora_fin')
      .gte('hora_inicio', desde.toISOString()).lt('hora_inicio', hasta.toISOString())
      .order('id', { ascending: true })).then(data => ({ data }))
  ]);

  const turnoIds = (turnos || []).map(t => t.id);
  let eventos = [];
  if(turnoIds.length){
    eventos = await sbTodoIn(trozo => sb.from('eventos_produccion')
      .select('turno_id, tipo_evento, motivo_parada_id, sku_raiz, proceso_id, cantidad_pza, ts')
      .in('turno_id', trozo)
      .order('ts', { ascending: true }).order('id', { ascending: true }), turnoIds);
  }
  const eventosPorTurno = {};
  eventos.forEach(e => { (eventosPorTurno[e.turno_id] = eventosPorTurno[e.turno_id] || []).push(e); });

  const porEstacion = {};
  (estaciones || []).forEach(es => {
    porEstacion[es.id] = { estacion:es, tiempoTurnoMin:0, tiempoParadaMin:0, tiempoRendMin:0, tiempoRetrabajoMin:0, piezasBuenas:0, retrabajos:0, tiempoTeoricoMin:0 };
  });
  const finRangoMs = Math.min(Date.now(), hasta.getTime());

  (turnos || []).forEach(turno => {
    const acc = porEstacion[turno.estacion_id];
    if(!acc) return;
    const inicioMs = new Date(turno.hora_inicio).getTime();
    const finMs = turno.hora_fin ? Math.min(new Date(turno.hora_fin).getTime(), finRangoMs) : finRangoMs;
    acc.tiempoTurnoMin += minutosTurnoEfectivos(turno, inicioMs, finMs);

    const evs = eventosPorTurno[turno.id] || [];
    let paradaAbierta = null;
    evs.forEach(e => {
      const ts = new Date(e.ts).getTime();
      if(e.tipo_evento === 'ciclo_fin'){
        acc.piezasBuenas += (e.cantidad_pza || 1);
        const key = `${e.sku_raiz}|${e.proceso_id}`;
        const tMin = tiempoPorSkuProceso[key];
        if(tMin) acc.tiempoTeoricoMin += tMin;
      }
      if(e.tipo_evento === 'retrabajo') acc.retrabajos += (e.cantidad_pza || 1);
      if(e.tipo_evento === 'parada_inicio') paradaAbierta = { ts, motivoId: e.motivo_parada_id };
      if(e.tipo_evento === 'parada_fin' && paradaAbierta){
        acumularParada(acc, paradaAbierta.motivoId, (ts - paradaAbierta.ts) / 60000);
        paradaAbierta = null;
      }
    });
    if(paradaAbierta){
      const dur = (finMs - paradaAbierta.ts) / 60000;
      if(dur > 0) acumularParada(acc, paradaAbierta.motivoId, dur);
    }
  });

  const { data: turnosAbiertos } = await sb.from('turnos').select('id, estacion_id').is('hora_fin', null);
  const estadoPorEstacion = {};
  if(turnosAbiertos && turnosAbiertos.length){
    const idsAbiertos = turnosAbiertos.map(t => t.id);
    const ultimosEventos = await sbTodoIn(trozo => sb.from('eventos_produccion')
      .select('turno_id, tipo_evento, motivo_parada_id, sku_raiz, ot_numero, ts').in('turno_id', trozo)
      .order('ts', { ascending: false }).order('id', { ascending: false }), idsAbiertos);
    const ultimoPorTurno = {};
    (ultimosEventos || []).forEach(e => { if(!(e.turno_id in ultimoPorTurno)) ultimoPorTurno[e.turno_id] = e; });
    turnosAbiertos.forEach(t => {
      const ult = ultimoPorTurno[t.id];
      if(!ult){ estadoPorEstacion[t.estacion_id] = { estado:'espera' }; return; }
      if(ult.tipo_evento === 'ciclo_inicio') estadoPorEstacion[t.estacion_id] = { estado:'produccion', sku: ult.sku_raiz, ot: ult.ot_numero, desde: ult.ts };
      else if(ult.tipo_evento === 'parada_inicio') estadoPorEstacion[t.estacion_id] = { estado:'parada', categoria: motivosPorId[ult.motivo_parada_id] || '', sku: ult.sku_raiz, ot: ult.ot_numero, desde: ult.ts };
      else estadoPorEstacion[t.estacion_id] = { estado:'espera', sku: ult.sku_raiz, ot: ult.ot_numero, desde: ult.ts };
    });
  }

  const filas = Object.values(porEstacion);
  const { data: zonas } = await sb.from('planta_zonas').select('*');
  const raicesZonas = construirArbolZonas(zonas || []);

  function pintarPills(){
    const pillsCont = document.getElementById('zona-pills');
    if(!pillsCont) return;
    const todas = `<div class="zona-pill ${!filtroNavePlanta?'activo':''}" data-nave="">Todas las naves</div>`;
    const resto = raicesZonas.map(n => `<div class="zona-pill ${filtroNavePlanta===n.id?'activo':''}" data-nave="${n.id}"><span class="punto"></span>${n.titulo}</div>`).join('');
    pillsCont.innerHTML = todas + resto;
    pillsCont.querySelectorAll('.zona-pill').forEach(p => {
      p.onclick = () => {
        filtroNavePlanta = p.dataset.nave || null;
        pintarPills();
        pintarLienzo();
      };
    });
  }

  /* Marca de tile: código del puesto + estado */
  function tileHtml(f){
    const est = estadoPorEstacion[f.estacion.id] || { estado:'sin_turno' };
    const m = metricasEstacion(f);
    const cambioEstado = estadoPrevioPlanta[f.estacion.id] && estadoPrevioPlanta[f.estacion.id] !== est.estado;
    estadoPrevioPlanta[f.estacion.id] = est.estado;
    return `
      <div class="tile-planta ${cambioEstado ? 'destello' : ''}" data-estado="${est.estado}" data-estacion-id="${f.estacion.id}">
        <div class="tile-codigo">${f.estacion.codigo}<span class="tile-seccion">${f.estacion.seccion || ''}</span></div>
        <span class="estado-badge ${est.estado}"><span class="punto"></span>${etiquetaEstadoCorta(est.estado, est.categoria)}</span>
        ${est.estado === 'parada' ? `<div class="tile-parada">
          <div class="min"><span class="cron-grande" data-desde="${est.desde || ''}">${Math.round(minutosDesde(est.desde))}</span><small>min parado</small></div>
          <div class="motivo">${est.categoria || 'Motivo sin registrar'}</div>
        </div>` : ''}
        ${est.desde ? `<div class="tile-cron cron-vivo" data-desde="${est.desde}">${textoCronEstado(est.desde)}</div>` : ''}
        ${est.sku ? `<div class="tile-sku">${escHtml(est.sku)}</div>` : ''}
        <div class="tile-oee">
          <div class="tile-oee-cab"><span>OEE hoy</span><span class="val">${m.conTurno ? m.oee.toFixed(0)+'%' : '—'}</span></div>
          <div class="tile-oee-fondo"><div class="tile-oee-barra" style="width:${m.conTurno ? Math.min(m.oee,100).toFixed(0) : 0}%;background:${colorOee(m.oee)};"></div></div>
        </div>
      </div>`;
  }

  /* Contenido de una zona: sus zonas-hijas anidadas + los puestos asignados directamente a ella */
  function contenidoZonaHtml(zona, profundidad){
    const hijosHtml = (zona.hijos || []).map(h => nodoZonaHtml(h, profundidad + 1)).join('');
    const estacionesDirectas = filas.filter(f => f.estacion.zona_id === zona.id);
    const tilesHtml = estacionesDirectas.map(f => tileHtml(f)).join('');
    return hijosHtml + tilesHtml;
  }

  /* Caja de zona recursiva (profundidad 1 = proceso, 2+ = línea...). La nave (profundidad 0)
     no se envuelve en su propia caja: su cabecera ya la pone nave-bloque-titulo/nave-band. */
  function nodoZonaHtml(zona, profundidad){
    const filasAgregadas = estacionesDeZona(zona.id, zonas || [], estaciones || []).map(e => porEstacion[e.id]).filter(Boolean);
    const m = agregarMetricas(filasAgregadas);
    const kpiTxt = m.tTurno > 0
      ? `OEE ${m.oee.toFixed(0)}% · Disp ${m.disp.toFixed(0)}% · Rend ${m.rend.toFixed(0)}% · Cal ${m.cal.toFixed(0)}%`
      : 'Sin turnos hoy';
    return `
      <div class="zona-caja zona-prof-${profundidad}">
        <div class="zona-caja-cabecera">
          <span class="zona-caja-titulo">${zona.titulo}</span>
          <span class="zona-caja-kpi">${kpiTxt}</span>
        </div>
        <div class="zona-caja-cuerpo">${contenidoZonaHtml(zona, profundidad)}</div>
      </div>`;
  }

  function pintarLienzo(){
    const lienzo = document.getElementById('lienzo-capa');
    const conteo = { produccion:0, parada:0, espera:0, sin_turno:0 };
    filas.forEach(f => {
      const est = estadoPorEstacion[f.estacion.id] || { estado:'sin_turno' };
      conteo[est.estado] = (conteo[est.estado] || 0) + 1;
    });

    const navesVisibles = filtroNavePlanta ? raicesZonas.filter(n => n.id === filtroNavePlanta) : raicesZonas;
    const bloquesNaveHtml = navesVisibles.map((nave) => `
      <div class="nave-bloque">
        <div class="nave-bloque-titulo">${nave.titulo}</div>
        <div class="nave-band" id="nave-band-${nave.id}"></div>
        <div class="zona-caja-cuerpo nave-cuerpo">${contenidoZonaHtml(nave, 0)}</div>
      </div>`).join('');

    const sinZona = filtroNavePlanta ? [] : filas.filter(f => !f.estacion.zona_id);
    const sinZonaHtml = sinZona.length ? `
      <div class="zona-caja zona-sin-asignar">
        <div class="zona-caja-cabecera">
          <span class="zona-caja-titulo">Sin zona asignada</span>
          <span class="zona-caja-kpi">${sinZona.length} ${sinZona.length===1?'puesto':'puestos'} por ubicar en Configuración → Zonas</span>
        </div>
        <div class="zona-caja-cuerpo">${sinZona.map(f => tileHtml(f)).join('')}</div>
      </div>` : '';

    lienzo.innerHTML = bloquesNaveHtml + sinZonaHtml;

    lienzo.querySelectorAll('.tile-planta[data-estacion-id]').forEach(tile => {
      const f = porEstacion[tile.dataset.estacionId];
      if(!f) return;
      tile.addEventListener('click', () => {
        const est = estadoPorEstacion[f.estacion.id] || { estado:'sin_turno' };
        pintarDetallePlanta(f, est);
        document.querySelectorAll('.tile-planta').forEach(t => t.classList.remove('activo'));
        tile.classList.add('activo');
      });
    });

    navesVisibles.forEach((nave) => {
      const filasNave = estacionesDeZona(nave.id, zonas || [], estaciones || []).map(e => porEstacion[e.id]).filter(Boolean);
      pintarBandaNave(document.getElementById(`nave-band-${nave.id}`), filasNave, estadoPorEstacion);
    });

    pintarLeyendaPlanta(conteo);
    aplicarFiltroPlanta();
    arrancarCronometrosPlanta();
    if(!lienzoEncajado){ lienzoEncajado = true; requestAnimationFrame(encajarPlanta); }
    else aplicarTransformPlanta();
  }

  pintarPills();
  pintarLienzo();
  configurarZoomPanPlanta();

  if(window._refrescoPlanta) clearInterval(window._refrescoPlanta);
  window._refrescoPlanta = setInterval(() => {
    if(vistaActiva !== 'planta' || !document.getElementById('lienzo-capa')){
      clearInterval(window._refrescoPlanta); window._refrescoPlanta = null; return;
    }
    if(arrastrandoPlanta || document.querySelector('.detalle-overlay.abierto')) return;
    refrescandoPlanta = true;
    renderPlanta(document.getElementById('contenido'));
  }, 15000);
}

async function pintarDetallePlanta(f, est){
  const tDisp = Math.max(f.tiempoTurnoMin - f.tiempoParadaMin, 0.0001);
  const disp = f.tiempoTurnoMin > 0 ? Math.min((tDisp/f.tiempoTurnoMin)*100,100) : 0;
  const rend = tDisp > 0 && f.tiempoTeoricoMin > 0 ? Math.min((f.tiempoTeoricoMin/tDisp)*100,999) : 0;
  const totalCal = f.piezasBuenas;   // piezas terminadas; los retrabajos son un subconjunto de ellas
  const calidad = calidadPct(f.piezasBuenas, f.retrabajos);
  const oee = (disp*rend*calidad)/10000;

  const etiquetaEstado = {
    produccion:'En producción', parada:'Parada'+(est.categoria?` · ${est.categoria}`:''),
    espera:'En espera', sin_turno:'Sin turno activo'
  }[est.estado];

  const [infoOt, historial] = await Promise.all([
    cargarInfoOTPlanta(est.ot),
    cargarHistorialEstacion(f.estacion.id)
  ]);

  const fichaOt = infoOt ? `
    <div class="ficha-ot-det" style="margin-bottom:18px;padding:16px 18px;">
      <div style="font-size:12px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--ink-suave);">OT ${escHtml(infoOt.numero_ot)}</div>
      <div style="font-weight:600;font-size:16px;margin-top:2px;">${escHtml(infoOt.descripcion || '(sin descripción)')}</div>
      <div style="font-size:13px;color:var(--ink-suave);margin-top:6px;line-height:1.7;">
        SKU original: <b>${escHtml(infoOt.sku_original || '—')}</b><br>
        Código de programa: <b>${escHtml(infoOt.codigo_programa || '—')}</b><br>
        Color: <b>${escHtml(infoOt.color || '—')}</b><br>
        Fecha de vencimiento: <b>${fmtFechaEs(infoOt.fecha_vencimiento) || '—'}</b>
      </div>
    </div>` : (est.sku ? `<div style="margin-bottom:18px;font-size:14px;">Referencia en curso: <strong>${escHtml(est.sku)}</strong></div>` : '');

  const filasHistorial = historial.map(h => `
    <tr>
      <td>${new Date(h.ts).toLocaleString('es-ES', { day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit' })}</td>
      <td>${escHtml(h.ot_numero || '—')}</td>
      <td>${escHtml(h.sku_raiz || '—')}</td>
    </tr>`).join('');
  const historialHtml = `
    <div style="margin-top:22px;">
      <div style="font-size:12px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--ink-suave);margin-bottom:8px;">Últimas piezas terminadas aquí</div>
      ${historial.length ? `
        <table style="width:100%;font-size:13px;border-collapse:collapse;">
          <thead><tr style="color:var(--ink-suave);text-align:left;"><th style="padding-bottom:4px;">Hora</th><th style="padding-bottom:4px;">OT</th><th style="padding-bottom:4px;">Referencia</th></tr></thead>
          <tbody>${filasHistorial}</tbody>
        </table>` : `<div style="font-size:13px;color:var(--ink-suave);">Sin piezas registradas todavía en este puesto.</div>`}
    </div>`;

  const panel = document.getElementById('detalle-planta');
  panel.innerHTML = `
    <button class="detalle-cerrar" id="btn-cerrar-detalle">✕</button>
    <h2 style="margin-top:6px;">${f.estacion.codigo} <span style="font-weight:400;color:var(--ink-suave);font-size:14px;">· ${f.estacion.seccion}</span></h2>
    <div style="display:flex;align-items:center;gap:8px;margin-bottom:18px;">
      <span class="estado-dot ${est.estado}"></span><strong>${etiquetaEstado}</strong>
      ${est.desde ? `<span style="color:var(--ink-suave);font-size:12.5px;">${textoCronEstado(est.desde)}</span>` : ''}
    </div>
    ${fichaOt}
    <div class="kpi-row" style="grid-template-columns:repeat(2,1fr);">
      <div class="kpi"><div class="label">Piezas hoy</div><div class="valor">${f.piezasBuenas}</div></div>
      <div class="kpi"><div class="label">OEE hoy</div><div class="valor">${f.tiempoTurnoMin>0?oee.toFixed(1)+'%':'—'}</div></div>
      <div class="kpi"><div class="label">Disponibilidad</div><div class="valor">${f.tiempoTurnoMin>0?disp.toFixed(1)+'%':'—'}</div></div>
      <div class="kpi"><div class="label">Rendimiento</div><div class="valor">${f.tiempoTeoricoMin>0?rend.toFixed(1)+'%':'—'}</div></div>
    </div>
    ${historialHtml}
  `;
  panel.classList.add('abierto');
  document.getElementById('btn-cerrar-detalle').onclick = cerrarDetallePlanta;
}

/* ============ VISTA: CONFIGURACIÓN ============ */
let configTab = 'turnos';
let esSuperadmin = false;

async function renderConfiguracion(cont){
  cont.innerHTML = `
    <h1 class="titulo-vista">Configuración</h1>
    <div class="rango-btns" id="config-tabs" style="margin-bottom:20px;">
      <button data-tab="turnos">Turnos</button>
      <button data-tab="motivos">Motivos de parada</button>
      <button data-tab="metas">Metas</button>
      <button data-tab="setup">Setup estándar</button>
      <button data-tab="trabajadores">Trabajadores</button>
      <button data-tab="puestos">Puestos</button>
      <button data-tab="zonas">Zonas</button>
      <button data-tab="ordenes">Órdenes (OT)</button>
      <button data-tab="descripciones">Nombres de artículos</button>
      <button data-tab="etiquetas">Etiquetas</button>
      <button data-tab="qr">QR de puestos</button>
      <button data-tab="qrop">QR de operarios</button>
      ${esSuperadmin ? '<button data-tab="cuentas">Cuentas</button>' : ''}
      <button data-tab="miclave">Mi contraseña</button>
    </div>
    <div id="config-cuerpo"><div class="vacio">Cargando...</div></div>
  `;
  document.querySelectorAll('#config-tabs button').forEach(b => {
    b.onclick = () => { configTab = b.dataset.tab; pintarTabConfig(); };
  });
  pintarTabConfig();
}

function pintarTabConfig(){
  document.querySelectorAll('#config-tabs button').forEach(b => b.classList.toggle('activo', b.dataset.tab === configTab));
  const cuerpo = document.getElementById('config-cuerpo');
  if(configTab === 'turnos') return renderConfigTurnos(cuerpo);
  if(configTab === 'motivos') return renderConfigMotivos(cuerpo);
  if(configTab === 'metas') return renderConfigMetas(cuerpo);
  if(configTab === 'setup') return renderConfigSetup(cuerpo);
  if(configTab === 'trabajadores') return renderConfigTrabajadores(cuerpo);
  if(configTab === 'puestos') return renderConfigPuestos(cuerpo);
  if(configTab === 'zonas') return renderConfigZonas(cuerpo);
  if(configTab === 'ordenes') return renderConfigOrdenes(cuerpo);
  if(configTab === 'descripciones') return renderConfigDescripciones(cuerpo);
  if(configTab === 'etiquetas') return renderConfigEtiquetas(cuerpo);
  if(configTab === 'qr') return renderConfigQR(cuerpo);
  if(configTab === 'qrop') return renderConfigQROperarios(cuerpo);
  if(configTab === 'cuentas') return renderConfigCuentas(cuerpo);
  if(configTab === 'miclave') return renderConfigMiClave(cuerpo);
}

/* ---- Turnos ---- */
async function renderConfigTurnos(cont){
  cont.innerHTML = `<div class="vacio">Cargando...</div>`;
  const { data: turnos } = await sb.from('turnos_tipo').select('*').order('id');
  cont.innerHTML = `
    <div class="panel">
      <h2>Tipos de turno</h2>
      <table>
        <thead><tr><th>Nombre</th><th>Hora inicio</th><th>Hora fin</th><th>Extra</th><th>Parada programada (min)</th><th></th></tr></thead>
        <tbody>${(turnos||[]).length ? turnos.map(t => `
          <tr>
            <td>${t.nombre}</td>
            <td>${t.hora_inicio_std || '—'}</td>
            <td>${t.hora_fin_std || '—'}</td>
            <td>${t.es_extra ? 'Sí' : 'No'}</td>
            <td><input type="number" min="0" step="5" style="width:90px;" value="${t.parada_programada_min ?? 0}" data-pausa="${t.id}" title="Comida u otra parada obligatoria: no cuenta como tiempo efectivo de turno"></td>
            <td><button class="btn-moderno" data-borrar="${t.id}">Eliminar</button></td>
          </tr>
        `).join('') : `<tr><td colspan="6" class="vacio">Sin tipos de turno todavía</td></tr>`}</tbody>
      </table>
    </div>
    <div class="panel">
      <h2>Añadir tipo de turno</h2>
      <div class="campo-config" style="display:grid;grid-template-columns:repeat(5,1fr);gap:14px;align-items:end;">
        <div><label>Nombre</label><input id="nt-nombre" type="text" placeholder="ej. Turno 3"></div>
        <div><label>Parada programada (min)</label><input id="nt-pausa" type="number" min="0" step="5" value="30"></div>
        <div><label>Hora inicio</label><input id="nt-inicio" type="time"></div>
        <div><label>Hora fin</label><input id="nt-fin" type="time"></div>
        <div><label><input id="nt-extra" type="checkbox">Es turno extra (horario variable)</label></div>
      </div>
      <button class="btn-moderno primario" id="btn-add-turno" style="margin-top:16px;">+ Añadir</button>
    </div>
  `;
  cont.querySelectorAll('[data-pausa]').forEach(inp => {
    inp.onchange = async () => {
      const min = Math.max(0, parseInt(inp.value, 10) || 0);
      const { error } = await sb.from('turnos_tipo').update({ parada_programada_min: min }).eq('id', inp.dataset.pausa);
      if(error){ alert('Error (¿has ejecutado el SQL de parada_programada_min?): ' + error.message); return; }
      pausaPorTipo[inp.dataset.pausa] = min;
    };
  });
  cont.querySelectorAll('[data-borrar]').forEach(b => {
    b.onclick = async () => {
      if(!confirm('¿Eliminar este tipo de turno?')) return;
      const { error } = await sb.from('turnos_tipo').delete().eq('id', b.dataset.borrar);
      if(error){ alert('Error: ' + error.message); return; }
      renderConfigTurnos(cont);
    };
  });
  document.getElementById('btn-add-turno').onclick = async () => {
    const nombre = document.getElementById('nt-nombre').value.trim();
    if(!nombre){ alert('Ponle un nombre.'); return; }
    const esExtra = document.getElementById('nt-extra').checked;
    const inicio = document.getElementById('nt-inicio').value || null;
    const fin = document.getElementById('nt-fin').value || null;
    const { error } = await sb.from('turnos_tipo').insert({
      nombre, hora_inicio_std: esExtra ? null : inicio, hora_fin_std: esExtra ? null : fin, es_extra: esExtra,
      parada_programada_min: esExtra ? 0 : Math.max(0, parseInt(document.getElementById('nt-pausa').value, 10) || 0)
    });
    if(error){ alert('Error: ' + error.message); return; }
    renderConfigTurnos(cont);
  };
}

/* ---- Motivos de parada ---- */
async function renderConfigMotivos(cont){
  cont.innerHTML = `<div class="vacio">Cargando...</div>`;
  const { data: motivos } = await sb.from('motivos_parada').select('*').order('id');
  cont.innerHTML = `
    <div class="panel">
      <h2>Motivos de parada</h2>
      <table>
        <thead><tr><th>Categoría</th><th>Subtipo</th><th>Requiere comentario</th><th>Resta</th><th></th></tr></thead>
        <tbody>${(motivos||[]).length ? motivos.map(m => `
          <tr>
            <td>${m.categoria}</td>
            <td>${m.subtipo || '—'}</td>
            <td>${m.requiere_comentario ? 'Sí' : 'No'}</td>
            <td><select data-afecta="${m.id}" style="padding:6px 8px;font-size:12.5px;">
              <option value="disponibilidad" ${(m.afecta_a || (MOTIVOS_RENDIMIENTO_POR_DEFECTO.includes(m.categoria) ? 'rendimiento' : 'disponibilidad')) === 'disponibilidad' ? 'selected' : ''}>Disponibilidad</option>
              <option value="rendimiento" ${(m.afecta_a || (MOTIVOS_RENDIMIENTO_POR_DEFECTO.includes(m.categoria) ? 'rendimiento' : 'disponibilidad')) === 'rendimiento' ? 'selected' : ''}>Rendimiento</option></select></td>
            <td><button class="btn-moderno" data-borrar="${m.id}">Eliminar</button></td>
          </tr>
        `).join('') : `<tr><td colspan="5" class="vacio">Sin motivos todavía</td></tr>`}</tbody>
      </table>
    </div>
    <div class="panel">
      <h2>Añadir motivo</h2>
      <div class="campo-config" style="display:grid;grid-template-columns:repeat(4,1fr);gap:14px;align-items:end;">
        <div><label>Categoría</label><input id="mp-categoria" type="text" placeholder="ej. AVERÍA MÁQUINA"></div>
        <div><label>Resta</label><select id="mp-afecta"><option value="disponibilidad" selected>Disponibilidad (parada)</option><option value="rendimiento">Rendimiento (trabajo sin valor)</option></select></div>
        <div><label>Subtipo (opcional)</label><input id="mp-subtipo" type="text"></div>
        <div><label><input id="mp-comentario" type="checkbox">Requiere comentario</label></div>
      </div>
      <button class="btn-moderno primario" id="btn-add-motivo" style="margin-top:16px;">+ Añadir</button>
    </div>
  `;
  cont.querySelectorAll('[data-afecta]').forEach(sel => {
    sel.onchange = async () => {
      const { error } = await sb.from('motivos_parada').update({ afecta_a: sel.value }).eq('id', sel.dataset.afecta);
      if(error){ alert('Error (¿has ejecutado el SQL de afecta_a?): ' + error.message); return; }
      motivosAfecta[sel.dataset.afecta] = sel.value;
    };
  });
  cont.querySelectorAll('[data-borrar]').forEach(b => {
    b.onclick = async () => {
      if(!confirm('¿Eliminar este motivo?')) return;
      const { error } = await sb.from('motivos_parada').delete().eq('id', b.dataset.borrar);
      if(error){ alert('Error: ' + error.message); return; }
      renderConfigMotivos(cont);
    };
  });
  document.getElementById('btn-add-motivo').onclick = async () => {
    const categoria = document.getElementById('mp-categoria').value.trim().toUpperCase();
    if(!categoria){ alert('Ponle una categoría.'); return; }
    const subtipo = document.getElementById('mp-subtipo').value.trim() || null;
    const requiereComentario = document.getElementById('mp-comentario').checked;
    const { error } = await sb.from('motivos_parada').insert({ categoria, subtipo, requiere_comentario: requiereComentario, afecta_a: document.getElementById('mp-afecta').value });
    if(error){ alert('Error: ' + error.message); return; }
    renderConfigMotivos(cont);
  };
}

/* ---- Setup estándar por proceso ---- */
async function renderConfigSetup(cont){
  cont.innerHTML = `<div class="vacio">Cargando...</div>`;
  const { data: procesos, error } = await sb.from('procesos').select('id, nombre, setup_estandar_seg').order('id');
  if(error){
    cont.innerHTML = `<div class="panel"><div class="vacio">Falta la columna setup_estandar_seg en la tabla procesos — ejecuta el SQL que te he dejado en el chat.</div></div>`;
    return;
  }
  cont.innerHTML = `
    <div class="panel">
      <h2>Setup estándar por proceso</h2>
      <p style="font-family:var(--sans);font-size:13px;color:var(--ink-suave);margin-top:-8px;margin-bottom:18px;">
        Segundos que se consideran "normales" en cada cambio de pieza. Se usan en el indicador
        <b>Producido / Objetivo hasta ahora</b> del monitor de estación: el tiempo de cambio que pase del
        estándar no se descuenta del objetivo, así que se nota como retraso. Si se deja vacío, todas las paradas
        de cambio descuentan tiempo como cualquier otra parada.
      </p>
      <table>
        <thead><tr><th>Proceso</th><th>Setup estándar (segundos)</th><th></th></tr></thead>
        <tbody>${(procesos||[]).map(p => `
          <tr>
            <td>${p.nombre}</td>
            <td class="campo-config"><input type="number" min="0" step="5" placeholder="sin definir" value="${p.setup_estandar_seg ?? ''}" class="input-setup" data-id="${p.id}" style="width:130px;"></td>
            <td><button class="btn-moderno" data-guardar-setup="${p.id}">Guardar</button></td>
          </tr>
        `).join('')}</tbody>
      </table>
    </div>
  `;
  cont.querySelectorAll('[data-guardar-setup]').forEach(b => {
    b.onclick = async () => {
      const input = cont.querySelector(`.input-setup[data-id="${b.dataset.guardarSetup}"]`);
      const txt = input.value.trim();
      const valor = txt === '' ? null : parseInt(txt, 10);
      if(valor !== null && (isNaN(valor) || valor < 0)){ alert('Valor no válido.'); return; }
      const { error } = await sb.from('procesos').update({ setup_estandar_seg: valor }).eq('id', b.dataset.guardarSetup);
      if(error){ alert('Error: ' + error.message); return; }
      b.textContent = 'Guardado ✓';
      setTimeout(() => { b.textContent = 'Guardar'; }, 1500);
    };
  });
}

/* ---- Etiquetas con código de barras (Code 128 del número de OT) ---- */
let etqDatos = null;          // { ordenes, desc }
let etqSeleccion = new Set(); // claves de las OT marcadas
let etqImpresas = {};         // clave -> { impresa_at, copias }; null si falta la tabla etiquetas_impresas

/* Marca (o desmarca) como impresas las OT indicadas. Se guarda en la tabla etiquetas_impresas, que no se
   vacía al subir un Excel nuevo (a diferencia de ordenes). */
async function etqMarcar(ordenesSel, impresa, copiasPorClave){
  if(etqImpresas === null){ alert('Falta crear la tabla etiquetas_impresas en Supabase (mira el SQL que te dejé en el chat).'); return; }
  const claves = ordenesSel.map(etqClave);
  if(impresa){
    const ahora = new Date().toISOString();
    const filas = ordenesSel.map(o => ({ clave: etqClave(o), numero_ot: o.numero_ot, impresa_at: ahora, copias: (copiasPorClave || {})[etqClave(o)] ?? null }));
    for(let i = 0; i < filas.length; i += 500){
      const { error } = await sb.from('etiquetas_impresas').upsert(filas.slice(i, i + 500), { onConflict: 'clave' });
      if(error){ alert('No se pudo guardar el estado de impresión: ' + error.message); return; }
    }
    filas.forEach(f => { etqImpresas[f.clave] = { impresa_at: f.impresa_at, copias: f.copias }; });
  } else {
    for(let i = 0; i < claves.length; i += 100){
      const { error } = await sb.from('etiquetas_impresas').delete().in('clave', claves.slice(i, i + 100));
      if(error){ alert('No se pudo guardar el estado de impresión: ' + error.message); return; }
    }
    claves.forEach(c => { delete etqImpresas[c]; });
  }
  if(window.__etqRepintar) window.__etqRepintar();
}
const etqClave = o => `${o.numero_ot}|${o.variante_linea || ''}|${o.producto_linea || ''}`;
const escHtml = t => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function renderConfigEtiquetas(cont){
  cont.innerHTML = `<div class="vacio">Cargando órdenes...</div>`;
  let ordenes;
  try{
    ordenes = await sbTodo(() => sb.from('ordenes')
      .select('id, numero_ot, tipo_ot, codigo_programa, producto_final, producto_linea, variante_linea, color, cantidad, fecha_vencimiento')
      .order('numero_ot', { ascending: true }).order('id', { ascending: true }));
  }catch(err){
    cont.innerHTML = `<div class="panel"><div class="vacio">Error cargando las órdenes: ${escHtml(err.message || err)}</div></div>`;
    return;
  }
  if(!ordenes.length){
    cont.innerHTML = `<div class="panel"><h2>Etiquetas</h2><div class="vacio">No hay órdenes cargadas. Sube antes el Excel en la pestaña "Órdenes (OT)".</div></div>`;
    return;
  }
  const skus = [...new Set(ordenes.map(o => o.producto_linea || o.producto_final).filter(Boolean))];
  const desc = {};
  const filasDesc = await sbTodoIn(trozo => sb.from('descripcion_articulos').select('sku, descripcion')
    .in('sku', trozo).order('sku', { ascending: true }), skus);
  filasDesc.forEach(d => { desc[d.sku] = d.descripcion; });
  etqDatos = { ordenes, desc };
  etqSeleccion = new Set();
  try{
    const imp = await sbTodo(() => sb.from('etiquetas_impresas').select('clave, impresa_at, copias').order('clave', { ascending: true }));
    etqImpresas = {};
    imp.forEach(r => { etqImpresas[r.clave] = { impresa_at: r.impresa_at, copias: r.copias }; });
  }catch(err){
    etqImpresas = null;   // la tabla aún no existe: se puede imprimir, pero no se recuerda lo impreso
  }

  const tipos = [...new Set(ordenes.map(o => o.tipo_ot).filter(Boolean))].sort();
  const programas = [...new Set(ordenes.map(o => o.codigo_programa).filter(Boolean))].sort();
  const guardado = (() => { try{ return JSON.parse(localStorage.getItem('etq_formato') || 'null'); }catch(e){ return null; } })() || {};
  const tipoPorDefecto = tipos.find(t => t.toLowerCase() === 'stock') || '';

  cont.innerHTML = `
    <div class="panel">
      <h2>Etiquetas con código de barras</h2>
      <p style="font-size:13px;color:var(--ink-suave);margin-top:-8px;">
        Genera etiquetas Code 128 con el número de OT (el mismo tipo de código que los cupones). Al escanearlas en la tablet,
        se rellena la OT y arranca el ciclo. Marca las OT y pulsa Imprimir.
      </p>
      <div class="etq-opciones">
        <div><label>Tipo de OT</label><select id="etq-tipo"><option value="">Todos</option>
          ${tipos.map(t => `<option value="${escHtml(t)}" ${t === tipoPorDefecto ? 'selected' : ''}>${escHtml(t)}</option>`).join('')}</select></div>
        <div><label>Programa</label><select id="etq-prog"><option value="">Todos</option>
          ${programas.map(t => `<option value="${escHtml(t)}">${escHtml(t)}</option>`).join('')}</select></div>
        <div><label>Estado de la etiqueta</label><select id="etq-estado">
          <option value="">Todas</option><option value="sin" selected>Sin imprimir</option><option value="impresa">Impresas</option></select></div>
        <div><label>Vence hasta</label><input type="date" id="etq-vence"></div>
        <div><label>Buscar (OT, SKU o descripción)</label><input type="text" id="etq-buscar" placeholder="OT, SKU o descripción"></div>
      </div>
      <div class="etq-lista"><table>
        <thead><tr><th style="width:36px;"><input type="checkbox" id="etq-todas" title="Marcar todas las visibles"></th>
          <th>OT</th><th>SKU</th><th>Tipo</th><th>Descripción</th><th>Pendiente</th><th>Vence</th><th>Etiqueta</th></tr></thead>
        <tbody id="etq-cuerpo"></tbody></table></div>
      <p id="etq-nota" style="font-size:12px;color:var(--ink-suave);margin:8px 0 0;"></p>
      <div style="display:flex;gap:10px;margin-top:10px;flex-wrap:wrap;">
        <button class="btn-moderno" id="etq-marcar-imp" style="width:auto;">Marcar las seleccionadas como impresas</button>
        <button class="btn-moderno" id="etq-marcar-sin" style="width:auto;">Marcar las seleccionadas como sin imprimir</button>
      </div>
    </div>
    <div class="panel">
      <h2>Impresión</h2>
      <div class="etq-opciones">
        <div><label>Formato</label><select id="etq-formato">
          <option value="etiquetera" ${guardado.formato !== 'a4' ? 'selected' : ''}>Etiquetera (Zebra): una por página</option>
          <option value="a4" ${guardado.formato === 'a4' ? 'selected' : ''}>Hoja A4 con varias etiquetas</option></select></div>
        <div><label>Ancho (mm)</label><input type="number" id="etq-ancho" min="30" max="200" value="${guardado.ancho || 108}"></div>
        <div><label>Alto (mm)</label><input type="number" id="etq-alto" min="20" max="200" value="${guardado.alto || 60}"></div>
        <div><label>Etiquetas por OT</label><select id="etq-por">
          <option value="unidad" ${guardado.por !== 'ot' ? 'selected' : ''}>Una por unidad ("1 de N")</option>
          <option value="ot" ${guardado.por === 'ot' ? 'selected' : ''}>Una por OT</option></select></div>
      </div>
      <p id="etq-resumen" style="font-size:14px;margin:6px 0 12px;"></p>
      <button class="btn-moderno primario" id="etq-imprimir" style="width:auto;">Imprimir etiquetas</button>
      <p style="font-size:12px;color:var(--ink-suave);margin-top:10px;">
        En el cuadro de impresión elige la Zebra (en tu equipo: YECLA_ZT230_PERSONALIZADO), tamaño de papel el de la etiqueta, márgenes ninguno
        y escala 100 %. El tamaño del papel de la impresora debe coincidir con el ancho y alto de arriba.
      </p>
    </div>`;

  const q = id => document.getElementById(id);
  const filtradas = () => {
    const t = q('etq-tipo').value, pr = q('etq-prog').value, v = q('etq-vence').value, b = q('etq-buscar').value.trim().toLowerCase();
    const est = q('etq-estado').value;
    return etqDatos.ordenes.filter(o => {
      if(!(Number(o.cantidad) > 0)) return false;          // lo ya fabricado no se etiqueta
      if(est === 'sin' && etqImpresas && etqImpresas[etqClave(o)]) return false;
      if(est === 'impresa' && !(etqImpresas && etqImpresas[etqClave(o)])) return false;
      if(t && o.tipo_ot !== t) return false;
      if(pr && o.codigo_programa !== pr) return false;
      if(v && (!o.fecha_vencimiento || String(o.fecha_vencimiento).slice(0, 10) > v)) return false;
      if(b){
        const d = (etqDatos.desc[o.producto_linea || o.producto_final] || '').toLowerCase();
        const sku = (o.producto_linea || o.producto_final || '').toLowerCase();
        if(!o.numero_ot.toLowerCase().includes(b) && !d.includes(b) && !sku.includes(b)) return false;
      }
      return true;
    });
  };
  const etiquetasDe = o => (q('etq-por').value === 'unidad') ? Math.max(1, Math.round(Number(o.cantidad))) : 1;
  const pintarResumen = () => {
    const sel = etqDatos.ordenes.filter(o => etqSeleccion.has(etqClave(o)));
    const n = sel.reduce((a, o) => a + etiquetasDe(o), 0);
    q('etq-resumen').innerHTML = `<b>${sel.length}</b> OT marcadas → <b>${n}</b> etiquetas`;
    q('etq-imprimir').disabled = !sel.length;
  };
  const pintarTabla = () => {
    const lista = filtradas();
    const visibles = lista.slice(0, 500);
    q('etq-cuerpo').innerHTML = visibles.map(o => {
      const clave = etqClave(o);
      return `<tr><td><input type="checkbox" data-clave="${escHtml(clave)}" ${etqSeleccion.has(clave) ? 'checked' : ''}></td>
        <td><b>${escHtml(o.numero_ot)}</b></td><td>${escHtml(o.producto_linea || o.producto_final || '—')}</td><td>${escHtml(o.tipo_ot || '')}</td>
        <td>${escHtml(etqDatos.desc[o.producto_linea || o.producto_final] || o.producto_linea || o.producto_final || '')}</td>
        <td class="num">${Math.round(Number(o.cantidad))}</td><td>${fmtFechaEs(o.fecha_vencimiento) || '—'}</td>
        <td>${etqImpresas && etqImpresas[clave] ? `<span class="inf-bueno">Impresa ${fmtFechaEs(String(etqImpresas[clave].impresa_at).slice(0, 10))}</span>` : '<span style="color:var(--ink-suave)">Sin imprimir</span>'}</td></tr>`;
    }).join('') || `<tr><td colspan="8" class="vacio">Ninguna OT con pendiente cumple el filtro</td></tr>`;
    q('etq-nota').textContent = lista.length > 500 ? `Se muestran las primeras 500 de ${lista.length}: afina el filtro o usa "marcar todas" sobre estas.` : `${lista.length} OT con cantidad pendiente.`;
    q('etq-todas').checked = visibles.length > 0 && visibles.every(o => etqSeleccion.has(etqClave(o)));
    q('etq-cuerpo').querySelectorAll('input[type=checkbox]').forEach(cb => {
      cb.onchange = () => { if(cb.checked) etqSeleccion.add(cb.dataset.clave); else etqSeleccion.delete(cb.dataset.clave); pintarResumen(); };
    });
    pintarResumen();
  };
  ['etq-tipo', 'etq-prog', 'etq-vence', 'etq-estado'].forEach(id => { q(id).onchange = pintarTabla; });
  window.__etqRepintar = pintarTabla;
  const seleccionadas = () => etqDatos.ordenes.filter(o => etqSeleccion.has(etqClave(o)));
  q('etq-marcar-imp').onclick = async () => { const sel = seleccionadas(); if(sel.length){ await etqMarcar(sel, true); etqSeleccion = new Set(); pintarTabla(); } };
  q('etq-marcar-sin').onclick = async () => { const sel = seleccionadas(); if(sel.length){ await etqMarcar(sel, false); etqSeleccion = new Set(); pintarTabla(); } };
  q('etq-buscar').oninput = pintarTabla;
  q('etq-por').onchange = pintarResumen;
  q('etq-todas').onchange = () => {
    filtradas().slice(0, 500).forEach(o => { if(q('etq-todas').checked) etqSeleccion.add(etqClave(o)); else etqSeleccion.delete(etqClave(o)); });
    pintarTabla();
  };
  q('etq-imprimir').onclick = () => imprimirEtiquetas({
    formato: q('etq-formato').value, ancho: Math.max(30, parseInt(q('etq-ancho').value, 10) || 108),
    alto: Math.max(20, parseInt(q('etq-alto').value, 10) || 60), por: q('etq-por').value
  });
  if(etqImpresas === null){
    q('etq-nota').innerHTML = '<b style="color:var(--rojo)">Falta la tabla etiquetas_impresas en Supabase: se puede imprimir, pero no se recordará qué está impreso.</b>';
  }
  pintarTabla();
}

function imprimirEtiquetas(cfg){
  const sel = etqDatos.ordenes.filter(o => etqSeleccion.has(etqClave(o)));
  if(!sel.length) return;
  const total = sel.reduce((a, o) => a + (cfg.por === 'unidad' ? Math.max(1, Math.round(Number(o.cantidad))) : 1), 0);
  if(total > 300 && !confirm(`Vas a imprimir ${total} etiquetas. ¿Continuar?`)) return;
  try{ localStorage.setItem('etq_formato', JSON.stringify(cfg)); }catch(e){}

  const trozos = [];
  sel.forEach(o => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    JsBarcode(svg, o.numero_ot, { format: 'CODE128', displayValue: false, margin: 0, height: 60, width: 2 });
    svg.setAttribute('viewBox', `0 0 ${parseFloat(svg.getAttribute('width'))} ${parseFloat(svg.getAttribute('height'))}`);   // sin "px": el viewBox solo admite números
    svg.removeAttribute('width'); svg.removeAttribute('height');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('class', 'etq-barras');
    svg.style.height = `${Math.round(cfg.alto * 0.36)}mm`;
    const barras = svg.outerHTML;
    const sku = o.producto_linea || o.producto_final || '';
    const descr = etqDatos.desc[sku] || sku;
    const n = cfg.por === 'unidad' ? Math.max(1, Math.round(Number(o.cantidad))) : 1;
    for(let k = 1; k <= n; k++){
      trozos.push(`<div class="etq" style="width:${cfg.ancho}mm;height:${cfg.alto}mm;">
        <div class="etq-cab"><span class="etq-ot">${escHtml(o.numero_ot)}</span>
          <span class="etq-n">${cfg.por === 'unidad' ? `${k} de ${n}` : `${n === 1 ? Math.round(Number(o.cantidad)) + ' uds' : ''}`}</span></div>
        ${barras}
        <div class="etq-desc">${escHtml(descr)}</div>
        <div class="etq-pie"><span>${escHtml(sku)}${o.codigo_programa ? ' · ' + escHtml(o.codigo_programa) : ''}${o.color ? ' · ' + escHtml(o.color) : ''}</span>
          <b>Vence ${fmtFechaEs(o.fecha_vencimiento) || '—'}</b></div></div>`);
    }
  });

  const zona = document.createElement('div');
  zona.id = 'zona-etiquetas';
  zona.className = cfg.formato === 'a4' ? 'modo-a4' : 'modo-etiquetera';
  zona.innerHTML = trozos.join('');
  const estilo = document.createElement('style');
  estilo.id = 'estilo-pagina-etq';
  estilo.textContent = cfg.formato === 'a4'
    ? '@page{ size:A4; margin:10mm; }'
    : `@page{ size:${cfg.ancho}mm ${cfg.alto}mm; margin:0; }`;
  document.head.appendChild(estilo);
  document.body.appendChild(zona);
  document.body.classList.add('imprimiendo-etq');
  const limpiar = () => {
    document.body.classList.remove('imprimiendo-etq');
    zona.remove(); estilo.remove();
    window.removeEventListener('afterprint', limpiar);
    // el diálogo de impresión se cierre se imprima o no: se pregunta antes de marcar
    setTimeout(async () => {
      if(etqImpresas === null) return;
      if(confirm(`¿Se imprimieron bien las etiquetas de ${sel.length} OT (${total} etiquetas)?\n\nAceptar las marca como impresas.`)){
        const copias = {};
        sel.forEach(o => { copias[etqClave(o)] = cfg.por === 'unidad' ? Math.max(1, Math.round(Number(o.cantidad))) : 1; });
        await etqMarcar(sel, true, copias);
        etqSeleccion = new Set();
        if(window.__etqRepintar) window.__etqRepintar();
      }
    }, 400);
  };
  window.addEventListener('afterprint', limpiar);
  setTimeout(() => window.print(), 150);
}

/* ---- Metas ---- */
async function renderConfigMetas(cont){
  cont.innerHTML = `<div class="vacio">Cargando...</div>`;
  const { data: metas, error } = await sb.from('metas').select('*').order('clave');
  if(error){
    cont.innerHTML = `<div class="panel"><div class="vacio">Falta crear la tabla "metas" en Supabase — mira el SQL que te he dejado en el chat.</div></div>`;
    return;
  }
  cont.innerHTML = `
    <div class="panel">
      <h2>Metas de OEE</h2>
      <p style="font-family:var(--sans);font-size:13px;color:var(--ink-suave);margin-top:-8px;margin-bottom:18px;">
        Valores de referencia usados para el dashboard de cada estación.
      </p>
      <table>
        <thead><tr><th>Indicador</th><th>Meta (%)</th><th></th></tr></thead>
        <tbody>${(metas||[]).map(m => `
          <tr>
            <td>${m.etiqueta}</td>
            <td class="campo-config"><input type="number" step="0.1" value="${m.valor}" class="input-meta" data-clave="${m.clave}" style="width:100px;"></td>
            <td><button class="btn-moderno" data-guardar="${m.clave}">Guardar</button></td>
          </tr>
        `).join('')}</tbody>
      </table>
    </div>
  `;
  cont.querySelectorAll('[data-guardar]').forEach(b => {
    b.onclick = async () => {
      const input = cont.querySelector(`.input-meta[data-clave="${b.dataset.guardar}"]`);
      const valor = parseFloat(input.value);
      if(isNaN(valor)){ alert('Valor no válido.'); return; }
      const { error } = await sb.from('metas').update({ valor }).eq('clave', b.dataset.guardar);
      if(error){ alert('Error: ' + error.message); return; }
      b.textContent = 'Guardado ✓';
      setTimeout(() => { b.textContent = 'Guardar'; }, 1500);
    };
  });
}

/* ---- Trabajadores ---- */
async function renderConfigTrabajadores(cont){
  cont.innerHTML = `<div class="vacio">Cargando...</div>`;
  const [{ data: empleados }, { data: procesos }, { data: turnosTipo }] = await Promise.all([
    sb.from('empleados').select('*').order('codigo'),
    sb.from('procesos').select('id, nombre').order('id'),
    sb.from('turnos_tipo').select('id, nombre, hora_inicio_std, hora_fin_std, es_extra').order('id')
  ]);
  const nombreProceso = (id) => (procesos || []).find(p => p.id === id)?.nombre || '—';
  const turnosAsignables = (turnosTipo || []).filter(t => !t.es_extra);
  const opcionesTurno = (seleccionado) => `
    <option value="" ${!seleccionado ? 'selected' : ''}>— Turno 1 por defecto —</option>
    ${turnosAsignables.map(t => `<option value="${t.id}" ${seleccionado === t.id ? 'selected' : ''}>${t.nombre} (${t.hora_inicio_std?.slice(0,5)}-${t.hora_fin_std?.slice(0,5)})</option>`).join('')}
  `;
  cont.innerHTML = `
    <div class="panel">
      <h2>Trabajadores</h2>
      <table>
        <thead><tr><th>Código</th><th>Nombre</th><th>Proceso prioritario</th><th>Turno</th><th>Activo</th><th></th></tr></thead>
        <tbody>${(empleados||[]).length ? empleados.map(e => `
          <tr>
            <td>${e.codigo}</td>
            <td>${e.nombre}</td>
            <td>${nombreProceso(e.proceso_prioritario_id)}</td>
            <td><select data-turno="${e.id}">${opcionesTurno(e.turno_tipo_id)}</select></td>
            <td>${e.activo ? 'Sí' : 'No'}</td>
            <td style="display:flex;gap:8px;justify-content:flex-end;">
              <button class="btn-moderno" data-toggle="${e.id}" data-activo="${e.activo}">${e.activo ? 'Desactivar' : 'Activar'}</button>
              <button class="btn-moderno" data-borrar="${e.id}">Eliminar</button>
            </td>
          </tr>
        `).join('') : `<tr><td colspan="6" class="vacio">Sin trabajadores todavía</td></tr>`}</tbody>
      </table>
    </div>
    <div class="panel">
      <h2>Añadir trabajador</h2>
      <div class="campo-config" style="display:grid;grid-template-columns:repeat(4,1fr);gap:14px;align-items:end;">
        <div><label>Código</label><input id="tr-codigo" type="text"></div>
        <div><label>Nombre</label><input id="tr-nombre" type="text"></div>
        <div><label>Proceso prioritario</label>
          <select id="tr-proceso">
            <option value="">— Sin definir —</option>
            ${(procesos||[]).map(p => `<option value="${p.id}">${p.nombre}</option>`).join('')}
          </select>
        </div>
        <div><label>Turno</label>
          <select id="tr-turno">${opcionesTurno(null)}</select>
        </div>
      </div>
      <button class="btn-moderno primario" id="btn-add-trabajador" style="margin-top:16px;">+ Añadir (con capacidad para los 5 procesos)</button>
    </div>
  `;
  cont.querySelectorAll('[data-turno]').forEach(s => {
    s.onchange = async () => {
      const { error } = await sb.from('empleados').update({ turno_tipo_id: s.value || null }).eq('id', s.dataset.turno);
      if(error){ alert('Error: ' + error.message); renderConfigTrabajadores(cont); }
    };
  });
  cont.querySelectorAll('[data-toggle]').forEach(b => {
    b.onclick = async () => {
      const nuevoEstado = b.dataset.activo !== 'true';
      const { error } = await sb.from('empleados').update({ activo: nuevoEstado }).eq('id', b.dataset.toggle);
      if(error){ alert('Error: ' + error.message); return; }
      renderConfigTrabajadores(cont);
    };
  });
  cont.querySelectorAll('[data-borrar]').forEach(b => {
    b.onclick = async () => {
      if(!confirm('¿Eliminar este trabajador? No se puede deshacer. Si tiene turnos o eventos registrados, la base de datos rechazará el borrado — en ese caso, usa "Desactivar" en su lugar.')) return;
      const { error } = await sb.from('empleados').delete().eq('id', b.dataset.borrar);
      if(error){ alert('No se pudo eliminar: ' + error.message); return; }
      renderConfigTrabajadores(cont);
    };
  });
  document.getElementById('btn-add-trabajador').onclick = async () => {
    const codigo = document.getElementById('tr-codigo').value.trim();
    const nombre = document.getElementById('tr-nombre').value.trim();
    const procesoId = document.getElementById('tr-proceso').value || null;
    const turnoId = document.getElementById('tr-turno').value || null;
    if(!codigo || !nombre){ alert('Rellena código y nombre.'); return; }
    const { data: nuevo, error } = await sb.from('empleados')
      .insert({ codigo, nombre, proceso_prioritario_id: procesoId, turno_tipo_id: turnoId, activo: true })
      .select('id').single();
    if(error){ alert('Error: ' + error.message); return; }
    const capacidades = (procesos || []).map(p => ({ empleado_id: nuevo.id, proceso_id: p.id }));
    if(capacidades.length) await sb.from('empleados_procesos').insert(capacidades);
    renderConfigTrabajadores(cont);
  };
}

/* ---- Cuentas de acceso (solo superusuario) y contraseña propia ---- */
function escCuenta(s){
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

async function llamarAdminUsuarios(cuerpo){
  const { data, error } = await sb.functions.invoke('admin-usuarios', { body: cuerpo });
  if(error){
    let msg = error.message;
    try { const j = await error.context.json(); if(j && j.error) msg = j.error; } catch(e) {}
    throw new Error(msg);
  }
  return data;
}

function cajaContrasena(titulo, email, password){
  return `
    <div class="panel" id="caja-pass" style="border-left:4px solid var(--accent, #A40928);">
      <h2>${escCuenta(titulo)}</h2>
      <p style="margin:6px 0;">Cuenta: <b>${escCuenta(email)}</b></p>
      <p style="margin:6px 0;">Contraseña temporal: <code id="pass-temporal" style="font-size:18px;background:#F0EFEB;padding:4px 8px;">${escCuenta(password)}</code>
        <button class="btn-moderno" id="btn-copiar-pass" style="margin-left:8px;">Copiar</button></p>
      <p style="margin:6px 0;color:#6C6C66;font-size:13px;">Se muestra una sola vez. Pásasela a la persona por un canal seguro; después puede cambiarla en Configuración → Mi contraseña.</p>
    </div>`;
}


/* ============ CONFIGURACIÓN: QR DE PUESTOS ============ */
/* Un QR por puesto con la dirección del monitor o de la tablet (?est=CODIGO). Al abrirlo con la cámara del móvil
   —o al escanearlo desde "Configurar esta pantalla"— la pantalla queda configurada para ese puesto. */
let qrSeleccion = null;
async function renderConfigQR(cont){
  cont.innerHTML = `<div class="vacio">Cargando puestos...</div>`;
  const { data: ests, error } = await sb.from('estaciones').select('id, codigo, seccion').eq('activa', true).order('codigo');
  if(error){ cont.innerHTML = `<div class="panel"><div class="vacio">Error: ${escHtml(error.message)}</div></div>`; return; }
  if(!qrSeleccion) qrSeleccion = new Set(ests.map(e => e.codigo));
  const urlDe = (codigo, destino) => new URL(destino === 'tablet' ? 'tablet_operador.html' : 'dashboard_estacion.html', location.href).href.split('?')[0].split('#')[0] + '?est=' + encodeURIComponent(codigo);
  const svgQr = url => { const q = qrcode(0, 'M'); q.addData(url); q.make(); return q.createSvgTag({ scalable:true, cellSize:4, margin:0 }); };

  cont.innerHTML = `
    <div class="panel">
      <h2>QR de puestos</h2>
      <p style="font-size:13px;color:var(--ink-suave);line-height:1.6;max-width:70ch;">
        Cada QR configura una pantalla automáticamente: al abrirlo con la cámara del móvil, o al pulsar
        «Escanear QR» en la pantalla «Configurar esta pantalla» del monitor o de la tablet, esa pantalla queda fijada al puesto.
        Imprime la hoja y pega cada QR en su puesto.
      </p>
      <div class="etq-opciones">
        <div><label>Para</label>
          <select id="qr-destino"><option value="monitor">Monitor de estación</option><option value="tablet">Tablet del operario</option></select></div>
        <div style="display:flex;gap:8px;align-items:end;">
          <button class="btn-moderno" id="qr-todos">Marcar todos</button>
          <button class="btn-moderno" id="qr-ninguno">Ninguno</button>
          <button class="btn-moderno primario" id="qr-imprimir">Imprimir hoja</button>
        </div>
      </div>
      <div class="qr-rejilla" id="qr-rejilla"></div>
    </div>`;

  const rejilla = document.getElementById('qr-rejilla');
  const pinta = () => {
    const destino = document.getElementById('qr-destino').value;
    rejilla.innerHTML = ests.map(e => `
      <label class="qr-tarjeta ${qrSeleccion.has(e.codigo) ? 'sel' : ''}">
        <input type="checkbox" data-c="${escHtml(e.codigo)}" ${qrSeleccion.has(e.codigo) ? 'checked' : ''}>
        <div class="qr-img">${svgQr(urlDe(e.codigo, destino))}</div>
        <b>${escHtml(e.codigo)}</b><span>${escHtml(e.seccion || '')}</span>
      </label>`).join('') || '<div class="vacio">No hay puestos activos</div>';
    rejilla.querySelectorAll('input').forEach(i => i.onchange = () => {
      i.checked ? qrSeleccion.add(i.dataset.c) : qrSeleccion.delete(i.dataset.c);
      i.closest('.qr-tarjeta').classList.toggle('sel', i.checked);
    });
  };
  pinta();
  document.getElementById('qr-destino').onchange = pinta;
  document.getElementById('qr-todos').onclick = () => { qrSeleccion = new Set(ests.map(e => e.codigo)); pinta(); };
  document.getElementById('qr-ninguno').onclick = () => { qrSeleccion = new Set(); pinta(); };
  document.getElementById('qr-imprimir').onclick = () => {
    const destino = document.getElementById('qr-destino').value;
    const sel = ests.filter(e => qrSeleccion.has(e.codigo));
    if(!sel.length){ alert('Marca al menos un puesto.'); return; }
    const zona = document.createElement('div');
    zona.id = 'zona-etiquetas'; zona.className = 'modo-a4';
    zona.innerHTML = sel.map(e => `
      <div class="etq" style="width:62mm;height:78mm;align-items:center;text-align:center;justify-content:space-between;">
        <div style="font-size:9pt;letter-spacing:.12em;font-weight:700;">${destino === 'tablet' ? 'TABLET' : 'MONITOR'}</div>
        <div style="width:46mm;height:46mm;">${svgQr(urlDe(e.codigo, destino))}</div>
        <div style="font-size:15pt;font-weight:700;">${escHtml(e.codigo)}</div>
        <div style="font-size:8pt;color:#555;">Escanea para configurar esta pantalla</div>
      </div>`).join('');
    const estilo = document.createElement('style');
    estilo.id = 'estilo-pagina-etq'; estilo.textContent = '@page{ size:A4; margin:10mm; }';
    document.head.appendChild(estilo); document.body.appendChild(zona);
    document.body.classList.add('imprimiendo-etq');
    const limpiar = () => { document.body.classList.remove('imprimiendo-etq'); zona.remove(); estilo.remove(); window.removeEventListener('afterprint', limpiar); };
    window.addEventListener('afterprint', limpiar);
    setTimeout(() => window.print(), 50);
  };
}

let qrOpSeleccion = null;
async function renderConfigQROperarios(cont){
  cont.innerHTML = `<div class="vacio">Cargando operarios...</div>`;
  const { data: emps, error } = await sb.from('empleados').select('id, codigo, nombre').eq('activo', true).order('codigo');
  if(error){ cont.innerHTML = `<div class="panel"><div class="vacio">Error: ${escHtml(error.message)}</div></div>`; return; }
  if(!qrOpSeleccion) qrOpSeleccion = new Set(emps.map(e => e.codigo));
  const svgQr = txt => { const q = qrcode(0, 'M'); q.addData(txt); q.make(); return q.createSvgTag({ scalable:true, cellSize:4, margin:0 }); };
  const carga = e => 'MOLYN-EMP:' + e.codigo;
  cont.innerHTML = `
    <div class="panel">
      <h2>QR de operarios</h2>
      <p style="font-size:13px;color:var(--ink-suave);line-height:1.6;max-width:70ch;">
        Cada operario tiene un QR personal. En la tablet, «Iniciar turno» → «Escanear mi QR» selecciona al operario sin buscarlo en la lista.
        Imprime la hoja y entrega cada QR (tarjeta o pegatina del casco). El QR solo contiene el código del operario, no es una contraseña.
      </p>
      <div class="etq-opciones"><div></div>
        <div style="display:flex;gap:8px;align-items:end;">
          <button class="btn-moderno" id="qo-todos">Marcar todos</button>
          <button class="btn-moderno" id="qo-ninguno">Ninguno</button>
          <button class="btn-moderno primario" id="qo-imprimir">Imprimir hoja</button>
        </div>
      </div>
      <div class="qr-rejilla" id="qo-rejilla"></div>
    </div>`;
  const rejilla = document.getElementById('qo-rejilla');
  const pinta = () => {
    rejilla.innerHTML = emps.map(e => `
      <label class="qr-tarjeta ${qrOpSeleccion.has(e.codigo) ? 'sel' : ''}">
        <input type="checkbox" data-c="${escHtml(e.codigo)}" ${qrOpSeleccion.has(e.codigo) ? 'checked' : ''}>
        <div class="qr-img">${svgQr(carga(e))}</div>
        <b>${escHtml(e.nombre)}</b><span>${escHtml(e.codigo)}</span>
      </label>`).join('') || '<div class="vacio">No hay operarios activos</div>';
    rejilla.querySelectorAll('input').forEach(i => i.onchange = () => {
      i.checked ? qrOpSeleccion.add(i.dataset.c) : qrOpSeleccion.delete(i.dataset.c);
      i.closest('.qr-tarjeta').classList.toggle('sel', i.checked);
    });
  };
  pinta();
  document.getElementById('qo-todos').onclick = () => { qrOpSeleccion = new Set(emps.map(e => e.codigo)); pinta(); };
  document.getElementById('qo-ninguno').onclick = () => { qrOpSeleccion = new Set(); pinta(); };
  document.getElementById('qo-imprimir').onclick = () => {
    const sel = emps.filter(e => qrOpSeleccion.has(e.codigo));
    if(!sel.length){ alert('Marca al menos un operario.'); return; }
    const zona = document.createElement('div');
    zona.id = 'zona-etiquetas'; zona.className = 'modo-a4';
    zona.innerHTML = sel.map(e => `
      <div class="etq" style="width:62mm;height:78mm;align-items:center;text-align:center;justify-content:space-between;">
        <div style="font-size:9pt;letter-spacing:.12em;font-weight:700;">OPERARIO</div>
        <div style="width:46mm;height:46mm;">${svgQr(carga(e))}</div>
        <div style="font-size:14pt;font-weight:700;">${escHtml(e.nombre)}</div>
        <div style="font-size:9pt;color:#555;">${escHtml(e.codigo)}</div>
      </div>`).join('');
    const estilo = document.createElement('style');
    estilo.id = 'estilo-pagina-etq'; estilo.textContent = '@page{ size:A4; margin:10mm; }';
    document.head.appendChild(estilo); document.body.appendChild(zona);
    document.body.classList.add('imprimiendo-etq');
    const limpiar = () => { document.body.classList.remove('imprimiendo-etq'); zona.remove(); estilo.remove(); window.removeEventListener('afterprint', limpiar); };
    window.addEventListener('afterprint', limpiar);
    setTimeout(() => window.print(), 50);
  };
}

async function renderConfigCuentas(cont){
  if(!esSuperadmin){ cont.innerHTML = `<div class="vacio">Solo el superusuario puede gestionar cuentas.</div>`; return; }
  cont.innerHTML = `<div class="vacio">Cargando...</div>`;
  let resp;
  try { resp = await llamarAdminUsuarios({ accion: 'listar' }); }
  catch(e){
    cont.innerHTML = `<div class="panel"><h2>Cuentas</h2><div class="vacio">No se pudo cargar: ${escCuenta(e.message)}<br>¿Está desplegada la función "admin-usuarios" en Supabase?</div></div>`;
    return;
  }
  const fmt = (f) => f ? new Date(f).toLocaleString('es-ES', { dateStyle: 'short', timeStyle: 'short' }) : 'Nunca';
  const estPorId = {}; (resp.estaciones || []).forEach(e => { estPorId[e.id] = e.codigo; });
  const rolTxt = (c) => c.superadmin ? 'Superusuario' : (c.rol === 'direccion' ? 'Dirección' : c.rol === 'planta'
    ? (c.dispositivo ? `Planta · ${c.dispositivo === 'monitor' ? 'Monitor' : 'Tablet'} · ${escCuenta(estPorId[c.estacion_id] || ('estación ' + c.estacion_id))}` : 'Planta (compartida)')
    : 'Sin rol');
  cont.innerHTML = `
    <div id="zona-pass"></div>
    <div class="panel">
      <h2>Cuentas de acceso</h2>
      <table>
        <thead><tr><th>Correo</th><th>Rol</th><th>2 pasos</th><th>Estado</th><th>Último acceso</th><th></th></tr></thead>
        <tbody>${resp.cuentas.map(c => `
          <tr>
            <td>${escCuenta(c.email)}${c.id === resp.yo ? ' <small>(tú)</small>' : ''}</td>
            <td>${rolTxt(c)}</td>
            <td>${c.rol === 'direccion' ? (c.mfa ? 'Activado' : 'Pendiente') : '—'}</td>
            <td>${c.activo ? 'Activa' : 'Desactivada'}</td>
            <td>${fmt(c.ultimo_acceso)}</td>
            <td><div style="display:flex;gap:8px;justify-content:flex-end;">${c.id === resp.yo ? '' : `
              <button class="btn-moderno" data-activar="${c.id}" data-activo="${c.activo}" data-email="${escCuenta(c.email)}">${c.activo ? 'Desactivar' : 'Activar'}</button>
              <button class="btn-moderno" data-reset="${c.id}" data-email="${escCuenta(c.email)}">Restablecer contraseña</button>
              ${c.mfa ? `<button class="btn-moderno" data-quitar-mfa="${c.id}" data-email="${escCuenta(c.email)}">Quitar 2 pasos</button>` : ''}`}
            </div></td>
          </tr>`).join('')}
        </tbody>
      </table>
      <p style="margin-top:10px;color:#6C6C66;font-size:13px;">Desactivar impide nuevos accesos; una sesión ya abierta puede seguir hasta una hora.</p>
    </div>
    <div class="panel">
      <h2>Nueva cuenta</h2>
      <div class="campo-config" style="display:grid;grid-template-columns:2fr 1fr;gap:14px;align-items:end;">
        <div><label>Correo</label><input id="cu-email" type="text" inputmode="email" autocomplete="off"></div>
        <div><label>Rol</label>
          <select id="cu-rol">
            <option value="planta">Planta (tablet o monitor)</option>
            <option value="direccion">Dirección</option>
          </select>
        </div>
      </div>
      <div id="cu-disp-fila" class="campo-config" style="display:grid;grid-template-columns:1fr 1fr;gap:14px;align-items:end;margin-top:14px;">
        <div><label>Dispositivo</label>
          <select id="cu-disp"><option value="tablet">Tablet del operario</option><option value="monitor">Monitor de estación</option></select>
        </div>
        <div><label>Estación</label>
          <select id="cu-est">${(resp.estaciones || []).map(e => `<option value="${e.id}">${escCuenta(e.codigo)}</option>`).join('')}</select>
        </div>
      </div>
      <p style="margin-top:10px;color:#6C6C66;font-size:13px;">Una cuenta por dispositivo: solo ve y escribe datos de su estación. Usa un correo de un buzón que controles (por ejemplo tucorreo+tablet-tapicero10@dominio), porque a ese buzón llegarían los avisos de recuperación de contraseña.</p>
      <button class="btn-moderno primario" id="btn-crear-cuenta" style="margin-top:16px;">Crear cuenta</button>
    </div>
  `;
  const mostrarPass = (titulo, email, password) => {
    document.getElementById('zona-pass').innerHTML = cajaContrasena(titulo, email, password);
    document.getElementById('btn-copiar-pass').onclick = async (ev) => {
      try { await navigator.clipboard.writeText(password); ev.target.textContent = 'Copiada'; } catch(e) { ev.target.textContent = 'Selecciónala y copia'; }
    };
    window.scrollTo?.(0, 0); cont.scrollTop = 0;
  };
  cont.querySelectorAll('[data-activar]').forEach(b => {
    b.onclick = async () => {
      const activar = b.dataset.activo !== 'true';
      if(!confirm(`¿${activar ? 'Activar' : 'Desactivar'} la cuenta ${b.dataset.email}?`)) return;
      try { await llamarAdminUsuarios({ accion: 'activar', id: b.dataset.activar, activo: activar }); }
      catch(e){ alert('Error: ' + e.message); return; }
      renderConfigCuentas(cont);
    };
  });
  cont.querySelectorAll('[data-quitar-mfa]').forEach(b => {
    b.onclick = async () => {
      if(!confirm(`¿Quitar la verificación en dos pasos de ${b.dataset.email}? Tendrá que configurarla de nuevo al entrar. Hazlo solo si ha perdido el móvil.`)) return;
      try { await llamarAdminUsuarios({ accion: 'quitar_mfa', id: b.dataset.quitarMfa }); }
      catch(e){ alert('Error: ' + e.message); return; }
      renderConfigCuentas(cont);
    };
  });
  cont.querySelectorAll('[data-reset]').forEach(b => {
    b.onclick = async () => {
      if(!confirm(`¿Restablecer la contraseña de ${b.dataset.email}? La actual dejará de valer.`)) return;
      try {
        const r = await llamarAdminUsuarios({ accion: 'restablecer', id: b.dataset.reset });
        mostrarPass('Contraseña restablecida', b.dataset.email, r.password);
      } catch(e){ alert('Error: ' + e.message); }
    };
  });
  const filaDisp = document.getElementById('cu-disp-fila');
  const selRol = document.getElementById('cu-rol');
  selRol.onchange = () => { filaDisp.style.display = selRol.value === 'planta' ? 'grid' : 'none'; };
  document.getElementById('btn-crear-cuenta').onclick = async () => {
    const email = document.getElementById('cu-email').value.trim();
    const rol = document.getElementById('cu-rol').value;
    if(!email){ alert('Escribe el correo.'); return; }
    const body = { accion: 'crear', email, rol };
    let desc = rol === 'planta' ? 'Planta' : 'Dirección';
    if(rol === 'planta'){
      const sel = document.getElementById('cu-est');
      if(!sel.value){ alert('Elige la estación.'); return; }
      body.dispositivo = document.getElementById('cu-disp').value;
      body.estacion_id = Number(sel.value);
      desc += ` · ${body.dispositivo} · ${sel.options[sel.selectedIndex].text}`;
    }
    if(!confirm(`¿Crear la cuenta ${email} con rol ${desc}?`)) return;
    try {
      const r = await llamarAdminUsuarios(body);
      await renderConfigCuentas(cont);
      mostrarPass('Cuenta creada', r.email, r.password);
    } catch(e){ alert('Error: ' + e.message); }
  };
}

function renderConfigMiClave(cont){
  cont.innerHTML = `
    <div class="panel">
      <h2>Mi contraseña</h2>
      <div class="campo-config" style="display:grid;grid-template-columns:1fr 1fr;gap:14px;align-items:end;">
        <div><label>Nueva contraseña (mínimo 12, con mayúsculas, minúsculas, números y símbolos)</label>
          <input id="mc-nueva" type="password" autocomplete="new-password"></div>
        <div><label>Repítela</label><input id="mc-repite" type="password" autocomplete="new-password"></div>
      </div>
      <div id="mc-msg" style="min-height:20px;margin-top:10px;font-size:14px;"></div>
      <button class="btn-moderno primario" id="btn-cambiar-clave" style="margin-top:8px;">Cambiar contraseña</button>
    </div>
  `;
  document.getElementById('btn-cambiar-clave').onclick = async () => {
    const msg = document.getElementById('mc-msg');
    const a = document.getElementById('mc-nueva').value, b = document.getElementById('mc-repite').value;
    msg.style.color = '#A40928';
    if(a !== b){ msg.textContent = 'Las contraseñas no coinciden.'; return; }
    if(a.length < 12){ msg.textContent = 'Debe tener al menos 12 caracteres.'; return; }
    const { error } = await sb.auth.updateUser({ password: a });
    if(error){ msg.textContent = 'No se pudo cambiar: ' + error.message; return; }
    msg.style.color = '#2E7D32';
    msg.textContent = 'Contraseña cambiada.';
    document.getElementById('mc-nueva').value = ''; document.getElementById('mc-repite').value = '';
  };
}

/* ---- Puestos de trabajo ---- */
async function renderConfigPuestos(cont){
  cont.innerHTML = `<div class="vacio">Cargando...</div>`;
  const [{ data: estaciones }, { data: procesos }, { data: zonas }] = await Promise.all([
    sb.from('estaciones').select('*').order('codigo'),
    sb.from('procesos').select('id, nombre').order('id'),
    sb.from('planta_zonas').select('id, titulo')
  ]);
  const nombreProceso = (id) => (procesos || []).find(p => p.id === id)?.nombre || '—';
  const nombreZona = (id) => (zonas || []).find(z => z.id === id)?.titulo || '—';
  cont.innerHTML = `
    <div class="panel">
      <h2>Puestos de trabajo</h2>
      <table>
        <thead><tr><th>Código</th><th>Sección</th><th>Proceso</th><th>Zona</th><th>Activo</th><th></th></tr></thead>
        <tbody>${(estaciones||[]).length ? estaciones.map(e => `
          <tr>
            <td>${e.codigo}</td>
            <td>${e.seccion || '—'}</td>
            <td>${nombreProceso(e.proceso_id)}</td>
            <td>${e.zona_id ? nombreZona(e.zona_id) : '—'}</td>
            <td>${e.activa ? 'Sí' : 'No'}</td>
            <td style="display:flex;gap:8px;justify-content:flex-end;">
              <button class="btn-moderno" data-toggle="${e.id}" data-activa="${e.activa}">${e.activa ? 'Desactivar' : 'Activar'}</button>
              <button class="btn-moderno" data-borrar="${e.id}">Eliminar</button>
            </td>
          </tr>
        `).join('') : `<tr><td colspan="6" class="vacio">Sin puestos todavía</td></tr>`}</tbody>
      </table>
    </div>
    <div class="panel">
      <h2>Añadir puesto de trabajo</h2>
      <div class="campo-config" style="display:grid;grid-template-columns:repeat(3,1fr);gap:14px;align-items:end;">
        <div><label>Código</label><input id="pt-codigo" type="text" placeholder="ej. TAP-11"></div>
        <div><label>Sección</label><input id="pt-seccion" type="text" placeholder="ej. Tapizado"></div>
        <div><label>Proceso</label>
          <select id="pt-proceso">
            <option value="">— Sin definir —</option>
            ${(procesos||[]).map(p => `<option value="${p.id}">${p.nombre}</option>`).join('')}
          </select>
        </div>
      </div>
      <button class="btn-moderno primario" id="btn-add-puesto" style="margin-top:16px;">+ Añadir</button>
    </div>
  `;
  cont.querySelectorAll('[data-toggle]').forEach(b => {
    b.onclick = async () => {
      const nuevoEstado = b.dataset.activa !== 'true';
      const { error } = await sb.from('estaciones').update({ activa: nuevoEstado }).eq('id', b.dataset.toggle);
      if(error){ alert('Error: ' + error.message); return; }
      renderConfigPuestos(cont);
    };
  });
  cont.querySelectorAll('[data-borrar]').forEach(b => {
    b.onclick = async () => {
      if(!confirm('¿Eliminar este puesto? No se puede deshacer. Si tiene turnos o eventos registrados, la base de datos rechazará el borrado — en ese caso, usa "Desactivar" en su lugar.')) return;
      const { error } = await sb.from('estaciones').delete().eq('id', b.dataset.borrar);
      if(error){ alert('No se pudo eliminar: ' + error.message); return; }
      renderConfigPuestos(cont);
    };
  });
  document.getElementById('btn-add-puesto').onclick = async () => {
    const codigo = document.getElementById('pt-codigo').value.trim();
    const seccion = document.getElementById('pt-seccion').value.trim() || null;
    const procesoId = document.getElementById('pt-proceso').value || null;
    if(!codigo){ alert('Ponle un código.'); return; }
    const { error } = await sb.from('estaciones').insert({
      codigo, seccion, proceso_id: procesoId, activa: true, zona_id: null
    });
    if(error){ alert('Error: ' + error.message); return; }
    renderConfigPuestos(cont);
  };
}

/* ---- Zonas (jerarquía Nave > Proceso > Línea > Puesto) ---- */
async function renderConfigZonas(cont){
  cont.innerHTML = `<div class="vacio">Cargando...</div>`;
  const [{ data: zonas }, { data: estaciones }] = await Promise.all([
    sb.from('planta_zonas').select('*'),
    sb.from('estaciones').select('id, codigo, zona_id, activa').eq('activa', true).order('codigo')
  ]);

  const raices = construirArbolZonas(zonas || []);

  // aplana el árbol en orden visual (padres antes que hijos), con su profundidad, para pintar la lista indentada
  const filasArbol = [];
  (function aplanar(nodos, profundidad){
    nodos.forEach(n => { filasArbol.push({ zona: n, profundidad }); aplanar(n.hijos, profundidad + 1); });
  })(raices, 0);

  const opcionesPadre = (excluirId) => {
    const ids = excluirId ? idsDescendientesZona(excluirId, zonas || []) : new Set();
    return filasArbol
      .filter(fa => !ids.has(fa.zona.id))
      .map(fa => `<option value="${fa.zona.id}">${'— '.repeat(fa.profundidad)}${fa.zona.titulo}</option>`)
      .join('');
  };

  const puestosDeZona = (zonaId) => (estaciones || []).filter(e => e.zona_id === zonaId);

  cont.innerHTML = `
    <div class="panel">
      <h2>Jerarquía de zonas</h2>
      <p style="font-family:var(--sans);font-size:13px;color:var(--ink-suave);margin-top:-8px;margin-bottom:18px;">
        Naves, procesos y líneas se organizan en árbol; cada puesto se asigna a la zona (normalmente una línea o un
        proceso) que le corresponda. La vista Planta dibuja las cajas anidadas automáticamente según esta jerarquía.
      </p>
      <table>
        <thead><tr><th>Zona</th><th>Zona padre</th><th>Puestos asignados</th><th></th></tr></thead>
        <tbody>${filasArbol.length ? filasArbol.map(fa => {
          const puestos = puestosDeZona(fa.zona.id);
          const padre = (zonas || []).find(z => z.id === fa.zona.zona_padre_id);
          return `
          <tr>
            <td style="padding-left:${fa.profundidad * 22 + 2}px;">${fa.profundidad > 0 ? '— ' : ''}${fa.zona.titulo}</td>
            <td>${padre ? padre.titulo : '— raíz —'}</td>
            <td>${puestos.length ? puestos.map(p => p.codigo).join(', ') : '—'}</td>
            <td style="display:flex;gap:8px;justify-content:flex-end;">
              <button class="btn-moderno" data-editar="${fa.zona.id}">Editar título</button>
              <button class="btn-moderno" data-puestos="${fa.zona.id}">+ Puestos</button>
              <button class="btn-moderno" data-borrar="${fa.zona.id}">Eliminar</button>
            </td>
          </tr>`;
        }).join('') : `<tr><td colspan="4" class="vacio">Sin zonas todavía</td></tr>`}</tbody>
      </table>
    </div>
    <div class="panel">
      <h2>Añadir zona</h2>
      <div class="campo-config" style="display:grid;grid-template-columns:repeat(2,1fr);gap:14px;align-items:end;">
        <div><label>Título</label><input id="zn-titulo" type="text" placeholder="ej. NAVE 1, TAPIZADO, LÍNEA 1..."></div>
        <div><label>Zona padre</label>
          <select id="zn-padre">
            <option value="">— ninguna (raíz) —</option>
            ${opcionesPadre(null)}
          </select>
        </div>
      </div>
      <button class="btn-moderno primario" id="btn-add-zona" style="margin-top:16px;">+ Añadir</button>
    </div>
    <div id="zonas-puestos-panel"></div>
  `;

  cont.querySelectorAll('[data-editar]').forEach(b => {
    b.onclick = async () => {
      const zona = (zonas || []).find(z => z.id === b.dataset.editar);
      if(!zona) return;
      const nuevoTitulo = prompt('Nombre de la zona:', zona.titulo);
      if(!nuevoTitulo || !nuevoTitulo.trim()) return;
      const { error } = await sb.from('planta_zonas').update({ titulo: nuevoTitulo.trim() }).eq('id', zona.id);
      if(error){ alert('Error: ' + error.message); return; }
      renderConfigZonas(cont);
    };
  });

  cont.querySelectorAll('[data-borrar]').forEach(b => {
    b.onclick = async () => {
      const zona = (zonas || []).find(z => z.id === b.dataset.borrar);
      if(!zona) return;
      const tieneHijas = (zonas || []).some(z => z.zona_padre_id === zona.id);
      const tienePuestos = puestosDeZona(zona.id).length > 0;
      if(tieneHijas){ alert('No se puede eliminar: esta zona tiene zonas hijas. Elimina o reasigna antes las zonas hijas.'); return; }
      if(tienePuestos){ alert('No se puede eliminar: esta zona tiene puestos asignados. Quítalos primero con "+ Puestos".'); return; }
      if(!confirm(`¿Eliminar la zona "${zona.titulo}"?`)) return;
      const { error } = await sb.from('planta_zonas').delete().eq('id', zona.id);
      if(error){ alert('Error: ' + error.message); return; }
      renderConfigZonas(cont);
    };
  });

  cont.querySelectorAll('[data-puestos]').forEach(b => {
    b.onclick = () => {
      const zona = (zonas || []).find(z => z.id === b.dataset.puestos);
      if(!zona) return;
      const panel = document.getElementById('zonas-puestos-panel');
      panel.innerHTML = `
        <div class="panel">
          <h2>Puestos de "${zona.titulo}"</h2>
          <div style="display:flex;flex-wrap:wrap;gap:10px 22px;margin-bottom:16px;">
            ${(estaciones || []).map(e => `
              <label style="display:flex;align-items:center;gap:6px;font-size:13px;">
                <input type="checkbox" class="chk-puesto-zona" value="${e.id}" ${e.zona_id === zona.id ? 'checked' : ''}>
                ${e.codigo}${e.zona_id && e.zona_id !== zona.id ? ' (en otra zona)' : ''}
              </label>`).join('')}
          </div>
          <button class="btn-moderno primario" id="btn-guardar-puestos-zona">Guardar</button>
          <button class="btn-moderno" id="btn-cancelar-puestos-zona">Cancelar</button>
        </div>
      `;
      panel.scrollIntoView({ behavior:'smooth', block:'nearest' });
      document.getElementById('btn-cancelar-puestos-zona').onclick = () => { panel.innerHTML = ''; };
      document.getElementById('btn-guardar-puestos-zona').onclick = async () => {
        const marcados = new Set([...panel.querySelectorAll('.chk-puesto-zona:checked')].map(c => c.value));
        const idsAAsignar = [...marcados];
        const idsAQuitar = (estaciones || []).filter(e => e.zona_id === zona.id && !marcados.has(e.id)).map(e => e.id);
        if(idsAAsignar.length){
          const { error } = await sb.from('estaciones').update({ zona_id: zona.id }).in('id', idsAAsignar);
          if(error){ alert('Error al asignar puestos: ' + error.message); return; }
        }
        if(idsAQuitar.length){
          const { error } = await sb.from('estaciones').update({ zona_id: null }).in('id', idsAQuitar);
          if(error){ alert('Error al quitar puestos: ' + error.message); return; }
        }
        renderConfigZonas(cont);
      };
    };
  });

  document.getElementById('btn-add-zona').onclick = async () => {
    const titulo = document.getElementById('zn-titulo').value.trim();
    if(!titulo){ alert('Ponle un título.'); return; }
    const zonaPadreId = document.getElementById('zn-padre').value || null;
    const orden = (zonas || []).filter(z => z.zona_padre_id === zonaPadreId).length;
    const { error } = await sb.from('planta_zonas').insert({
      id: 'z' + Date.now(), titulo, zona_padre_id: zonaPadreId, orden, x:0, y:0, w:0, h:0
    });
    if(error){ alert('Error: ' + error.message); return; }
    renderConfigZonas(cont);
  };
}

/* ---- Órdenes (OT) — subida de "OT LANZADAS" desde Excel ---- */
const COLUMNAS_OT = {
  numero_ot: 'Nº orden producción',
  tipo_ot: 'Tipo OT',
  centro_trabajo: 'Centro Trabajo',
  descripcion_centro_trabajo: 'Descripcion Centro Trabajo',
  cod_conexion_ruta: 'Cód. conexión ruta',
  codigo_programa: 'Codigo Programa',
  producto_final: 'Producto Final',
  producto_linea: 'Producto Linea',
  variante_linea: 'Variante Linea',
  color_principal: 'Color Julia Producto',
  color_alternativo: 'Color Julia OT',
  cantidad: 'Cantidad Pendiente',
  fecha_vencimiento: 'Fecha Vencimiento Linea'
};

function renderConfigOrdenes(cont){
  cont.innerHTML = `
    <div class="panel">
      <h2>Órdenes de fabricación (OT lanzadas)</h2>
      <p style="color:var(--ink-suave);max-width:640px;">
        Sube aquí el Excel "OT LANZADAS" tal cual lo exporta el ERP. Las columnas se leen por su nombre de cabecera
        (no por letra de columna), así que aunque el ERP añada o mueva columnas en el futuro, seguirá funcionando
        mientras los nombres de cabecera no cambien.
      </p>
      <ul style="color:var(--ink-suave);font-size:14px;line-height:1.8;">
        <li><b>Color:</b> "Color Julia Producto"; si está vacío o empieza por "PER" (PERA, PERB, PERC... = pendiente de personalizar), se usa "Color Julia OT"</li>
        <li><b>Cantidad:</b> "Cantidad Pendiente"</li>
        <li><b>Fecha de vencimiento:</b> "Fecha Vencimiento Línea"</li>
        <li><b>Clave de la línea:</b> Nº de orden + Variante Línea (una OT puede tener varias líneas/variantes)</li>
      </ul>
      <div style="margin-top:18px;display:flex;align-items:center;gap:16px;">
        <input type="file" id="ot-archivo" accept=".xlsx,.xls">
        <button class="btn-moderno primario" id="btn-importar-ot" disabled>Reemplazar órdenes en la base de datos</button>
      </div>
      <div id="ot-estado" style="margin-top:16px;font-size:14px;"></div>
      <div style="margin-top:22px;padding-top:18px;border-top:1px solid var(--borde);">
        <button class="btn-moderno" id="btn-exportar-sku-incompletos">Exportar SKU con datos incompletos (.xlsx)</button>
        <p style="color:var(--ink-suave);font-size:13px;margin:10px 0 0;max-width:640px;">
          Genera un Excel con dos hojas: OT pendientes cuyo SKU no está en "sku_mapeo" y OT pendientes cuyo
          sku_raiz no tiene tiempo definido en Tapizado — la misma comprobación que hace el solver al generar el plan.
        </p>
        <div id="ot-export-estado" style="margin-top:10px;font-size:14px;"></div>
      </div>
    </div>
  `;

  let filasParaImportar = null;

  const inputArchivo = document.getElementById('ot-archivo');
  const btnImportar = document.getElementById('btn-importar-ot');
  const estadoEl = document.getElementById('ot-estado');

  inputArchivo.onchange = async () => {
    const file = inputArchivo.files[0];
    filasParaImportar = null;
    btnImportar.disabled = true;
    if(!file) return;

    estadoEl.textContent = 'Leyendo el Excel...';
    try{
      const buffer = await file.arrayBuffer();
      const wb = XLSX.read(buffer, { type: 'array', cellDates: true });
      const hoja = wb.Sheets[wb.SheetNames[0]];
      const filas = XLSX.utils.sheet_to_json(hoja, { defval: null });

      if(!filas.length){
        estadoEl.textContent = 'El Excel no tiene filas de datos.';
        return;
      }

      // comprobamos que existan las cabeceras que necesitamos
      const cabecerasHoja = Object.keys(filas[0]);
      const faltantes = Object.values(COLUMNAS_OT).filter(nombre => !cabecerasHoja.includes(nombre));
      if(faltantes.length){
        estadoEl.innerHTML = `<span style="color:var(--rojo);">Faltan columnas esperadas en el Excel: ${faltantes.join(', ')}</span>`;
        return;
      }

      filasParaImportar = filas.map(f => {
        const colorPrincipal = typeof f[COLUMNAS_OT.color_principal] === 'string' ? f[COLUMNAS_OT.color_principal].trim() : f[COLUMNAS_OT.color_principal];
        const colorAlternativo = typeof f[COLUMNAS_OT.color_alternativo] === 'string' ? f[COLUMNAS_OT.color_alternativo].trim() : f[COLUMNAS_OT.color_alternativo];
        const principalNoValido = colorPrincipal === null || colorPrincipal === '' || /^PER/i.test(colorPrincipal);
        const color = principalNoValido ? (colorAlternativo || null) : colorPrincipal;

        const fechaRaw = f[COLUMNAS_OT.fecha_vencimiento];
        let fecha = null;
        if(fechaRaw instanceof Date && !isNaN(fechaRaw)){
          // isoLocal, no toISOString(): esta última convierte a UTC y desplaza la fecha
          // un día hacia atrás en España (por delante de UTC), como ya pasó en Planificación.
          fecha = isoLocal(fechaRaw);
        }

        return {
          numero_ot: f[COLUMNAS_OT.numero_ot],
          tipo_ot: f[COLUMNAS_OT.tipo_ot],
          centro_trabajo: f[COLUMNAS_OT.centro_trabajo] !== null ? String(f[COLUMNAS_OT.centro_trabajo]) : null,
          descripcion_centro_trabajo: f[COLUMNAS_OT.descripcion_centro_trabajo],
          cod_conexion_ruta: f[COLUMNAS_OT.cod_conexion_ruta],
          codigo_programa: f[COLUMNAS_OT.codigo_programa],
          producto_final: f[COLUMNAS_OT.producto_final],
          producto_linea: f[COLUMNAS_OT.producto_linea],
          variante_linea: f[COLUMNAS_OT.variante_linea] !== null ? String(f[COLUMNAS_OT.variante_linea]) : null,
          color,
          cantidad: f[COLUMNAS_OT.cantidad],
          fecha_vencimiento: fecha
        };
      }).filter(f => f.numero_ot); // descarta filas sin nº de OT (p.ej. filas en blanco al final)

      estadoEl.innerHTML = `Listo: <b>${filasParaImportar.length}</b> líneas de OT detectadas. Al pulsar el botón se <b>borrará todo</b> lo que haya ahora en la tabla "ordenes" y se sustituirá por esto.`;
      btnImportar.disabled = false;
    } catch(err){
      estadoEl.innerHTML = `<span style="color:var(--rojo);">Error leyendo el archivo: ${err.message}</span>`;
    }
  };

  btnImportar.onclick = async () => {
    if(!filasParaImportar || !filasParaImportar.length) return;
    if(!confirm(`Vas a reemplazar todas las OT actuales por las ${filasParaImportar.length} líneas de este Excel. ¿Continuar?`)) return;

    btnImportar.disabled = true;
    try{
      estadoEl.textContent = 'Borrando las órdenes actuales...';
      const { error: errBorrado } = await sb.from('ordenes').delete().gt('id', 0);
      if(errBorrado) throw errBorrado;

      const bloque = 500;
      for(let i = 0; i < filasParaImportar.length; i += bloque){
        const trozo = filasParaImportar.slice(i, i + bloque);
        estadoEl.textContent = `Importando ${Math.min(i + bloque, filasParaImportar.length)} de ${filasParaImportar.length}...`;
        const { error } = await sb.from('ordenes').insert(trozo);
        if(error) throw error;
      }
      estadoEl.innerHTML = `<span style="color:var(--verde);">Importación completada: ${filasParaImportar.length} líneas de OT cargadas.</span>`;
    } catch(err){
      estadoEl.innerHTML = `<span style="color:var(--rojo);">Error importando: ${err.message}</span>`;
    } finally {
      btnImportar.disabled = false;
    }
  };

  document.getElementById('btn-exportar-sku-incompletos').onclick = (ev) => {
    exportarSkuIncompletos(document.getElementById('ot-export-estado'), ev.target);
  };
}

/* ---- Exportar a Excel los SKU pendientes sin sku_mapeo o sin tiempo_min en Tapizado
   (misma comprobación que hace conector_solver_db.py en calcular_pendientes) ---- */
async function exportarSkuIncompletos(estadoEl, btn){
  if(btn) btn.disabled = true;
  estadoEl.textContent = 'Calculando OT pendientes...';
  try{
    // Todas con sbTodo: ordenes (miles de líneas), sku_mapeo y eventos superan el límite de 1000 filas.
    const [{ data: procesos }, ordenes, mapeo] = await Promise.all([
      sb.from('procesos').select('id, nombre'),
      sbTodo(() => sb.from('ordenes')
        .select('id, numero_ot, tipo_ot, codigo_programa, producto_final, producto_linea, cantidad, fecha_vencimiento')
        .not('fecha_vencimiento', 'is', null)
        .order('id')),
      sbTodo(() => sb.from('sku_mapeo').select('sku, sku_raiz').order('sku'))
    ]);

    const procesoTapizado = (procesos || []).find(p => (p.nombre || '').toLowerCase() === 'tapizado');
    const procesoTapizadoId = procesoTapizado ? procesoTapizado.id : 4;

    const [tiempos, eventos] = await Promise.all([
      sbTodo(() => sb.from('tiempos_operacion').select('sku_raiz, tiempo_min').eq('proceso_id', procesoTapizadoId).order('sku_raiz')),
      sbTodo(() => sb.from('eventos_produccion').select('ot_numero, cantidad_pza')
        .eq('proceso_id', procesoTapizadoId).eq('tipo_evento', 'ciclo_fin').not('ot_numero', 'is', null)
        .order('id'))
    ]);

    const skuRaizPorSku = {};
    (mapeo || []).forEach(m => { skuRaizPorSku[m.sku] = m.sku_raiz; });
    const tienTiempoTapizado = new Set((tiempos || []).map(t => t.sku_raiz));
    const producidoPorOt = {};
    (eventos || []).forEach(e => {
      if(e.cantidad_pza == null) return;
      producidoPorOt[e.ot_numero] = (producidoPorOt[e.ot_numero] || 0) + Number(e.cantidad_pza);
    });

    // Agrupa por numero_ot para repartir lo ya producido entre sus líneas, igual que
    // calcular_pendientes() en conector_solver_db.py (no se resta por completo a cada línea).
    const lineasPorOt = {};
    (ordenes || []).forEach(o => { (lineasPorOt[o.numero_ot] = lineasPorOt[o.numero_ot] || []).push(o); });

    const sinSkuMapeo = [], sinTiempo = [];
    Object.entries(lineasPorOt).forEach(([numeroOt, lineas]) => {
      let restanteProducido = producidoPorOt[numeroOt] || 0;
      lineas.forEach(o => {
        const sku = o.producto_linea || o.producto_final;
        const cantidadTotal = Number(o.cantidad || 0);
        const consumido = Math.min(restanteProducido, cantidadTotal);
        restanteProducido -= consumido;
        const cantidadPendiente = cantidadTotal - consumido;
        if(cantidadPendiente <= 0) return; // ya producida del todo, no cuenta como pendiente

        if(!sku || !(sku in skuRaizPorSku)){
          sinSkuMapeo.push({
            numero_ot: o.numero_ot, tipo_ot: o.tipo_ot || 'Stock', codigo_programa: o.codigo_programa,
            producto_final: o.producto_final, producto_linea: o.producto_linea,
            cantidad_pendiente: cantidadPendiente, fecha_vencimiento: fmtFechaEs(o.fecha_vencimiento)
          });
          return;
        }
        const skuRaiz = skuRaizPorSku[sku];
        if(!tienTiempoTapizado.has(skuRaiz)){
          sinTiempo.push({
            numero_ot: o.numero_ot, tipo_ot: o.tipo_ot || 'Stock', codigo_programa: o.codigo_programa,
            sku, sku_raiz: skuRaiz, cantidad_pendiente: cantidadPendiente,
            fecha_vencimiento: fmtFechaEs(o.fecha_vencimiento)
          });
        }
      });
    });

    if(!sinSkuMapeo.length && !sinTiempo.length){
      estadoEl.innerHTML = `<span style="color:var(--verde);">Todo en orden: ninguna OT pendiente tiene SKU o tiempo de Tapizado sin definir.</span>`;
      return;
    }

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      wb, XLSX.utils.json_to_sheet(sinSkuMapeo.length ? sinSkuMapeo : [{ aviso: 'Ninguna OT pendiente sin sku_mapeo' }]),
      'Sin sku_mapeo'
    );
    XLSX.utils.book_append_sheet(
      wb, XLSX.utils.json_to_sheet(sinTiempo.length ? sinTiempo : [{ aviso: 'Ninguna OT pendiente sin tiempo_min' }]),
      'Sin tiempo_min Tapizado'
    );
    XLSX.writeFile(wb, 'skus_sin_datos_maestros.xlsx');
    estadoEl.innerHTML = `<span style="color:var(--verde);">Exportado: ${sinSkuMapeo.length} OT sin sku_mapeo, ${sinTiempo.length} OT sin tiempo_min en Tapizado.</span>`;
  } catch(err){
    estadoEl.innerHTML = `<span style="color:var(--rojo);">Error exportando: ${err.message}</span>`;
  } finally {
    if(btn) btn.disabled = false;
  }
}

/* ============ VISTA: TRAZABILIDAD ============ */
let rangoTraza = 'hoy';
let filtroTextoTraza = '';
let filasTrazaCache = [];
const columnasOcultasTraza = new Set();
let fechaDesdeTraza = '';
let fechaHastaTraza = '';
let zonaFiltroTrazaId = null;

const COLUMNAS_TRAZA = [
  { key:'ot', label:'OT' },
  { key:'producto', label:'Producto' },
  { key:'sku', label:'SKU' },
  { key:'programa', label:'Programa' },
  { key:'color', label:'Color' },
  { key:'vence', label:'Vence' },
  { key:'operario', label:'Operario' },
  { key:'estaciones', label:'Estaciones' },
  { key:'piezas', label:'Piezas', num:true },
  { key:'retrabajos', label:'Retrabajos', num:true },
  { key:'cambiosPieza', label:'Cambios de pieza', num:true },
  { key:'incidencias', label:'Incidencias', num:true },
  { key:'tiempoParado', label:'T. parado (incidencias)', num:true },
  { key:'tiempoMedio', label:'T. medio/pza', num:true },
  { key:'primera', label:'Primera pieza' },
  { key:'ultima', label:'Última pieza' }
];

async function renderTrazabilidad(cont){
  const { data: zonasTraza } = await sb.from('planta_zonas').select('*');
  cont.innerHTML = `
    <h1 class="titulo-vista">Trazabilidad</h1>
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;margin-bottom:12px;">
      <div class="rango-btns" id="rango-btns-traza">
        <button data-rango="hoy">Hoy</button>
        <button data-rango="ayer">Ayer</button>
        <button data-rango="semana_actual">Esta semana</button>
        <button data-rango="todo">Todo</button>
        <button data-rango="personalizado">Rango concreto</button>
      </div>
      <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
        <select id="zona-filtro-traza" style="height:33px;padding:0 10px;border:1px solid var(--borde-fuerte);background:var(--card);font-family:var(--sans);font-size:12.5px;">
          <option value="">Toda la planta</option>
          ${opcionesZonaHtml(zonasTraza)}
        </select>
        <input type="text" id="buscador-traza" placeholder="Buscar por OT, SKU o programa..."
          style="padding:9px 14px;border:1px solid var(--borde);border-radius:5px;font-size:13px;min-width:260px;font-family:var(--sans);">
      </div>
    </div>
    <div id="fechas-personalizadas-traza" style="display:none;gap:12px;align-items:end;margin-bottom:16px;" class="rango-btns">
      <div>
        <label style="display:block;font-size:12px;font-family:system-ui,sans-serif;color:var(--ink-suave);margin-bottom:4px;">Desde</label>
        <input type="date" id="fecha-desde-traza" value="${fechaDesdeTraza}">
      </div>
      <div>
        <label style="display:block;font-size:12px;font-family:system-ui,sans-serif;color:var(--ink-suave);margin-bottom:4px;">Hasta</label>
        <input type="date" id="fecha-hasta-traza" value="${fechaHastaTraza}">
      </div>
      <button id="btn-aplicar-fechas-traza" style="padding:9px 18px;border:none;border-radius:5px;color:white;background:var(--terracota);cursor:pointer;font-weight:600;">Aplicar</button>
    </div>
    <div id="aviso-columnas-traza" style="margin-bottom:8px;font-size:12px;color:var(--ink-suave);"></div>
    <style id="estilo-cols-traza"></style>
    <div class="panel" style="overflow-x:auto;">
      <div id="cuerpo-traza"><div class="vacio">Cargando...</div></div>
    </div>
  `;

  document.querySelectorAll('#rango-btns-traza button').forEach(b => {
    b.classList.toggle('activo', b.dataset.rango === rangoTraza);
    b.onclick = () => {
      rangoTraza = b.dataset.rango;
      document.getElementById('fechas-personalizadas-traza').style.display = rangoTraza === 'personalizado' ? 'flex' : 'none';
      document.querySelectorAll('#rango-btns-traza button').forEach(x => x.classList.toggle('activo', x === b));
      if(rangoTraza !== 'personalizado') cargarYPintarTrazabilidad();
    };
  });
  document.getElementById('fechas-personalizadas-traza').style.display = rangoTraza === 'personalizado' ? 'flex' : 'none';
  document.getElementById('btn-aplicar-fechas-traza').onclick = () => {
    fechaDesdeTraza = document.getElementById('fecha-desde-traza').value;
    fechaHastaTraza = document.getElementById('fecha-hasta-traza').value;
    if(fechaDesdeTraza && fechaHastaTraza) cargarYPintarTrazabilidad();
  };
  document.getElementById('buscador-traza').oninput = (e) => {
    filtroTextoTraza = e.target.value.trim().toLowerCase();
    pintarTablaTraza();
  };

  const selectorZonaTraza = document.getElementById('zona-filtro-traza');
  selectorZonaTraza.value = zonaFiltroTrazaId || '';
  selectorZonaTraza.onchange = () => {
    zonaFiltroTrazaId = selectorZonaTraza.value || null;
    cargarYPintarTrazabilidad();
  };

  await cargarYPintarTrazabilidad();
}

function rangoActualTraza(){
  if(rangoTraza === 'todo') return null;
  if(rangoTraza === 'personalizado'){
    if(!fechaDesdeTraza || !fechaHastaTraza) return null;
    const desde = new Date(fechaDesdeTraza + 'T00:00:00');
    const hasta = new Date(fechaHastaTraza + 'T23:59:59.999');
    return { desde, hasta };
  }
  return rangoFechas(rangoTraza);
}

async function cargarYPintarTrazabilidad(){
  await cargarCatalogos();
  const cuerpo = document.getElementById('cuerpo-traza');
  if(cuerpo) cuerpo.innerHTML = '<div class="vacio">Cargando...</div>';

  const rango = rangoActualTraza();

  let idsEstacionesZona = null;
  if(zonaFiltroTrazaId){
    const [{ data: zonasTraza }, { data: estacionesTraza }] = await Promise.all([
      sb.from('planta_zonas').select('*'),
      sb.from('estaciones').select('id, zona_id')
    ]);
    idsEstacionesZona = estacionesDeZona(zonaFiltroTrazaId, zonasTraza || [], estacionesTraza || []).map(e => e.id);
  }

  let eventos;
  try{
    eventos = await sbTodo(() => {
      let query = sb.from('eventos_produccion')
        .select('tipo_evento, motivo_parada_id, sku_raiz, cantidad_pza, ts, ot_numero, turno_id, estacion_id, empleado_id')
        .order('ts', { ascending: true }).order('id', { ascending: true });
      if(rango) query = query.gte('ts', rango.desde.toISOString()).lt('ts', rango.hasta.toISOString());
      if(idsEstacionesZona) query = query.in('estacion_id', idsEstacionesZona.length ? idsEstacionesZona : ['__ninguna__']);
      return query;
    });
  } catch(error){
    if(cuerpo) cuerpo.innerHTML = `<div class="vacio">Error cargando: ${error.message}</div>`;
    return;
  }

  const [{ data: empleados }, { data: estaciones }] = await Promise.all([
    sb.from('empleados').select('id, codigo, nombre'),
    sb.from('estaciones').select('id, codigo')
  ]);
  const nombreEmpleado = {}; (empleados || []).forEach(e => { nombreEmpleado[e.id] = e.nombre || e.codigo; });
  const codigoEstacion = {}; (estaciones || []).forEach(e => { codigoEstacion[e.id] = e.codigo; });

  // agregación por OT + operario (si dos tapiceros distintos han hecho la misma OT, salen
  // en dos filas separadas); cuando la pieza no tiene OT asociada, se agrupa por referencia + operario
  const grupos = {};
  function grupoDe(key){
    if(!grupos[key]) grupos[key] = {
      ot_numero: null, sku_raiz: null, empleado_id: null, piezas: 0, retrabajos: 0,
      cambiosPieza: 0, incidencias: 0,
      tiempoParadoMin: 0, tiempoCicloTotalMin: 0, tiempoCicloCount: 0,
      estaciones: new Set(), primeraTs: Infinity, ultimaTs: -Infinity
    };
    return grupos[key];
  }
  const claveDe = e => (e.ot_numero || ('SKU|' + e.sku_raiz)) + '||' + e.empleado_id;
  const esCambioDePieza = motivoId => (motivosPorId[motivoId] || '').toUpperCase().includes('CAMBIO DE PIEZA');

  const ciclosAbiertos = {};   // turno_id -> { ts }
  const paradasAbiertas = {};  // turno_id -> { ts, key, motivoId }

  (eventos || []).forEach(e => {
    if(!e.sku_raiz && !e.ot_numero) return;
    const ts = new Date(e.ts).getTime();
    if(e.tipo_evento === 'ciclo_inicio'){
      ciclosAbiertos[e.turno_id] = { ts };
    }
    if(e.tipo_evento === 'ciclo_fin'){
      const key = claveDe(e);
      const g = grupoDe(key);
      g.ot_numero = e.ot_numero; g.sku_raiz = e.sku_raiz; g.empleado_id = e.empleado_id;
      g.piezas += (e.cantidad_pza || 1);
      g.estaciones.add(e.estacion_id);
      if(ts < g.primeraTs) g.primeraTs = ts;
      if(ts > g.ultimaTs) g.ultimaTs = ts;
      const abierto = ciclosAbiertos[e.turno_id];
      if(abierto && abierto.ts <= ts){
        g.tiempoCicloTotalMin += (ts - abierto.ts) / 60000;
        g.tiempoCicloCount += 1;
      }
      delete ciclosAbiertos[e.turno_id];
    }
    if(e.tipo_evento === 'retrabajo'){
      const key = claveDe(e);
      const g = grupoDe(key);
      if(!g.ot_numero) g.ot_numero = e.ot_numero;
      if(!g.sku_raiz) g.sku_raiz = e.sku_raiz;
      if(!g.empleado_id) g.empleado_id = e.empleado_id;
      g.retrabajos += (e.cantidad_pza || 1);
    }
    if(e.tipo_evento === 'parada_inicio'){
      paradasAbiertas[e.turno_id] = { ts, key: claveDe(e), motivoId: e.motivo_parada_id };
    }
    if(e.tipo_evento === 'parada_fin'){
      const abierta = paradasAbiertas[e.turno_id];
      if(abierta){
        const g = grupoDe(abierta.key);
        if(esCambioDePieza(abierta.motivoId)){
          // el cambio de pieza es un paso normal del proceso, no una incidencia:
          // se cuenta aparte y no suma al tiempo parado por incidencias
          g.cambiosPieza += 1;
        } else {
          g.incidencias += 1;
          g.tiempoParadoMin += (ts - abierta.ts) / 60000;
        }
        delete paradasAbiertas[e.turno_id];
      }
    }
  });

  // resolvemos los datos de OT / descripción de producto
  const numerosOt = [...new Set(Object.values(grupos).map(g => g.ot_numero).filter(Boolean))];
  let ordenesPorNumero = {};
  if(numerosOt.length){
    const { data: ordenes } = await sb.from('ordenes')
      .select('numero_ot, producto_final, producto_linea, codigo_programa, color, fecha_vencimiento')
      .in('numero_ot', numerosOt);
    (ordenes || []).forEach(o => { ordenesPorNumero[o.numero_ot] = o; });
  }
  const skusParaDescripcion = [...new Set(
    Object.values(ordenesPorNumero).map(o => o.producto_linea || o.producto_final).filter(Boolean)
  )];
  let descripcionPorSkuTraza = {};
  if(skusParaDescripcion.length){
    const { data: descs } = await sb.from('descripcion_articulos').select('sku, descripcion').in('sku', skusParaDescripcion);
    (descs || []).forEach(d => { descripcionPorSkuTraza[d.sku] = d.descripcion; });
  }
  const skusSinOt = [...new Set(
    Object.values(grupos).filter(g => !g.ot_numero).map(g => g.sku_raiz).filter(Boolean)
  )];
  let descripcionSkuRaiz = {};
  if(skusSinOt.length){
    const { data: raices } = await sb.from('sku_raiz').select('sku_raiz, descripcion').in('sku_raiz', skusSinOt);
    (raices || []).forEach(r => { descripcionSkuRaiz[r.sku_raiz] = r.descripcion; });
  }

  filasTrazaCache = Object.values(grupos).map(g => {
    const orden = g.ot_numero ? ordenesPorNumero[g.ot_numero] : null;
    const skuOriginal = orden ? (orden.producto_linea || orden.producto_final) : g.sku_raiz;
    const descripcion = orden
      ? (descripcionPorSkuTraza[skuOriginal] || null)
      : (descripcionSkuRaiz[g.sku_raiz] || null);
    return {
      ot: g.ot_numero || 'Sin OT',
      producto: descripcion || '(sin descripción)',
      sku: skuOriginal || '—',
      programa: orden ? (orden.codigo_programa || '—') : '—',
      color: orden ? (orden.color || '—') : '—',
      vence: orden ? (fmtFechaEs(orden.fecha_vencimiento) || '—') : '—',
      operario: nombreEmpleado[g.empleado_id] || '—',
      estaciones: [...g.estaciones].map(id => codigoEstacion[id] || '—').join(', ') || '—',
      piezas: g.piezas,
      retrabajos: g.retrabajos,
      cambiosPieza: g.cambiosPieza,
      incidencias: g.incidencias,
      tiempoParado: fmtCron(g.tiempoParadoMin),
      tiempoMedio: g.tiempoCicloCount ? fmtCron(g.tiempoCicloTotalMin / g.tiempoCicloCount) : '—',
      primera: g.primeraTs !== Infinity ? new Date(g.primeraTs).toLocaleString('es-ES', { day:'2-digit', month:'2-digit', year:'2-digit', hour:'2-digit', minute:'2-digit' }) : '—',
      ultima: g.ultimaTs !== -Infinity ? new Date(g.ultimaTs).toLocaleString('es-ES', { day:'2-digit', month:'2-digit', year:'2-digit', hour:'2-digit', minute:'2-digit' }) : '—',
      _ultimaTs: g.ultimaTs
    };
  }).sort((a, b) => b._ultimaTs - a._ultimaTs);

  pintarTablaTraza();
}

function pintarTablaTraza(){
  const cuerpo = document.getElementById('cuerpo-traza');
  if(!cuerpo) return;

  const filtro = filtroTextoTraza;
  const filas = filtro
    ? filasTrazaCache.filter(f => [f.ot, f.sku, f.programa, f.producto].some(v => (v || '').toLowerCase().includes(filtro)))
    : filasTrazaCache;

  if(!filas.length){
    cuerpo.innerHTML = `<div class="vacio">No hay piezas fabricadas en este periodo.</div>`;
    return;
  }

  const encabezado = COLUMNAS_TRAZA.map(c =>
    `<th class="col-${c.key}" data-key="${c.key}" title="Doble clic para ocultar esta columna" style="cursor:pointer;text-align:${c.num ? 'right' : 'left'};">${c.label}</th>`
  ).join('');
  const filasHtml = filas.map(f => `
    <tr>
      ${COLUMNAS_TRAZA.map(c => `<td class="col-${c.key}${c.num ? ' num' : ''}" style="text-align:${c.num ? 'right' : 'left'};">${f[c.key]}</td>`).join('')}
    </tr>`).join('');

  cuerpo.innerHTML = `<table><thead><tr>${encabezado}</tr></thead><tbody>${filasHtml}</tbody></table>`;

  cuerpo.querySelectorAll('thead th[data-key]').forEach(th => {
    th.ondblclick = () => {
      columnasOcultasTraza.add(th.dataset.key);
      aplicarVisibilidadColumnasTraza();
    };
  });

  aplicarVisibilidadColumnasTraza();
}

function aplicarVisibilidadColumnasTraza(){
  const estilo = document.getElementById('estilo-cols-traza');
  if(estilo) estilo.textContent = [...columnasOcultasTraza].map(k => `.col-${k}{display:none;}`).join('\n');

  const aviso = document.getElementById('aviso-columnas-traza');
  if(!aviso) return;
  if(columnasOcultasTraza.size){
    const nombres = [...columnasOcultasTraza].map(k => (COLUMNAS_TRAZA.find(c => c.key === k) || {}).label || k);
    aviso.innerHTML = `Columnas ocultas: ${nombres.join(', ')} — <a href="#" id="btn-mostrar-todas-traza" style="color:var(--terracota);">mostrar todas</a>`;
    const btn = document.getElementById('btn-mostrar-todas-traza');
    if(btn) btn.onclick = (e) => { e.preventDefault(); columnasOcultasTraza.clear(); aplicarVisibilidadColumnasTraza(); };
  } else {
    aviso.innerHTML = `Doble clic en el encabezado de una columna para ocultarla.`;
  }
}


/* ---- Nombres de artículos — subida de "DESCRIPCIÓN SKU" desde Excel ---- */
function renderConfigDescripciones(cont){
  cont.innerHTML = `
    <div class="panel">
      <h2>Nombres de artículos (descripción por SKU)</h2>
      <p style="color:var(--ink-suave);max-width:640px;">
        Sube aquí el Excel de descripciones de artículos (columnas "Nº" y "DESCRIPCION"). Esta tabla es la que usa
        la tablet del operario para mostrar el nombre del producto de cada OT.
      </p>
      <p style="color:var(--ink-suave);max-width:640px;">
        A diferencia de las OT, aquí <b>no se borra nada</b>: cada subida añade o actualiza los SKU que traiga el
        Excel, y conserva los que ya había de subidas anteriores.
      </p>
      <div style="margin-top:18px;display:flex;align-items:center;gap:16px;">
        <input type="file" id="desc-archivo" accept=".xlsx,.xls">
        <button class="btn-moderno primario" id="btn-importar-desc" disabled>Subir / actualizar nombres</button>
      </div>
      <div id="desc-estado" style="margin-top:16px;font-size:14px;"></div>
    </div>
  `;

  let filasParaImportar = null;

  const inputArchivo = document.getElementById('desc-archivo');
  const btnImportar = document.getElementById('btn-importar-desc');
  const estadoEl = document.getElementById('desc-estado');

  inputArchivo.onchange = async () => {
    const file = inputArchivo.files[0];
    filasParaImportar = null;
    btnImportar.disabled = true;
    if(!file) return;

    estadoEl.textContent = 'Leyendo el Excel...';
    try{
      const buffer = await file.arrayBuffer();
      const wb = XLSX.read(buffer, { type: 'array' });
      const hoja = wb.Sheets[wb.SheetNames[0]];
      const filas = XLSX.utils.sheet_to_json(hoja, { defval: null });

      if(!filas.length){
        estadoEl.textContent = 'El Excel no tiene filas de datos.';
        return;
      }

      const cabecerasHoja = Object.keys(filas[0]);
      const colSku = cabecerasHoja.find(c => c.trim().toUpperCase() === 'Nº' || c.trim().toUpperCase() === 'N°' || c.trim().toUpperCase() === 'NO');
      const colDesc = cabecerasHoja.find(c => c.trim().toUpperCase().startsWith('DESCRIPCION') || c.trim().toUpperCase().startsWith('DESCRIPCIÓN'));

      if(!colSku || !colDesc){
        estadoEl.innerHTML = `<span style="color:var(--rojo);">No encuentro las columnas "Nº" y "DESCRIPCION" en este Excel.</span>`;
        return;
      }

      filasParaImportar = filas
        .map(f => ({ sku: f[colSku], descripcion: f[colDesc] }))
        .filter(f => f.sku);

      estadoEl.innerHTML = `Listo: <b>${filasParaImportar.length}</b> artículos detectados. Se añadirán o actualizarán en la tabla "descripcion_articulos".`;
      btnImportar.disabled = false;
    } catch(err){
      estadoEl.innerHTML = `<span style="color:var(--rojo);">Error leyendo el archivo: ${err.message}</span>`;
    }
  };

  btnImportar.onclick = async () => {
    if(!filasParaImportar || !filasParaImportar.length) return;

    btnImportar.disabled = true;
    try{
      const bloque = 500;
      for(let i = 0; i < filasParaImportar.length; i += bloque){
        const trozo = filasParaImportar.slice(i, i + bloque);
        estadoEl.textContent = `Guardando ${Math.min(i + bloque, filasParaImportar.length)} de ${filasParaImportar.length}...`;
        const { error } = await sb.from('descripcion_articulos').upsert(trozo, { onConflict: 'sku' });
        if(error) throw error;
      }
      estadoEl.innerHTML = `<span style="color:var(--verde);">Guardado: ${filasParaImportar.length} nombres de artículo actualizados.</span>`;
    } catch(err){
      estadoEl.innerHTML = `<span style="color:var(--rojo);">Error guardando: ${err.message}</span>`;
    } finally {
      btnImportar.disabled = false;
    }
  };
}

/* ============ VISTA: PLANIFICACIÓN ============ */
let planificacionModo = 'semana'; // 'semana' | 'dia' | 'ahora'

async function cargarPlanActivo(){
  const { data: plan } = await sb.from('plan_diario').select('*').eq('activo', true).maybeSingle();
  if(!plan) return { plan: null, filas: [] };
  // Un plan puede tener miles de líneas (con el reparto entre días/tapiceros y las
  // "pendiente" incluidas) — Supabase solo devuelve 1000 filas por página, así que
  // hay que paginar o se pierden silenciosamente las que sobren de la primera página.
  const filas = [];
  const tamPagina = 1000;
  let desde = 0;
  while(true){
    const { data, error } = await sb.from('asignaciones')
      .select('*, empleados(id, nombre, turno_tipo_id)')
      .eq('plan_id', plan.id)
      .order('hora_inicio', { ascending: true })
      .range(desde, desde + tamPagina - 1);
    if(error){ console.error('Error cargando asignaciones:', error); break; }
    filas.push(...(data || []));
    if(!data || data.length < tamPagina) break;
    desde += tamPagina;
  }
  return { plan, filas };
}

function isoLocal(d){
  // A diferencia de d.toISOString() (que convierte a UTC y puede desplazar
  // un día hacia atrás en zonas horarias por delante de UTC), esto mantiene
  // la fecha del calendario local tal cual.
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

function diasLaborablesPlan(desdeIso, hastaIso){
  const dias = [];
  let d = new Date(desdeIso + 'T00:00:00');
  const hasta = new Date(hastaIso + 'T00:00:00');
  while(d <= hasta){
    const dow = d.getDay(); // 0=domingo..6=sábado
    if(dow >= 1 && dow <= 5) dias.push(isoLocal(d));
    d.setDate(d.getDate() + 1);
  }
  return dias;
}

function fmtHoraCorta(iso){
  return new Date(iso).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
}

/* ---- Utilidades compartidas: vista Día de Planificación ---- */
let planifZoomMin = 30; // 15 | 30 | 60
let arrastrandoPlanificacion = false; // true mientras se arrastra un bloque de Planificación

// Número de semana ISO-8601 de una fecha 'YYYY-MM-DD'.
function semanaIso(fechaIso){
  if(!fechaIso) return null;
  const d = new Date(fechaIso + 'T00:00:00');
  d.setDate(d.getDate() + 4 - (d.getDay() || 7));
  const inicioAnio = new Date(d.getFullYear(), 0, 1);
  return Math.ceil((((d - inicioAnio) / 86400000) + 1) / 7);
}

// Diferencia en días naturales entre dos fechas 'YYYY-MM-DD' (a - b).
function difDiasFechas(fechaA, fechaB){
  if(!fechaA || !fechaB) return 0;
  const a = new Date(String(fechaA).slice(0, 10) + 'T00:00:00');
  const b = new Date(String(fechaB).slice(0, 10) + 'T00:00:00');
  return Math.round((a - b) / 86400000);
}

// Para cada numero_ot, la última fecha (entre todas sus filas de `asignaciones`,
// aunque estén repartidas en varios días) en la que esa OT tiene trabajo planificado.
function calcularUltimaFechaPorOt(filas){
  const ultima = {};
  filas.forEach(f => {
    if(!f.numero_ot || !f.fecha) return;
    if(!ultima[f.numero_ot] || f.fecha > ultima[f.numero_ot]) ultima[f.numero_ot] = f.fecha;
  });
  return ultima;
}

// Días de retraso reales de una fila: se calculan sobre cuándo termina de verdad
// esa OT (su última fecha planificada), no sobre el tramo suelto de este día.
function diasRetrasoReal(fila, ultimaFechaPorOt){
  if(!fila.fecha_vencimiento) return 0;
  const ultimaFecha = (fila.numero_ot && ultimaFechaPorOt[fila.numero_ot]) || fila.fecha;
  return Math.max(difDiasFechas(ultimaFecha, fila.fecha_vencimiento), 0);
}

// Igual que diasRetrasoReal, pero sin recortar a 0: negativo = termina con margen antes
// del vencimiento, positivo = termina tarde. Solo para mostrarlo, no para priorizar.
function diferenciaDiasReal(fila, ultimaFechaPorOt){
  if(!fila.fecha_vencimiento) return 0;
  const ultimaFecha = (fila.numero_ot && ultimaFechaPorOt[fila.numero_ot]) || fila.fecha;
  return difDiasFechas(ultimaFecha, fila.fecha_vencimiento);
}

// Texto +N/-N en vez de "En plazo"/"N días de retraso": positivo = tarde, negativo = margen.
function etiquetaDiferenciaDias(diferencia){
  const signo = diferencia > 0 ? '+' : '';
  return { texto: `${signo}${diferencia}d`, clase: diferencia > 0 ? 'tarde' : 'ok' };
}

// Descripciones de sku_raiz (mismo patrón que usa Trazabilidad), cacheadas para no repetir consultas.
let descripcionSkuRaizCache = {};
async function cargarDescripcionesSkuRaiz(skus){
  const faltan = [...new Set(skus)].filter(s => s && !(s in descripcionSkuRaizCache));
  if(faltan.length){
    const { data } = await sb.from('sku_raiz').select('sku_raiz, descripcion').in('sku_raiz', faltan);
    (data || []).forEach(r => { descripcionSkuRaizCache[r.sku_raiz] = r.descripcion; });
    faltan.forEach(s => { if(!(s in descripcionSkuRaizCache)) descripcionSkuRaizCache[s] = null; });
  }
  return descripcionSkuRaizCache;
}

// Turno y meta de disponibilidad usados por el solver (conector_solver_db.py, clase Agenda),
// replicados aquí para calcular la capacidad diaria de un tapicero al arrastrar bloques.
const TURNO_PLANIF_DEFECTO = { inicio: 6 * 60 + 30, fin: 15 * 60 };
let configCapacidadCache = null;
async function cargarConfigCapacidad(){
  if(configCapacidadCache) return configCapacidadCache;
  const [{ data: turnos }, { data: metas }] = await Promise.all([
    sb.from('turnos_tipo').select('id, hora_inicio_std, hora_fin_std, es_extra'),
    sb.from('metas').select('clave, valor').eq('clave', 'disponibilidad')
  ]);
  const turnosPorId = {};
  (turnos || []).forEach(t => { turnosPorId[t.id] = t; });
  const metaDisp = (metas && metas[0] && metas[0].valor != null) ? Number(metas[0].valor) / 100 : 0.75;
  configCapacidadCache = { turnosPorId, metaDisp };
  return configCapacidadCache;
}
function turnoDeEmpleado(turnoTipoId, turnosPorId){
  const t = turnoTipoId ? turnosPorId[turnoTipoId] : null;
  if(!t || t.es_extra || !t.hora_inicio_std || !t.hora_fin_std) return TURNO_PLANIF_DEFECTO;
  const [hi, mi] = t.hora_inicio_std.split(':').map(Number);
  const [hf, mf] = t.hora_fin_std.split(':').map(Number);
  return { inicio: hi * 60 + mi, fin: hf * 60 + mf };
}
function capacidadDiariaMinutos(turno, metaDisp){
  return Math.max(0, turno.fin - turno.inicio) * metaDisp;
}
// Construye un ISO de fecha+hora local (misma convención que isoLocal/diasLaborablesPlan:
// se trabaja siempre en hora local del navegador, que es la de la fábrica).
function horaIsoDesde(fechaIso, minutosDelDia){
  const d = new Date(fechaIso + 'T00:00:00');
  d.setMinutes(d.getMinutes() + Math.round(minutosDelDia));
  return d.toISOString();
}

async function renderPlanificacion(cont){
  cont.innerHTML = `<h1 class="titulo-vista">Planificación</h1><div class="vacio">Cargando plan...</div>`;
  const { plan, filas } = await cargarPlanActivo();

  if(!plan){
    cont.innerHTML = `
      <h1 class="titulo-vista">Planificación</h1>
      <div class="panel"><div class="vacio">No hay ningún plan activo en <code>plan_diario</code>. Genera uno con el conector del solver (conector_solver_db.py).</div></div>
    `;
    return;
  }

  // Las filas "pendiente" son OT que se sacaron del plan (a mano, arrastrando) por no
  // caber o por ser menos urgentes que otra — ya no cuentan como trabajo programado.
  const filasActivas = filas.filter(f => f.estado !== 'pendiente');
  const filasPendientes = filas.filter(f => f.estado === 'pendiente');

  const empleadosMap = {};
  filasActivas.forEach(f => { if(f.empleados) empleadosMap[f.empleado_id] = f.empleados; });
  const empleados = Object.keys(empleadosMap).map(id => ({
    id: Number(id), nombre: empleadosMap[id].nombre, turno_tipo_id: empleadosMap[id].turno_tipo_id
  })).sort((a, b) => a.nombre.localeCompare(b.nombre));

  cont.innerHTML = `
    <h1 class="titulo-vista">Planificación</h1>
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;margin-bottom:16px;">
      <div class="planta-intro" style="margin:0;">
        Plan del ${fmtFechaEs(plan.fecha_inicio)} al ${fmtFechaEs(plan.fecha_fin)} ·
        generado ${new Date(plan.generado_en).toLocaleString('es-ES')} · ${filas.length} líneas
      </div>
      <div class="rango-btns" id="planif-modo-btns">
        <button data-modo="semana" class="${planificacionModo === 'semana' ? 'activo' : ''}">Semana</button>
        <button data-modo="dia" class="${planificacionModo === 'dia' ? 'activo' : ''}">Día</button>
        <button data-modo="ahora" class="${planificacionModo === 'ahora' ? 'activo' : ''}">Ahora mismo</button>
      </div>
    </div>
    <div class="panel" id="planif-panel"></div>
  `;

  document.querySelectorAll('#planif-modo-btns button').forEach(b => {
    b.addEventListener('click', () => {
      planificacionModo = b.dataset.modo;
      renderPlanificacion(cont);
    });
  });

  const panel = document.getElementById('planif-panel');
  if(planificacionModo === 'semana') renderPlanifSemana(panel, plan, filasActivas, empleados);
  else if(planificacionModo === 'dia') renderPlanifDia(panel, plan, filasActivas, empleados, filasPendientes);
  else renderPlanifAhora(panel, filasActivas, empleados);
}

function renderPlanifSemana(panel, plan, filas, empleados){
  const dias = diasLaborablesPlan(plan.fecha_inicio, plan.fecha_fin);
  const horasPorCelda = {};
  filas.forEach(f => {
    const clave = f.empleado_id + '|' + f.fecha;
    horasPorCelda[clave] = (horasPorCelda[clave] || 0) + (f.tiempo_estimado_min || 0) / 60;
  });
  const maxHoras = Math.max(1, ...Object.values(horasPorCelda));
  const nombreDia = iso => new Date(iso + 'T00:00:00').toLocaleDateString('es-ES', { weekday: 'short', day: 'numeric' });

  panel.innerHTML = `
    <h2>Horas planificadas por día (${dias.length} días)</h2>
    <div class="gantt-eje">
      <div></div>
      <div class="gantt-semana-grid" style="grid-template-columns:repeat(${dias.length},1fr);">
        ${dias.map(d => `<div class="gantt-semana-dia">${nombreDia(d)}</div>`).join('')}
      </div>
    </div>
    ${empleados.map(e => `
      <div class="gantt-fila">
        <div class="gantt-nombre">${e.nombre}</div>
        <div class="gantt-semana-grid" style="grid-template-columns:repeat(${dias.length},1fr);align-items:end;height:40px;">
          ${dias.map(d => {
            const h = horasPorCelda[e.id + '|' + d] || 0;
            const alto = Math.max(2, Math.round((h / maxHoras) * 36));
            const color = h === 0 ? '#E2E1DC' : 'var(--accent)';
            return `<div class="gantt-semana-celda" title="${nombreDia(d)}: ${h.toFixed(1)} h">
              <div class="gantt-semana-barra" style="height:${alto}px;background:${color};"></div>
            </div>`;
          }).join('')}
        </div>
      </div>
    `).join('')}
  `;
}

// Etiqueta corta de un día para los separadores de la regla de horas, ej. "LUN 21".
function fmtEtiquetaDiaCorta(fechaIso){
  const d = new Date(fechaIso + 'T00:00:00');
  return d.toLocaleDateString('es-ES', { weekday: 'short', day: 'numeric' }).replace(',', '').replace(/\./g, '').toUpperCase();
}

// Genera los separadores verticales entre días (y, si conEtiqueta, la etiqueta "LUN 21" de
// cada uno) para pintarlos tanto en la regla de horas como en cada pista de tapicero.
function separadoresDiaHtml(dias, anchoDia, conEtiqueta){
  return dias.map((d, i) => {
    const left = Math.round(i * anchoDia);
    const linea = i > 0 ? `<span class="gantt-separador-dia" style="left:${left}px;"></span>` : '';
    const etiqueta = conEtiqueta ? `<span class="etiqueta-dia" style="left:${left + 4}px;">${fmtEtiquetaDiaCorta(d)}</span>` : '';
    return linea + etiqueta;
  }).join('');
}

async function renderPlanifDia(panel, plan, filas, empleados, filasPendientes){
  filasPendientes = filasPendientes || [];
  const dias = diasLaborablesPlan(plan.fecha_inicio, plan.fecha_fin);

  // "días de retraso real" se calculan una vez por render, sobre TODAS las filas del
  // plan (una OT partida entre días puede tener tramos en otros días de la semana).
  const ultimaFechaPorOt = calcularUltimaFechaPorOt(filas);
  await cargarDescripcionesSkuRaiz([...filas, ...filasPendientes].map(f => f.sku_raiz));

  // El turno (y por tanto la ventana horaria del día) es por tapicero, pero para poder
  // compartir una única regla de horas y un único scroll sincronizado entre todas las
  // filas, aquí se usa una ventana común: la unión de los turnos de todos los tapiceros
  // mostrados, ampliada si algún bloque real cae fuera de ese margen (horas extra, etc.).
  // Dentro de esa ventana común, cada tapicero solo tendrá bloques en su propio horario.
  const { turnosPorId, metaDisp } = await cargarConfigCapacidad();
  let minMin = Infinity, maxMin = -Infinity;
  empleados.forEach(e => {
    const t = turnoDeEmpleado(e.turno_tipo_id, turnosPorId);
    if(t.inicio < minMin) minMin = t.inicio;
    if(t.fin > maxMin) maxMin = t.fin;
  });
  filas.forEach(f => {
    const ini = new Date(f.hora_inicio), fin = new Date(f.hora_fin);
    const iniMin = ini.getHours() * 60 + ini.getMinutes();
    const finMin = fin.getHours() * 60 + fin.getMinutes();
    if(iniMin < minMin) minMin = iniMin;
    if(finMin > maxMin) maxMin = finMin;
  });
  if(!isFinite(minMin) || !isFinite(maxMin) || maxMin <= minMin){
    minMin = TURNO_PLANIF_DEFECTO.inicio; maxMin = TURNO_PLANIF_DEFECTO.fin;
  }

  const pxPorMinuto = 70 / planifZoomMin;
  const anchoDia = Math.max(1, maxMin - minMin) * pxPorMinuto;
  const anchoTotal = Math.round(anchoDia * dias.length);
  const UMBRAL_TEXTO_PX = 90;

  const marcasHora = [];
  const pasoMarca = planifZoomMin;
  dias.forEach((d, i) => {
    for(let m = Math.floor(minMin / pasoMarca) * pasoMarca; m <= maxMin; m += pasoMarca){
      const izq = Math.round(i * anchoDia + (m - minMin) * pxPorMinuto);
      const etiqueta = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
      marcasHora.push(`<span class="marca" style="left:${izq}px;top:16px;">${etiqueta}</span>`);
    }
  });

  const bloqueHtml = (f) => {
    const diaIndex = dias.indexOf(f.fecha);
    if(diaIndex === -1) return '';
    const ini = new Date(f.hora_inicio), fin = new Date(f.hora_fin);
    const iniMin = ini.getHours() * 60 + ini.getMinutes();
    const finMin = fin.getHours() * 60 + fin.getMinutes();
    const left = Math.round(diaIndex * anchoDia + (iniMin - minMin) * pxPorMinuto);
    const width = Math.max(3, Math.round((finMin - iniMin) * pxPorMinuto));
    const diferencia = diferenciaDiasReal(f, ultimaFechaPorOt);
    const etiqueta = etiquetaDiferenciaDias(diferencia);
    const claseTipo = diferencia > 0 ? 'atrasado' : 'adelantado';
    const titulo = `${escHtml(f.numero_ot)} · ${escHtml(f.codigo_programa || '')} · ${fmtFechaEs(f.fecha)} ${fmtHoraCorta(f.hora_inicio)}-${fmtHoraCorta(f.hora_fin)} · ${etiqueta.texto}`;

    if(width < UMBRAL_TEXTO_PX){
      return `<div class="gantt-bloque-dia ${claseTipo}" draggable="true" data-fila-id="${f.id}"
        style="left:${left}px;width:${width}px;" title="${titulo}"></div>`;
    }

    const descripcion = descripcionSkuRaizCache[f.sku_raiz] || '(sin descripción)';
    const semana = semanaIso(f.fecha_vencimiento);
    const badge = `<span class="gb-badge ${etiqueta.clase}">${etiqueta.texto}</span>`;
    return `<div class="gantt-bloque-dia tarjeta ${claseTipo}" draggable="true" data-fila-id="${f.id}"
        style="left:${left}px;width:${width}px;" title="${titulo}">
      <div class="gb-linea gb-ot">${escHtml(f.numero_ot)} · ${escHtml(f.codigo_programa || '—')}</div>
      <div class="gb-linea">${escHtml(f.sku || f.sku_raiz || '—')} — ${escHtml(descripcion)}</div>
      <div class="gb-linea">${f.cantidad != null ? f.cantidad : '—'} uds</div>
      <div class="gb-linea">Vence ${fmtFechaEs(f.fecha_vencimiento) || '—'}${semana ? ` (S${semana})` : ''}</div>
      <div class="gb-estado">${badge}</div>
    </div>`;
  };

  panel.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;flex-wrap:wrap;gap:10px;">
      <h2 style="margin:0;">Semana completa</h2>
      <div class="rango-btns" id="planif-zoom-btns">
        <button data-zoom="15" class="${planifZoomMin === 15 ? 'activo' : ''}">15 min</button>
        <button data-zoom="30" class="${planifZoomMin === 30 ? 'activo' : ''}">30 min</button>
        <button data-zoom="60" class="${planifZoomMin === 60 ? 'activo' : ''}">60 min</button>
      </div>
    </div>
    <p class="planif-nota">
      Arrastra un bloque a cualquier hueco, día o tapicero para reordenar el plan a mano. Si el día de destino
      se llena, las OT menos urgentes salen enteras a "Sin planificar" (no se recortan); ese hueco no se
      rellena solo — vuelve a generar el plan para eso.
    </p>
    <div style="display:flex;align-items:stretch;gap:14px;">
      <div style="width:160px;flex-shrink:0;"></div>
      <div class="gantt-dia-eje-scroll" id="planif-eje-scroll">
        <div class="gantt-eje-horas-grande" style="width:${anchoTotal}px;">
          ${separadoresDiaHtml(dias, anchoDia, true)}
          ${marcasHora.join('')}
        </div>
      </div>
    </div>
    ${empleados.map(e => {
      const suyas = filas.filter(f => f.empleado_id === e.id);
      return `
      <div class="gantt-dia-fila">
        <div class="gantt-dia-nombre">${e.nombre}</div>
        <div class="gantt-dia-scroll">
          <div class="gantt-pista-grande" data-emp="${e.id}" style="width:${anchoTotal}px;">
            ${separadoresDiaHtml(dias, anchoDia, false)}
            ${suyas.map(bloqueHtml).join('')}
          </div>
        </div>
      </div>`;
    }).join('')}
    ${!empleados.length ? '<div class="vacio">Sin OT planificadas esta semana.</div>' : ''}
    <div class="planif-pendientes">
      <h2 style="margin:0 0 4px;">Sin planificar (${filasPendientes.length})</h2>
      <p class="planif-nota" style="margin-top:0;">
        Aquí caen las OT que se sacaron del plan al arrastrar bloques (por no caber o por ser menos urgentes que
        otra). No se recalculan solas — vuelve a generar la semana desde el solver cuando quieras encajarlas.
      </p>
      ${filasPendientes.length ? `
        <div class="planif-pendientes-lista">
          ${filasPendientes
            .slice()
            .sort((a, b) => new Date(a.fecha_vencimiento) - new Date(b.fecha_vencimiento))
            .map(f => {
              const descripcion = descripcionSkuRaizCache[f.sku_raiz] || '(sin descripción)';
              return `<div class="planif-pendiente-card" draggable="true" data-fila-id="${f.id}">
                <div class="gb-linea gb-ot">${escHtml(f.numero_ot)} · ${escHtml(f.codigo_programa || '—')}</div>
                <div class="gb-linea">${escHtml(f.sku || f.sku_raiz || '—')} — ${escHtml(descripcion)}</div>
                <div class="gb-linea">${f.cantidad != null ? f.cantidad : '—'} uds</div>
                <div class="gb-linea">Vence ${fmtFechaEs(f.fecha_vencimiento) || '—'}</div>
              </div>`;
            }).join('')}
        </div>
      ` : '<div class="vacio">Nada sin planificar por ahora.</div>'}
    </div>
  `;

  document.querySelectorAll('#planif-zoom-btns button').forEach(b => {
    b.addEventListener('click', () => {
      planifZoomMin = Number(b.dataset.zoom);
      renderPlanifDia(panel, plan, filas, empleados, filasPendientes);
    });
  });

  panel.querySelectorAll('.planif-pendiente-card').forEach(el => {
    el.addEventListener('click', () => {
      const fila = filasPendientes.find(f => String(f.id) === el.dataset.filaId);
      if(fila) pintarDetallePlanifBloque(fila, ultimaFechaPorOt);
    });
    el.addEventListener('dragstart', (ev) => {
      ev.dataTransfer.setData('text/plain', el.dataset.filaId);
      ev.dataTransfer.effectAllowed = 'move';
      el.classList.add('arrastrando');
      arrastrandoPlanificacion = true;
    });
    el.addEventListener('dragend', () => { el.classList.remove('arrastrando'); arrastrandoPlanificacion = false; });
  });

  // Scroll horizontal sincronizado entre la regla de horas y todas las filas.
  const scrollables = [
    document.getElementById('planif-eje-scroll'),
    ...panel.querySelectorAll('.gantt-dia-scroll')
  ];
  let sincronizando = false;
  scrollables.forEach(el => {
    el.addEventListener('scroll', () => {
      if(sincronizando) return;
      sincronizando = true;
      scrollables.forEach(otro => { if(otro !== el) otro.scrollLeft = el.scrollLeft; });
      sincronizando = false;
    });
  });

  // Bloques: clic para el detalle, arrastrar para reasignar.
  panel.querySelectorAll('.gantt-bloque-dia').forEach(el => {
    el.addEventListener('click', () => {
      const fila = filas.find(f => String(f.id) === el.dataset.filaId);
      if(fila) pintarDetallePlanifBloque(fila, ultimaFechaPorOt);
    });
    el.addEventListener('dragstart', (ev) => {
      ev.dataTransfer.setData('text/plain', el.dataset.filaId);
      ev.dataTransfer.effectAllowed = 'move';
      el.classList.add('arrastrando');
      arrastrandoPlanificacion = true;
    });
    el.addEventListener('dragend', () => { el.classList.remove('arrastrando'); arrastrandoPlanificacion = false; });
  });

  // Pistas de cada tapicero: zona de destino para el arrastre. En vez de fiarse del
  // píxel exacto (a ciegas, sin saber si caerá "entre" dos bloques concretos), se
  // ajusta siempre al hueco más cercano entre los bloques que ya hay ese día, y se
  // muestra una marca durante el arrastre para ver exactamente dónde va a caer.
  function calcularHuecoDrop(pista, clientX){
    const xRel = clientX - pista.getBoundingClientRect().left;
    let diaIndex = Math.floor(xRel / anchoDia);
    diaIndex = Math.max(0, Math.min(dias.length - 1, diaIndex));
    const inicioDia = diaIndex * anchoDia, finDia = inicioDia + anchoDia;

    const candidatos = [...pista.querySelectorAll('.gantt-bloque-dia:not(.arrastrando)')]
      .map(el => ({ left: parseFloat(el.style.left), width: parseFloat(el.style.width) }))
      .filter(b => b.left >= inicioDia - 0.5 && b.left < finDia)
      .sort((a, b) => a.left - b.left);

    let snapX;
    const siguiente = candidatos.find(b => b.left >= xRel);
    if(siguiente) snapX = siguiente.left;
    else if(candidatos.length) snapX = candidatos[candidatos.length - 1].left + candidatos[candidatos.length - 1].width;
    else snapX = inicioDia;
    snapX = Math.max(inicioDia, Math.min(finDia, snapX));

    const minuto = minMin + (snapX - inicioDia) / pxPorMinuto;
    return { diaIndex, minuto, snapX };
  }

  let indicador = null;
  panel.querySelectorAll('.gantt-pista-grande').forEach(pista => {
    pista.addEventListener('dragover', (ev) => {
      ev.preventDefault();
      pista.classList.add('drop-activo');
      const { snapX } = calcularHuecoDrop(pista, ev.clientX);
      if(!indicador){
        indicador = document.createElement('div');
        indicador.className = 'gantt-indicador-insercion';
      }
      if(indicador.parentElement !== pista) pista.appendChild(indicador);
      indicador.style.left = snapX + 'px';
    });
    pista.addEventListener('dragleave', () => {
      pista.classList.remove('drop-activo');
      if(indicador && indicador.parentElement === pista) indicador.remove();
    });
    pista.addEventListener('drop', (ev) => {
      ev.preventDefault();
      pista.classList.remove('drop-activo');
      if(indicador) indicador.remove();
      const filaId = Number(ev.dataTransfer.getData('text/plain'));
      const nuevoEmpleadoId = Number(pista.dataset.emp);
      if(!filaId || !nuevoEmpleadoId) return;

      const { diaIndex, minuto } = calcularHuecoDrop(pista, ev.clientX);
      moverBloqueA(filaId, nuevoEmpleadoId, dias[diaIndex], Math.round(minuto));
    });
  });
}

/* ---- Modal de detalle de un bloque de Planificación (reutiliza el overlay de Planta) ---- */
async function pintarDetallePlanifBloque(f, ultimaFechaPorOt){
  await cargarDescripcionesSkuRaiz([f.sku_raiz]);
  const descripcion = descripcionSkuRaizCache[f.sku_raiz] || '(sin descripción)';
  const diferencia = diferenciaDiasReal(f, ultimaFechaPorOt || calcularUltimaFechaPorOt([f]));
  const semana = semanaIso(f.fecha_vencimiento);
  const estadoTxt = `<span style="color:${diferencia > 0 ? 'var(--rojo)' : 'var(--verde)'};font-weight:600;">${etiquetaDiferenciaDias(diferencia).texto}</span>`;

  const panel = document.getElementById('detalle-planta');
  panel.innerHTML = `
    <button class="detalle-cerrar" id="btn-cerrar-detalle">✕</button>
    <h2 style="margin-top:6px;">OT ${f.numero_ot}</h2>
    <div style="color:var(--ink-suave);font-size:13px;margin-bottom:18px;">
      ${f.codigo_programa || '—'} · ${f.empleados ? f.empleados.nombre : '—'} · ${f.fecha ? fmtFechaEs(f.fecha) : 'sin tapicero asignado'}
    </div>
    <div style="font-size:13.5px;color:var(--ink-2);line-height:1.9;">
      SKU: <b>${escHtml(f.sku || f.sku_raiz || '—')}</b><br>
      Descripción: <b>${descripcion}</b><br>
      Cantidad: <b>${f.cantidad != null ? f.cantidad : '—'} uds</b><br>
      Tipo de OT: <b>${f.tipo_ot || '—'}</b><br>
      Horario previsto: <b>${f.hora_inicio && f.hora_fin ? `${fmtHoraCorta(f.hora_inicio)} – ${fmtHoraCorta(f.hora_fin)}` : '—'}</b><br>
      Tiempo estimado: <b>${f.tiempo_estimado_min != null ? Math.round(f.tiempo_estimado_min) + ' min' : '—'}</b><br>
      Tiempo estándar: <b>${f.tiempo_estandar_min != null ? f.tiempo_estandar_min + ' min' : '—'}</b><br>
      Multiplicador aplicado: <b>${f.multiplicador != null ? f.multiplicador : '—'}</b>
      ${f.origen_estimacion ? ` (${f.origen_estimacion})` : ''}<br>
      Fecha de vencimiento: <b>${fmtFechaEs(f.fecha_vencimiento) || '—'}</b>${semana ? ` · semana <b>S${semana}</b>` : ''}<br>
      Estado: ${estadoTxt}
    </div>
  `;
  panel.classList.add('abierto');
  document.getElementById('btn-cerrar-detalle').onclick = cerrarDetallePlanta;
}

/* ---- Arrastrar un bloque a un día/hora/tapicero concretos: orden manual explícito ---- */
// Prioridad ascendente = la que MENOS prioridad tiene va primero (es la primera candidata a
// salir si un día no tiene sitio para todas): vence más tarde -> menos prioridad; en empate,
// "Stock" tiene menos prioridad que "Personalizado"/"Incidencia".
function comparaPrioridadAsc(a, b){
  const va = a.fecha_vencimiento || '9999-12-31';
  const vb = b.fecha_vencimiento || '9999-12-31';
  if(va !== vb) return va > vb ? -1 : 1;
  const esStockA = (a.tipo_ot || '').toLowerCase() === 'stock';
  const esStockB = (b.tipo_ot || '').toLowerCase() === 'stock';
  if(esStockA !== esStockB) return esStockA ? -1 : 1;
  return 0;
}

async function moverBloqueA(filaId, nuevoEmpleadoId, fechaDestino, minutoDestino){
  const cont = document.getElementById('contenido');
  const { plan, filas } = await cargarPlanActivo();
  if(!plan) return;

  const filaMovida = filas.find(f => f.id === filaId);
  if(!filaMovida){ renderPlanificacion(cont); return; }
  const veniaDePendiente = filaMovida.estado === 'pendiente';
  const empleadoOrigenId = filaMovida.empleado_id;
  const fechaOrigen = filaMovida.fecha;
  // Si viene de "Sin planificar", o cambia de tapicero, o cambia de día, hay que compactar
  // el hueco de origen al final; si solo se reordena dentro del mismo día/tapicero, no.
  const cambiaDeSitio = !veniaDePendiente && (empleadoOrigenId !== nuevoEmpleadoId || fechaOrigen !== fechaDestino);

  const turnoTipoPorEmpleado = {};
  filas.forEach(f => { if(f.empleados) turnoTipoPorEmpleado[f.empleado_id] = f.empleados.turno_tipo_id; });

  const { turnosPorId, metaDisp } = await cargarConfigCapacidad();
  const turnoDestino = turnoDeEmpleado(turnoTipoPorEmpleado[nuevoEmpleadoId], turnosPorId);
  const capMin = capacidadDiariaMinutos(turnoDestino, metaDisp);

  const duracionDe = f => Math.max(0, Math.round((new Date(f.hora_fin) - new Date(f.hora_inicio)) / 60000));
  const minutoInicioDe = f => { const d = new Date(f.hora_inicio); return d.getHours() * 60 + d.getMinutes(); };

  // a. Filas ya asignadas al tapicero/día de destino (sin la movida), en su orden actual.
  const filasDestinoDia = filas
    .filter(f => f.empleado_id === nuevoEmpleadoId && f.fecha === fechaDestino && f.id !== filaId && f.estado !== 'pendiente')
    .sort((a, b) => new Date(a.hora_inicio) - new Date(b.hora_inicio));

  // b. Se inserta la movida en la posición que le toque según el minuto donde se soltó.
  let idxInsercion = filasDestinoDia.findIndex(f => minutoInicioDe(f) >= minutoDestino);
  if(idxInsercion === -1) idxInsercion = filasDestinoDia.length;
  const ordenManual = filasDestinoDia.slice();
  ordenManual.splice(idxInsercion, 0, filaMovida);

  // c/d. Si no cabe todo, se sacan filas ENTERAS (nunca se recortan) empezando por las de
  // menor prioridad, hasta que el resto quepa en la capacidad diaria del tapicero destino.
  let restantes = ordenManual.slice();
  const idsDescartar = [];
  let total = restantes.reduce((s, f) => s + duracionDe(f), 0);
  if(total > capMin + 0.5){
    const colaPrioridad = restantes.slice().sort(comparaPrioridadAsc);
    for(const f of colaPrioridad){
      if(total <= capMin + 0.5) break;
      idsDescartar.push(f.id);
      total -= duracionDe(f);
    }
    restantes = restantes.filter(f => !idsDescartar.includes(f.id));
  }

  // Las que sobreviven mantienen su ORDEN MANUAL (no el de prioridad) para el recálculo secuencial.
  const actualizaciones = [];
  let cursor = turnoDestino.inicio;
  restantes.forEach(f => {
    const dur = duracionDe(f);
    const horaIni = horaIsoDesde(fechaDestino, cursor);
    const horaFin = horaIsoDesde(fechaDestino, cursor + dur);
    cursor += dur;
    const esMovida = f.id === filaId;
    const patch = {};
    if(esMovida){
      if(f.empleado_id !== nuevoEmpleadoId) patch.empleado_id = nuevoEmpleadoId;
      if(f.fecha !== fechaDestino) patch.fecha = fechaDestino;
      patch.estado = 'planificado';
      patch.hora_inicio = horaIni;
      patch.hora_fin = horaFin;
    } else {
      if(new Date(horaIni).getTime() !== new Date(f.hora_inicio).getTime()) patch.hora_inicio = horaIni;
      if(new Date(horaFin).getTime() !== new Date(f.hora_fin).getTime()) patch.hora_fin = horaFin;
    }
    if(Object.keys(patch).length) actualizaciones.push({ id: f.id, patch });
  });

  // e. Tapicero de origen (si cambia de sitio): compacta lo que le queda, sin huecos,
  // desde el inicio de su turno — y esto se ENCADENA a los días siguientes de la semana,
  // no solo al día de origen: si ese día libera tiempo, lo de después se adelanta también,
  // día tras día, para no dejar tiempo muerto en medio de la semana de ese tapicero.
  // Si la fila venía de "Sin planificar", no hay nada que compactar.
  if(cambiaDeSitio){
    const dias = diasLaborablesPlan(plan.fecha_inicio, plan.fecha_fin);
    const idxDiaOrigen = dias.indexOf(fechaOrigen);
    const turnoOrigen = turnoDeEmpleado(turnoTipoPorEmpleado[empleadoOrigenId], turnosPorId);
    const capOrigen = capacidadDiariaMinutos(turnoOrigen, metaDisp);

    const restantesOrigen = filas
      .filter(f => f.empleado_id === empleadoOrigenId && f.id !== filaId && !idsDescartar.includes(f.id)
        && f.estado !== 'pendiente' && idxDiaOrigen !== -1 && dias.indexOf(f.fecha) >= idxDiaOrigen)
      .sort((a, b) => new Date(a.hora_inicio) - new Date(b.hora_inicio));

    let diaIdx = idxDiaOrigen, cursorOrigen = turnoOrigen.inicio;
    restantesOrigen.forEach(f => {
      const dur = duracionDe(f);
      if(cursorOrigen > turnoOrigen.inicio && cursorOrigen + dur > capOrigen + 0.5 && diaIdx + 1 < dias.length){
        diaIdx += 1;
        cursorOrigen = turnoOrigen.inicio;
      }
      const fechaFila = dias[diaIdx];
      const horaIni = horaIsoDesde(fechaFila, cursorOrigen);
      const horaFin = horaIsoDesde(fechaFila, cursorOrigen + dur);
      cursorOrigen += dur;
      const patch = {};
      if(fechaFila !== f.fecha) patch.fecha = fechaFila;
      if(new Date(horaIni).getTime() !== new Date(f.hora_inicio).getTime()) patch.hora_inicio = horaIni;
      if(new Date(horaFin).getTime() !== new Date(f.hora_fin).getTime()) patch.hora_fin = horaFin;
      if(Object.keys(patch).length) actualizaciones.push({ id: f.id, patch });
    });
  }

  // f. Guarda y avisa si algo se ha quedado fuera.
  try{
    for(const id of idsDescartar){
      // No se borra: pasa a "pendiente" para que se vea en la caja de abajo y no se pierda.
      const { error } = await sb.from('asignaciones').update({ estado: 'pendiente' }).eq('id', id);
      if(error) throw error;
    }
    for(const u of actualizaciones){
      const { error } = await sb.from('asignaciones').update(u.patch).eq('id', u.id);
      if(error) throw error;
    }
  } catch(err){
    alert('Error moviendo la OT: ' + err.message);
  }

  if(idsDescartar.length){
    const movidaDescartada = idsDescartar.includes(filaId);
    const otrasDescartadas = idsDescartar.length - (movidaDescartada ? 1 : 0);
    alert(
      (movidaDescartada ? 'La OT movida no cabía en el destino y ha quedado sin planificar. ' : '') +
      (otrasDescartadas > 0 ? `${otrasDescartadas} OT del tapicero destino han quedado sin planificar por ser menos urgentes. ` : '') +
      'Repasa el plan y, si hace falta, vuelve a generar la semana desde el solver.'
    );
  }

  await renderPlanificacion(cont);
}

function renderPlanifAhora(panel, filas, empleados){
  const ahora = new Date();
  const hoyIso = isoLocal(ahora);

  panel.innerHTML = `
    <h2>¿Qué debería estar haciendo cada tapicero ahora mismo? (${ahora.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })})</h2>
    <table class="ahora-tabla">
      <thead><tr><th>Tapicero</th><th>OT</th><th>Programa</th><th>Horario previsto</th><th>Tipo</th></tr></thead>
      <tbody>
        ${empleados.map(e => {
          const actual = filas.find(f => f.empleado_id === e.id && f.fecha === hoyIso &&
            new Date(f.hora_inicio) <= ahora && ahora < new Date(f.hora_fin));
          if(!actual){
            return `<tr><td>${e.nombre}</td><td colspan="4" style="color:var(--ink-suave);">Sin OT prevista a esta hora</td></tr>`;
          }
          return `<tr>
            <td>${e.nombre}</td>
            <td>${actual.numero_ot}</td>
            <td>${actual.codigo_programa || '—'}</td>
            <td>${fmtHoraCorta(actual.hora_inicio)} – ${fmtHoraCorta(actual.hora_fin)}</td>
            <td>${actual.tipo_ot || '—'}</td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>
  `;
}

// Auto-scroll vertical mientras se arrastra un bloque de Planificación cerca del borde
// de arriba/abajo — si no, no se puede soltar sobre un tapicero que quede fuera de pantalla.
document.addEventListener('dragover', (ev) => {
  if(!arrastrandoPlanificacion) return;
  const cont = document.getElementById('contenido');
  if(!cont) return;
  const margen = 70, velocidad = 16;
  const rect = cont.getBoundingClientRect();
  if(ev.clientY < rect.top + margen) cont.scrollTop -= velocidad;
  else if(ev.clientY > rect.bottom - margen) cont.scrollTop += velocidad;
});

molynAuth(sb, ['direccion']).then((sesion) => {
  esSuperadmin = sesion?.user?.app_metadata?.superadmin === true;
  document.getElementById('molyn-salir')?.remove(); // en Dirección el botón está en el menú lateral
  renderSidebar(); molynVista(); renderContenido();
});
