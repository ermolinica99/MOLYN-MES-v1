# -*- coding: utf-8 -*-
"""
Conector real: Supabase <-> Solver de asignación de tapiceros
================================================================

Qué hace:
  1. Lee de Supabase: ordenes, sku_mapeo, tiempos_operacion, eventos_produccion,
     empleados (tapiceros activos) y metas (objetivo de disponibilidad).
  2. Calcula qué OT están pendientes y cuánto (ver ASUNCIÓN abajo).
  3. Reconstruye el histórico de rendimiento emparejando ciclo_inicio/ciclo_fin
     cronológicamente por (empleado_id, ot_numero) en eventos_produccion.
  4. Planifica una única semana ISO elegida por línea de comandos (agrupación
     Personalizado/Incidencia por pedido, Stock libre, turnos, capacidad
     basada en la meta de disponibilidad). La duración de cada tarea usa
     siempre el tiempo estándar del sku_raiz: el rendimiento histórico decide
     A QUIÉN se le asigna, no cuánto ocupa en el calendario.
  5. Sube el resultado: crea el plan_diario nuevo (inactivo), inserta todas
     las líneas en asignaciones, y solo al final activa el nuevo plan y
     desactiva el anterior (para no dejar la base a medias si algo falla).

ASUNCIÓN IMPORTANTE sobre qué es "pendiente" (revísala):
  No hay ningún campo de estado en `ordenes` (ni "completada" ni similar).
  Se asume:
      cantidad_pendiente_de_la_OT = ordenes.cantidad
                          - Σ cantidad_pza en eventos_produccion
                            (tipo_evento='ciclo_fin', proceso Tapizado)
                            para ese numero_ot
  `numero_ot` NO es único (puede haber varias líneas con el mismo número,
  la PK real es `id`) y eventos_produccion solo guarda `ot_numero`, no qué
  línea concreta se produjo. Cuando varias líneas comparten numero_ot, lo ya
  producido se reparte entre ellas en orden de `id` (se consume primero
  contra la primera línea, lo que sobre pasa a la siguiente, etc.) en vez de
  restarse por completo a cada una — es la mejor aproximación posible dado
  el esquema, pero sigue siendo una asunción.
  Si tu sistema define "pendiente" de otra forma, la única función a
  tocar es `calcular_pendientes()`.

Variables de entorno necesarias — NUNCA las escribas en este fichero
ni las pegues en el chat. Si en algún momento una clave de Supabase
apareciera en una conversación o en un commit, rótala cuanto antes:
  SUPABASE_URL             https://xxxx.supabase.co
  SUPABASE_SERVICE_KEY     la service_role key (no el anon key: hace
                           falta para poder escribir en plan_diario/
                           asignaciones)

Instalar dependencias (una vez):
  pip install requests tzdata

Uso:
  set SUPABASE_URL=https://xxxx.supabase.co
  set SUPABASE_SERVICE_KEY=xxxxxxxxxxxx
  python conector_solver_db.py --semana 39 [--anio 2026] [--dry-run]
"""

import os
import sys
import argparse
import requests
from datetime import date, time, datetime, timedelta
from statistics import mean
from zoneinfo import ZoneInfo

ZONA = ZoneInfo('Europe/Madrid')

# ==================== CONFIGURACIÓN — AJUSTA AQUÍ ====================

PROCESO_TAPIZADO_ID = 4

# Solo se usa si un tapicero no tiene turno_tipo_id asignado en `empleados`
# (se configura en Configuración → Trabajadores).
TURNO_POR_DEFECTO = (time(6, 30), time(15, 0))
PAUSA_POR_DEFECTO_MIN = 30   # parada obligatoria (comida) del turno por defecto; no es tiempo trabajable

# Solo se usa si la tabla `metas` no tiene fila 'disponibilidad' (no debería pasar).
DISPONIBILIDAD_OBJETIVO_DEFECTO = 0.75
TIPOS_PEDIDO_UNICO = {'Personalizado', 'Incidencia'}
DIAS_LABORABLES = {0, 1, 2, 3, 4}

# =======================================================================


# ---------------------------------------------------------------------
# Cliente REST mínimo contra Supabase (PostgREST). Sin librería extra
# para no añadir dependencias -- solo `requests`.
# ---------------------------------------------------------------------

def _sb_headers(prefer=None):
    key = os.environ.get('SUPABASE_SERVICE_KEY')
    if not key:
        sys.exit('Falta la variable de entorno SUPABASE_SERVICE_KEY.')
    h = {'apikey': key, 'Authorization': f'Bearer {key}', 'Content-Type': 'application/json'}
    if prefer:
        h['Prefer'] = prefer
    return h


def _sb_url():
    url = os.environ.get('SUPABASE_URL')
    if not url:
        sys.exit('Falta la variable de entorno SUPABASE_URL.')
    return url.rstrip('/') + '/rest/v1'


def sb_get_todo(tabla, params):
    """GET con paginación automática (PostgREST limita a 1000 filas por defecto)."""
    todo = []
    offset = 0
    tam_pagina = 1000
    while True:
        headers = _sb_headers()
        headers['Range-Unit'] = 'items'
        headers['Range'] = f'{offset}-{offset + tam_pagina - 1}'
        r = requests.get(f'{_sb_url()}/{tabla}', headers=headers, params=params, timeout=60)
        r.raise_for_status()
        pagina = r.json()
        todo.extend(pagina)
        if len(pagina) < tam_pagina:
            break
        offset += tam_pagina
    return todo


def sb_post(tabla, filas):
    if not filas:
        return []
    r = requests.post(f'{_sb_url()}/{tabla}', headers=_sb_headers('return=representation'),
                       json=filas, timeout=60)
    r.raise_for_status()
    return r.json()


def sb_patch(tabla, params, cambios):
    r = requests.patch(f'{_sb_url()}/{tabla}', headers=_sb_headers(), params=params, json=cambios, timeout=30)
    r.raise_for_status()


# ---------------------------------------------------------------------
# Carga de datos maestros
# ---------------------------------------------------------------------

def cargar_tapiceros():
    """Tapiceros activos ahora mismo (antes era una lista fija 9..18 en el código),
    con el turno_tipo_id que tengan asignado en Configuración → Trabajadores."""
    filas = sb_get_todo('empleados', {
        'select': 'id,turno_tipo_id',
        'proceso_prioritario_id': f'eq.{PROCESO_TAPIZADO_ID}',
        'activo': 'eq.true',
    })
    if not filas:
        sys.exit('No hay tapiceros activos (empleados.proceso_prioritario_id=4 y activo=true).')
    filas.sort(key=lambda f: f['id'])
    return filas


def cargar_turnos_tipo():
    """Horario de cada turno_tipo como (inicio, fin, minutos de parada programada)
    (se ignoran los que no tienen horas fijas, como "Hora extra"). La parada
    programada (comida) sale de turnos_tipo.parada_programada_min; si esa columna
    aún no existe se usa 0."""
    try:
        filas = sb_get_todo('turnos_tipo', {'select': 'id,hora_inicio_std,hora_fin_std,es_extra,parada_programada_min'})
    except requests.HTTPError:
        print('AVISO: turnos_tipo no tiene la columna parada_programada_min (ejecuta el SQL de la comida); uso 0.')
        filas = sb_get_todo('turnos_tipo', {'select': 'id,hora_inicio_std,hora_fin_std,es_extra'})
    turnos = {}
    for f in filas:
        if f.get('es_extra') or not f.get('hora_inicio_std') or not f.get('hora_fin_std'):
            continue
        turnos[f['id']] = (time.fromisoformat(str(f['hora_inicio_std'])), time.fromisoformat(str(f['hora_fin_std'])),
                           float(f.get('parada_programada_min') or 0))
    return turnos


def cargar_meta_disponibilidad():
    """Objetivo de disponibilidad desde `metas` (valor en tanto por cien, ej. 90 -> 0.90)."""
    filas = sb_get_todo('metas', {'select': 'clave,valor', 'clave': 'eq.disponibilidad'})
    if not filas or filas[0].get('valor') is None:
        print(f'AVISO: no se encontró la meta "disponibilidad" en `metas`; '
              f'uso el valor por defecto {DISPONIBILIDAD_OBJETIVO_DEFECTO * 100:.0f}%.')
        return DISPONIBILIDAD_OBJETIVO_DEFECTO
    return float(filas[0]['valor']) / 100.0


def cargar_sku_mapeo():
    filas = sb_get_todo('sku_mapeo', {'select': 'sku,sku_raiz,cod_programa', 'order': 'sku.asc'})
    return {f['sku']: (f['sku_raiz'], f['cod_programa']) for f in filas}


def cargar_ordenes():
    return sb_get_todo('ordenes', {
        'select': 'id,numero_ot,tipo_ot,codigo_programa,producto_final,producto_linea,cantidad,fecha_vencimiento',
        'fecha_vencimiento': 'not.is.null',
        'order': 'id.asc',
    })


def cargar_producido_por_ot():
    filas = sb_get_todo('eventos_produccion', {
        'select': 'ot_numero,cantidad_pza',
        'proceso_id': f'eq.{PROCESO_TAPIZADO_ID}',
        'tipo_evento': 'eq.ciclo_fin',
        'ot_numero': 'not.is.null',
        'order': 'id.asc',
    })
    producido = {}
    for f in filas:
        if f['cantidad_pza'] is None:
            continue
        producido[f['ot_numero']] = producido.get(f['ot_numero'], 0.0) + float(f['cantidad_pza'])
    return producido


def cargar_tiempos_operacion():
    filas = sb_get_todo('tiempos_operacion', {
        'select': 'sku_raiz,tiempo_min',
        'proceso_id': f'eq.{PROCESO_TAPIZADO_ID}',
        'order': 'sku_raiz.asc,seq.asc',
    })
    return {f['sku_raiz']: float(f['tiempo_min']) for f in filas}


def pedido_id(numero_ot):
    n = str(numero_ot)
    return n[:11] if n.startswith('PV') else n[:10]


def calcular_pendientes(ordenes, sku_mapeo, tiempos_op, producido):
    """`ordenes`/`sku_mapeo`/`tiempos_op`/`producido` ya cargados por el caller
    (se comparten con cargar_historico_rendimiento para no pedirlos dos veces)."""
    # Agrupa por numero_ot (no es único) para repartir lo ya producido entre
    # sus líneas en vez de restarlo por completo a cada una.
    lineas_por_ot = {}
    for o in ordenes:  # ya viene ordenado por id (cargar_ordenes)
        lineas_por_ot.setdefault(o['numero_ot'], []).append(o)

    pendientes = []
    sin_sku = sin_tiempo = 0
    for numero_ot, lineas_ot in lineas_por_ot.items():
        restante_producido = producido.get(numero_ot, 0.0)
        for o in lineas_ot:
            sku = o.get('producto_linea') or o.get('producto_final')
            if not sku or sku not in sku_mapeo:
                sin_sku += 1
                continue
            sku_raiz, _cod_programa = sku_mapeo[sku]
            if sku_raiz not in tiempos_op:
                sin_tiempo += 1
                continue
            cantidad_total = float(o['cantidad'] or 0)
            consumido = min(restante_producido, cantidad_total)
            restante_producido -= consumido
            cantidad_pendiente = cantidad_total - consumido
            if cantidad_pendiente <= 0:
                continue
            tiempo_unitario = tiempos_op[sku_raiz]
            pendientes.append({
                'numero_ot': o['numero_ot'],
                'orden_id': o['id'],
                'codigo_programa': o['codigo_programa'],
                'sku_raiz': sku_raiz,
                'sku': sku,
                'cantidad_pendiente': cantidad_pendiente,
                'tiempo_total_tapicero_min': tiempo_unitario * cantidad_pendiente,
                'fecha_vencimiento': date.fromisoformat(str(o['fecha_vencimiento'])),
                'tipo_ot': o.get('tipo_ot') or 'Stock',
                'pedido_id': pedido_id(o['numero_ot']),
            })
    if sin_sku:
        print(f'AVISO: {sin_sku} OT sin sku_mapeo — ignoradas.')
    if sin_tiempo:
        print(f'AVISO: {sin_tiempo} OT sin tiempo_min en Tapizado — ignoradas.')
    print(f'OT pendientes calculadas: {len(pendientes)}')
    return pendientes


def cargar_historico_rendimiento(tiempos_op, ordenes_por_numero_ot, tapiceros):
    """Empareja ciclo_inicio/ciclo_fin CRONOLÓGICAMENTE por (empleado_id,
    ot_numero): antes se usaba un diccionario que solo se quedaba con el
    último evento de cada tipo, lo que mezclaba inicios y fines de tandas
    distintas si un tapicero retomaba la misma OT en varios turnos/días."""
    eventos = sb_get_todo('eventos_produccion', {
        'select': 'empleado_id,sku_raiz,tipo_evento,ts,ot_numero',
        'proceso_id': f'eq.{PROCESO_TAPIZADO_ID}',
        'empleado_id': f'in.({",".join(str(e) for e in tapiceros)})',
        'ot_numero': 'not.is.null',
        'order': 'ts.asc,id.asc',
    })

    pendiente = {}  # (empleado_id, ot_numero) -> evento ciclo_inicio en curso
    historico = []
    for e in eventos:
        clave = (e['empleado_id'], e['ot_numero'])
        if e['tipo_evento'] == 'ciclo_inicio':
            pendiente[clave] = e
            continue
        if e['tipo_evento'] != 'ciclo_fin':
            continue
        ini = pendiente.pop(clave, None)
        if not ini:
            continue  # ciclo_fin huérfano, sin inicio emparejado: se ignora
        fin = e
        sku_raiz = fin.get('sku_raiz') or ini.get('sku_raiz')
        if not sku_raiz or sku_raiz not in tiempos_op:
            continue
        orden = ordenes_por_numero_ot.get(fin['ot_numero'])
        programa = orden['codigo_programa'] if orden else 'SIN_PROGRAMA'
        t_ini = datetime.fromisoformat(str(ini['ts']).replace('Z', '+00:00'))
        t_fin = datetime.fromisoformat(str(fin['ts']).replace('Z', '+00:00'))
        tiempo_real_min = (t_fin - t_ini).total_seconds() / 60.0
        if tiempo_real_min <= 0:
            continue
        historico.append({
            'tapicero': e['empleado_id'],
            'sku_raiz': sku_raiz,
            'codigo_programa': programa,
            'tiempo_estandar_min': tiempos_op[sku_raiz],
            'tiempo_real_min': tiempo_real_min,
        })
    print(f'Ciclos de histórico emparejados: {len(historico)}')
    return historico


# ---------------------------------------------------------------------
# Solver
# ---------------------------------------------------------------------

def construir_matrices_rendimiento(historico):
    ratios_sku_raiz, ratios_programa, ratios_globales = {}, {}, {}
    for h in historico:
        tap = h['tapicero']
        ratio = h['tiempo_real_min'] / h['tiempo_estandar_min'] if h['tiempo_estandar_min'] else 1.0
        ratios_sku_raiz.setdefault((tap, h['sku_raiz']), []).append(ratio)
        ratios_programa.setdefault((tap, h['codigo_programa']), []).append(ratio)
        ratios_globales.setdefault(tap, []).append(ratio)
    return ({k: mean(v) for k, v in ratios_sku_raiz.items()},
            {k: mean(v) for k, v in ratios_programa.items()},
            {k: mean(v) for k, v in ratios_globales.items()})


def estimar_multiplicador(tap, sku_raiz, programa, m_sku, m_prog, m_glob):
    """Solo se usa para decidir A QUIÉN se asigna cada tarea (desempate por
    especialización) y como dato informativo — ya NO afecta a la duración
    programada, que siempre es el tiempo estándar del sku_raiz."""
    if (tap, sku_raiz) in m_sku:
        return m_sku[(tap, sku_raiz)], 'sku_raiz'
    if (tap, programa) in m_prog:
        return m_prog[(tap, programa)], 'programa'
    if tap in m_glob:
        return m_glob[tap], 'global_tapicero'
    return 1.0, 'sin_dato'


def calendario_semana(anio, semana):
    """Días laborables (L-V) de una semana ISO concreta. El horizonte de
    planificación es exactamente esta semana: nada se desborda a la siguiente."""
    lunes = date.fromisocalendar(anio, semana, 1)
    dias = [lunes + timedelta(days=i) for i in range(7)]
    return [d for d in dias if d.weekday() in DIAS_LABORABLES]


class Agenda:
    def __init__(self, empleados, calendario, meta_disponibilidad, turno_por_empleado=None):
        turno_por_empleado = turno_por_empleado or {}
        self.calendario = calendario
        self.turno = {e: turno_por_empleado.get(e, TURNO_POR_DEFECTO) for e in empleados}
        # capacidad = (duración del turno − parada programada) × disponibilidad objetivo
        self.cap = {e: ((t[1].hour * 60 + t[1].minute) - (t[0].hour * 60 + t[0].minute)
                        - (t[2] if len(t) > 2 else PAUSA_POR_DEFECTO_MIN)) * meta_disponibilidad
                    for e, t in self.turno.items()}
        self.dia_idx = {e: 0 for e in empleados}
        self.min_usados_hoy = {e: 0.0 for e in empleados}

    def _hora(self, emp, minutos):
        inicio = self.turno[emp][0]
        base = datetime.combine(date.today(), inicio)
        return (base + timedelta(minutes=minutos)).time()

    def reservar(self, emp, minutos_totales):
        """Reparte `minutos_totales` en trozos que respetan el turno real de cada
        día (no se desborda más allá de la hora de salida): si no caben enteros
        en el día donde el tapicero se haya quedado, el resto continúa al día
        siguiente, y así hasta agotar la duración o quedarse sin días de la
        semana. No modifica el estado del tapicero (es solo una simulación);
        para eso está `comprometer`.
        Devuelve (segmentos, dia_idx_final, usados_final), o None si no cabe
        entera dentro de la semana planificada.
        `segmentos` es una lista de (dia_idx, usados_al_empezar_ese_trozo, minutos_ese_trozo)."""
        dia_idx, usados, cap = self.dia_idx[emp], self.min_usados_hoy[emp], self.cap[emp]
        restante = minutos_totales
        segmentos = []
        while restante > 1e-9:
            if dia_idx >= len(self.calendario):
                return None
            libre_hoy = cap - usados
            if libre_hoy <= 1e-9:
                dia_idx += 1
                usados = 0.0
                continue
            trozo = min(restante, libre_hoy)
            segmentos.append((dia_idx, usados, trozo))
            usados += trozo
            restante -= trozo
        return segmentos, dia_idx, usados

    def comprometer(self, emp, dia_idx_final, usados_final):
        self.dia_idx[emp] = dia_idx_final
        self.min_usados_hoy[emp] = usados_final

    def partir_en_dias(self, emp, segmentos, offset_inicio, duracion, zona):
        """Dado un hueco [offset_inicio, offset_inicio+duracion) dentro del
        bloque total ya reservado (`segmentos`, en minutos acumulados desde el
        principio de ese bloque), lo trocea por los días que toque y devuelve
        una lista de (fecha, ts_inicio, ts_fin, minutos_de_ese_trozo)."""
        piezas = []
        acumulado = 0.0
        fin_hueco = offset_inicio + duracion
        for (dia_idx, usados_inicio, minutos_seg) in segmentos:
            fin_seg = acumulado + minutos_seg
            inicio_solape = max(acumulado, offset_inicio)
            fin_solape = min(fin_seg, fin_hueco)
            if fin_solape > inicio_solape:
                minuto_dia_ini = usados_inicio + (inicio_solape - acumulado)
                minuto_dia_fin = usados_inicio + (fin_solape - acumulado)
                fecha = self.calendario[dia_idx]
                ts_inicio = datetime.combine(fecha, self._hora(emp, minuto_dia_ini), tzinfo=zona)
                ts_fin = datetime.combine(fecha, self._hora(emp, minuto_dia_fin), tzinfo=zona)
                piezas.append((fecha, ts_inicio, ts_fin, fin_solape - inicio_solape))
            acumulado = fin_seg
        return piezas

    def estado_actual(self, emp):
        """(dia_idx, minutos_ya_usados_ese_día, capacidad_diaria_en_minutos) actuales
        de `emp`, de solo lectura -- para simular repartos entre tapiceros sin
        comprometer nada (igual que `reservar`, no modifica el estado)."""
        return self.dia_idx[emp], self.min_usados_hoy[emp], self.cap[emp]


def repartir_cantidad_en_piezas(cantidad_total, piezas_minutos):
    """Reparte cantidad_total entre los tramos de un día partido, redondeando a
    unidades enteras en vez de dejar fragmentos como "0.86 uds": cada tramo (salvo
    el último) se redondea a un número entero, y el último se lleva lo que quede
    para que la suma cuadre exactamente con cantidad_total."""
    total_minutos = sum(piezas_minutos) or 1.0
    cantidades = []
    restante = cantidad_total
    n = len(piezas_minutos)
    for i, minutos_pieza in enumerate(piezas_minutos):
        if i == n - 1:
            cantidad_pieza = restante
        else:
            proporcional = cantidad_total * (minutos_pieza / total_minutos)
            cantidad_pieza = round(proporcional)
            if cantidad_pieza < 1 and minutos_pieza > 0:
                cantidad_pieza = 1
            piezas_que_faltan = n - i - 1
            cantidad_pieza = min(cantidad_pieza, max(0, restante - piezas_que_faltan))
        cantidad_pieza = max(0, cantidad_pieza)
        cantidades.append(cantidad_pieza)
        restante -= cantidad_pieza
    return cantidades


def _fecha_fin_segmentos(segmentos, calendario):
    """Día natural en el que termina un bloque de trabajo ya reservado
    (`segmentos`, tal como lo devuelve `Agenda.reservar`)."""
    return calendario[segmentos[-1][0]]


def generar_filas_asignacion(l, emp, piezas, cantidades_piezas, mult, origen, t_est):
    """Genera las filas de `asignaciones` para una línea ya trozeada en días
    (`piezas`, de `Agenda.partir_en_dias`) con su cantidad ya repartida en
    unidades enteras (`cantidades_piezas`, de `repartir_cantidad_en_piezas`).
    Se usa tanto si la línea completa fue a un único tapicero como si es la
    porción de una línea de Stock repartida entre varios."""
    filas = []
    for (fecha, ts_inicio, ts_fin, minutos_pieza), cantidad_pieza in zip(piezas, cantidades_piezas):
        fraccion = minutos_pieza / t_est if t_est else 1.0
        dias_retraso = max((fecha - l['fecha_vencimiento']).days, 0)
        filas.append({
            'numero_ot': l['numero_ot'], 'orden_id': l['orden_id'], 'pedido_id': l['pedido_id'],
            'tipo_ot': l['tipo_ot'], 'empleado_id': emp, 'sku_raiz': l['sku_raiz'], 'sku': l['sku'],
            'codigo_programa': l['codigo_programa'], 'cantidad': round(cantidad_pieza, 2),
            'fecha': fecha.isoformat(), 'hora_inicio_ts': ts_inicio.isoformat(), 'hora_fin_ts': ts_fin.isoformat(),
            'tiempo_estandar_min': round(t_est * fraccion, 1),
            'multiplicador': round(mult, 3), 'origen_estimacion': origen,
            'tiempo_estimado_min': round(minutos_pieza, 1),
            'fecha_vencimiento': l['fecha_vencimiento'].isoformat(),
            'en_plazo': dias_retraso == 0, 'dias_retraso': dias_retraso,
        })
    return filas


def fila_sin_hueco(l):
    """Fila 'pendiente' para una línea que no cupo en la semana con NINGÚN
    tapicero (ni siquiera repartida entre varios) — sin tapicero ni horario
    asignado, para que aparezca en la caja "Sin planificar" del dashboard en
    vez de desaparecer sin más (antes solo se contaba en un aviso por consola)."""
    return {
        'numero_ot': l['numero_ot'], 'orden_id': l['orden_id'], 'pedido_id': l['pedido_id'],
        'tipo_ot': l['tipo_ot'], 'empleado_id': None, 'sku_raiz': l['sku_raiz'], 'sku': l['sku'],
        'codigo_programa': l['codigo_programa'], 'cantidad': round(l['cantidad_pendiente'], 2),
        'fecha': None, 'hora_inicio_ts': None, 'hora_fin_ts': None,
        'tiempo_estandar_min': round(l['tiempo_total_tapicero_min'], 1),
        'multiplicador': None, 'origen_estimacion': None,
        'tiempo_estimado_min': round(l['tiempo_total_tapicero_min'], 1),
        'fecha_vencimiento': l['fecha_vencimiento'].isoformat(),
        'en_plazo': False, 'dias_retraso': None,
        'estado': 'pendiente',
    }


def intentar_repartir_stock(l, empleados, m_sku, m_prog, m_glob, agenda):
    """Para una línea de Stock que a un solo tapicero le ocuparía más de un
    día, intenta repartir su cantidad pendiente entre varios tapiceros "a lo
    ancho" antes que "a lo largo": se ordenan los tapiceros por rendimiento
    histórico para esa sku_raiz/programa (mejor primero) y se reparte por
    rondas -- en la ronda 1, a cada uno como mucho lo que le quepa en su día
    libre más próximo; si no basta, ronda 2 dándole a cada uno otro día más,
    y así sucesivamente.

    No modifica `agenda` (usa `Agenda.reservar` / `Agenda.estado_actual`, de
    solo lectura/simulación) -- es el llamador quien decide si esta
    alternativa compensa frente a la de un solo tapicero y, si es así,
    compromete el resultado.

    Devuelve None si no cabe repartida entera dentro de la semana, o si al
    redondear a unidades enteras queda menos de 2 tapiceros con cantidad > 0
    (repartir entre una sola persona no aporta nada frente al caso "solo").
    En otro caso devuelve una lista de dicts, uno por tapicero participante,
    con 'emp', 'segmentos', 'dia_idx_final', 'usados_final', 'cantidad',
    'mult', 'origen', 't_est'."""
    orden = sorted(empleados, key=lambda e: estimar_multiplicador(
        e, l['sku_raiz'], l['codigo_programa'], m_sku, m_prog, m_glob)[0])

    tiempo_unitario = l['tiempo_total_tapicero_min'] / l['cantidad_pendiente']
    estado = {}
    for e in orden:
        dia_idx, usados, _cap = agenda.estado_actual(e)
        estado[e] = {'dia_idx': dia_idx, 'usados': usados, 'asignado_min': 0.0}

    restante = l['tiempo_total_tapicero_min']
    while restante > 1e-9:
        avance_en_ronda = False
        for e in orden:
            if restante <= 1e-9:
                break
            st = estado[e]
            if st['dia_idx'] >= len(agenda.calendario):
                continue  # este tapicero ya no tiene días libres en la semana
            libre_hoy = agenda.cap[e] - st['usados']
            if libre_hoy <= 1e-9:
                st['dia_idx'] += 1
                st['usados'] = 0.0
                if st['dia_idx'] >= len(agenda.calendario):
                    continue
                libre_hoy = agenda.cap[e]
            trozo = min(libre_hoy, restante)
            st['asignado_min'] += trozo
            restante -= trozo
            avance_en_ronda = True
            # A partir de aquí, a este tapicero le tocaría otro día más en la
            # siguiente ronda (nunca más de un día suyo por ronda).
            st['dia_idx'] += 1
            st['usados'] = 0.0
        if not avance_en_ronda:
            return None  # ningún tapicero tiene ya hueco en la semana: no cabe repartida

    participantes_orden = [e for e in orden if estado[e]['asignado_min'] > 1e-9]
    if len(participantes_orden) < 2:
        return None

    minutos_por_participante = [estado[e]['asignado_min'] for e in participantes_orden]
    cantidades = repartir_cantidad_en_piezas(l['cantidad_pendiente'], minutos_por_participante)

    resultado = []
    for e, cantidad in zip(participantes_orden, cantidades):
        if cantidad <= 0:
            continue
        minutos_reales = cantidad * tiempo_unitario
        reservado = agenda.reservar(e, minutos_reales)
        if reservado is None:
            return None  # no debería pasar (son menos minutos que los estimados), por seguridad
        segmentos, dia_idx_final, usados_final = reservado
        mult, origen = estimar_multiplicador(e, l['sku_raiz'], l['codigo_programa'], m_sku, m_prog, m_glob)
        resultado.append({'emp': e, 'segmentos': segmentos, 'dia_idx_final': dia_idx_final,
                           'usados_final': usados_final, 'cantidad': cantidad, 'mult': mult,
                           'origen': origen, 't_est': minutos_reales})

    if len(resultado) < 2:
        return None
    return resultado


def construir_unidades(pendientes):
    grupos, unidades = {}, []
    for f in pendientes:
        if f['tipo_ot'] in TIPOS_PEDIDO_UNICO:
            grupos.setdefault((f['pedido_id'], f['codigo_programa']), []).append(f)
        else:
            unidades.append({'lineas': [f], 'fecha_vencimiento': f['fecha_vencimiento'], 'clave_orden': f['numero_ot']})
    for (pid, _prog), lineas in grupos.items():
        unidades.append({'lineas': lineas, 'fecha_vencimiento': min(l['fecha_vencimiento'] for l in lineas), 'clave_orden': pid})
    return unidades


def planificar(pendientes, empleados, m_sku, m_prog, m_glob, agenda):
    """Para cada unidad (línea suelta o pedido agrupado), entre los tapiceros
    que la terminarían dentro de la semana se elige primero por quién acaba
    antes (reparte la carga, porque la duración ya es igual para todos), y
    solo se desempata por especialización (mejor rendimiento histórico) entre
    los que quedarían igual de cargados ese mismo día. Si la unidad no cabe
    entera en un turno, se PARTE entre días respetando la hora de salida real
    (nunca se desborda más allá del turno)."""
    unidades = sorted(construir_unidades(pendientes), key=lambda u: (u['fecha_vencimiento'], u['clave_orden']))
    total_unidades = len(unidades)
    plan = []
    fuera_de_semana = 0

    for u in unidades:
        lineas = u['lineas']
        candidatos = []
        for emp in empleados:
            detalle, total = [], 0.0
            for l in lineas:
                mult, origen = estimar_multiplicador(emp, l['sku_raiz'], l['codigo_programa'], m_sku, m_prog, m_glob)
                t_est = l['tiempo_total_tapicero_min']  # tiempo BASE: el rendimiento no cambia la duración programada
                detalle.append((mult, origen, t_est))
                total += t_est
            resultado = agenda.reservar(emp, total)
            if resultado is None:
                continue
            segmentos, dia_idx_final, usados_final = resultado
            candidatos.append({'emp': emp, 'segmentos': segmentos, 'dia_idx_final': dia_idx_final,
                                'usados_final': usados_final, 'detalle': detalle, 'total': total})

        if not candidatos:
            fuera_de_semana += 1
            for l in lineas:
                plan.append(fila_sin_hueco(l))
            continue

        dia_min = min(c['dia_idx_final'] for c in candidatos)
        empatados = [c for c in candidatos if c['dia_idx_final'] == dia_min]
        mejor = min(empatados, key=lambda c: (mean(d[0] for d in c['detalle']), c['usados_final']))

        # Solo para líneas de Stock sueltas (nunca Personalizado/Incidencia,
        # que van agrupadas y siempre a una única persona): si a un solo
        # tapicero le llevaría más de un día, se evalúa repartir la cantidad
        # entre varios y solo se usa si de verdad compensa (llega a tiempo
        # cuando "solo" no llega, o termina antes en día natural).
        es_stock_suelto = len(lineas) == 1 and lineas[0]['tipo_ot'] not in TIPOS_PEDIDO_UNICO
        dias_usados_solo = {s[0] for s in mejor['segmentos']}
        usar_repartida = False
        participantes = None
        if es_stock_suelto and len(dias_usados_solo) > 1:
            participantes = intentar_repartir_stock(lineas[0], empleados, m_sku, m_prog, m_glob, agenda)
            if participantes:
                vencimiento = lineas[0]['fecha_vencimiento']
                fecha_fin_solo = _fecha_fin_segmentos(mejor['segmentos'], agenda.calendario)
                fecha_fin_repartida = max(_fecha_fin_segmentos(p['segmentos'], agenda.calendario)
                                           for p in participantes)
                llega_solo = fecha_fin_solo <= vencimiento
                llega_repartida = fecha_fin_repartida <= vencimiento
                if (not llega_solo and llega_repartida) or fecha_fin_repartida < fecha_fin_solo:
                    usar_repartida = True

        if usar_repartida:
            l = lineas[0]
            for p in participantes:
                agenda.comprometer(p['emp'], p['dia_idx_final'], p['usados_final'])
                piezas = agenda.partir_en_dias(p['emp'], p['segmentos'], 0.0, p['t_est'], ZONA)
                cantidades_piezas = repartir_cantidad_en_piezas(p['cantidad'], [pz[3] for pz in piezas])
                plan.extend(generar_filas_asignacion(l, p['emp'], piezas, cantidades_piezas,
                                                      p['mult'], p['origen'], p['t_est']))
            continue

        emp, segmentos, detalle = mejor['emp'], mejor['segmentos'], mejor['detalle']
        agenda.comprometer(emp, mejor['dia_idx_final'], mejor['usados_final'])

        offset = 0.0
        for l, (mult, origen, t_est) in zip(lineas, detalle):
            piezas = agenda.partir_en_dias(emp, segmentos, offset, t_est, ZONA)
            offset += t_est
            cantidades_piezas = repartir_cantidad_en_piezas(l['cantidad_pendiente'], [p[3] for p in piezas])
            plan.extend(generar_filas_asignacion(l, emp, piezas, cantidades_piezas, mult, origen, t_est))
    return plan, fuera_de_semana, total_unidades


# ---------------------------------------------------------------------
# Subida a Supabase
# ---------------------------------------------------------------------

def subir_plan(plan, fecha_inicio, fecha_fin, meta_disponibilidad):
    """Crea el plan nuevo INACTIVO, sube todas las líneas, y solo al final
    activa el nuevo y desactiva el anterior — si algo falla a mitad, el plan
    viejo se queda activo tal cual (antes se desactivaba el primero)."""
    nuevo = sb_post('plan_diario', [{
        'fecha_inicio': fecha_inicio.isoformat(),
        'fecha_fin': fecha_fin.isoformat(),
        'disponibilidad_objetivo': meta_disponibilidad,
        'activo': False,
        'notas': f'Generado por conector_solver_db.py el {datetime.now(ZONA).isoformat()}',
    }])
    plan_id = nuevo[0]['id']

    filas = [{
        'plan_id': plan_id, 'orden_id': p['orden_id'], 'numero_ot': p['numero_ot'],
        'pedido_id': p['pedido_id'], 'tipo_ot': p['tipo_ot'], 'empleado_id': p['empleado_id'],
        'sku_raiz': p['sku_raiz'], 'sku': p['sku'], 'codigo_programa': p['codigo_programa'], 'cantidad': p['cantidad'],
        'fecha': p['fecha'], 'hora_inicio': p['hora_inicio_ts'], 'hora_fin': p['hora_fin_ts'],
        'tiempo_estandar_min': p['tiempo_estandar_min'], 'multiplicador': p['multiplicador'],
        'origen_estimacion': p['origen_estimacion'], 'tiempo_estimado_min': p['tiempo_estimado_min'],
        'fecha_vencimiento': p['fecha_vencimiento'], 'en_plazo': p['en_plazo'], 'dias_retraso': p['dias_retraso'],
        'estado': p.get('estado', 'planificado'),
    } for p in plan]

    for i in range(0, len(filas), 500):
        sb_post('asignaciones', filas[i:i + 500])

    sb_patch('plan_diario', {'activo': 'eq.true'}, {'activo': False})
    sb_patch('plan_diario', {'id': f'eq.{plan_id}'}, {'activo': True})
    print(f'Plan subido -> plan_id={plan_id}, {len(filas)} líneas en asignaciones.')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--semana', type=int, required=True, help='Número de semana ISO a planificar (ej. 39)')
    ap.add_argument('--anio', type=int, default=None, help='Año ISO, por defecto el actual')
    ap.add_argument('--dry-run', action='store_true', help='Calcula el plan pero NO lo sube a Supabase')
    args = ap.parse_args()

    anio = args.anio or date.today().isocalendar()[0]
    calendario = calendario_semana(anio, args.semana)
    if not calendario:
        sys.exit(f'La semana {args.semana}/{anio} no tiene días laborables (revisa DIAS_LABORABLES).')
    fecha_inicio, fecha_fin = calendario[0], calendario[-1]
    print(f'Planificando semana {args.semana}/{anio}: {fecha_inicio.isoformat()} a {fecha_fin.isoformat()}.')

    print('Cargando datos maestros...')
    tapiceros_raw = cargar_tapiceros()
    tapiceros = [f['id'] for f in tapiceros_raw]
    turnos_tipo_horas = cargar_turnos_tipo()
    turno_por_empleado = {
        f['id']: turnos_tipo_horas[f['turno_tipo_id']]
        for f in tapiceros_raw if f.get('turno_tipo_id') in turnos_tipo_horas
    }
    sin_turno_asignado = len(tapiceros) - len(turno_por_empleado)
    if sin_turno_asignado:
        print(f'AVISO: {sin_turno_asignado} tapiceros sin turno asignado en Configuración → Trabajadores; '
              f'uso el turno por defecto ({TURNO_POR_DEFECTO[0].strftime("%H:%M")}-{TURNO_POR_DEFECTO[1].strftime("%H:%M")}).')
    meta_disponibilidad = cargar_meta_disponibilidad()
    sku_mapeo = cargar_sku_mapeo()
    tiempos_op = cargar_tiempos_operacion()
    ordenes = cargar_ordenes()
    producido = cargar_producido_por_ot()
    ordenes_por_numero_ot = {}
    for o in ordenes:
        ordenes_por_numero_ot.setdefault(o['numero_ot'], o)

    print('Calculando pendientes...')
    pendientes = calcular_pendientes(ordenes, sku_mapeo, tiempos_op, producido)

    print('Leyendo histórico de rendimiento...')
    historico = cargar_historico_rendimiento(tiempos_op, ordenes_por_numero_ot, tapiceros)
    m_sku, m_prog, m_glob = construir_matrices_rendimiento(historico)

    agenda = Agenda(tapiceros, calendario, meta_disponibilidad, turno_por_empleado)
    print(f'Planificando {len(pendientes)} líneas pendientes entre {len(tapiceros)} tapiceros '
          f'(capacidad diaria = turno × {meta_disponibilidad * 100:.0f}% de disponibilidad objetivo)...')
    plan, fuera_de_semana, total_unidades = planificar(pendientes, tapiceros, m_sku, m_prog, m_glob, agenda)
    print(f'Unidades pendientes en total (OT sueltas + pedidos agrupados, antes de mirar hueco en la semana): {total_unidades}')

    if fuera_de_semana:
        print(f'AVISO: {fuera_de_semana} de esas {total_unidades} unidades no caben en la semana '
              f'{args.semana}/{anio} con la capacidad disponible — se suben como "pendiente" '
              f'(aparecerán en la caja "Sin planificar" del dashboard).')

    if not plan:
        print('No hay nada que planificar en esta semana. No se sube nada.')
        return

    print(f'Plan calculado: {len(plan)} líneas ({total_unidades - fuera_de_semana} unidades entran en la semana).')

    if args.dry_run:
        print('--dry-run: no se sube nada a Supabase.')
        return

    subir_plan(plan, fecha_inicio, fecha_fin, meta_disponibilidad)


if __name__ == '__main__':
    main()
