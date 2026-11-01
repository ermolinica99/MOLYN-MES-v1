# -*- coding: utf-8 -*-
"""
Datos de demostración: simula la producción de TODA la planta sobre las OT pendientes
=====================================================================================

Qué hace
  Toma las OT pendientes de `ordenes` y "fabrica" por orden de fecha de vencimiento
  (las más antiguas primero), durante las últimas dos semanas laborables (--dias 10),
  lo que habría registrado la tablet en cada fase: `turnos` y `eventos_produccion`
  (ciclo_inicio/ciclo_fin por pieza, parada de "cambio de pieza", paradas con motivo,
  retrabajos). Lo que no da tiempo a hacer sigue pendiente.

  Cómo se reparte el trabajo entre fases
    * TAPIZADO, ENFUNDADO y EMBALAJE trabajan por nº de OT (cada evento lleva su OT).
    * CINCHADO y PREPARADO trabajan por unidades y sku raíz (sin nº de OT), y solo para
      los sku que tienen esa fase en `tiempos_operacion` (igual que Enfundado/Embalaje).
    * Las cantidades cuadran en cadena: si un tapicero hace 10 de un sku un día, el
      cinchador fabricó 10 de ese sku raíz 2 días laborables antes y el preparador 10 el
      día anterior (o en un día anterior si ese día no cabía, hasta ~3 semanas antes).
      El enfundado hace esa OT el día anterior y el embalaje al día siguiente (o cuando
      pueda: si no da tiempo, queda pendiente de embalar).

  Cada trabajador tiene su propio ritmo (unos más rápidos que el estándar, otros más
  lentos y otros iguales), y algunos son mejores en ciertos programas. Con la misma
  --semilla sale siempre lo mismo.

Seguridad (léelo)
  * Por defecto SOLO calcula y enseña el resumen. No escribe nada.
  * Con --aplicar escribe en la base de datos REAL. Todos los eventos creados llevan
    comentario='DEMO' y los ids de turnos se guardan en datos_demo_ids.json, para poder
    borrarlo todo con --borrar.
  * Se niega a escribir si ya hay turnos de esos trabajadores en el rango de fechas
    (para no duplicar horas de turno y falsear el OEE), salvo --forzar.
  * Mientras esté puesto, las OT "fabricadas" cuentan como producidas: el solver
    calculará pendientes distintos. Con --borrar vuelve todo a como estaba.

Variables de entorno: SUPABASE_URL y SUPABASE_SERVICE_KEY (las mismas que el solver).

Uso
  py generar_datos_demo.py                       (resumen, no escribe)
  py generar_datos_demo.py --aplicar             (escribe)
  py generar_datos_demo.py --aplicar --incluir-hoy   (hoy hasta la hora actual, turno abierto)
  py generar_datos_demo.py --borrar              (quita todo lo de demo)
Opciones: --dias 10  --hasta 2026-10-09  --vencimiento-hasta 2026-10-12  --ajustar  --semilla 42
"""

import os
import re
import sys
import json
import math
import heapq
import random
import itertools
import argparse
import unicodedata
import requests
from datetime import date, datetime, time, timedelta

import conector_solver_db as sv

ZONA = sv.ZONA
PROCESO = sv.PROCESO_TAPIZADO_ID          # id de Tapizado (por defecto en las funciones de un solo proceso)
MARCA = 'DEMO'
ARCHIVO_IDS = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'datos_demo_ids.json')

NOMBRES_PROCESO = ['cinchado', 'preparado', 'enfundado', 'tapizado', 'embalaje']
PREFIJO_PROCESO = {'cinchado': 'cinch', 'preparado': 'prepar', 'enfundado': 'enfund',
                   'tapizado': 'tapiz', 'embalaje': 'embal'}
POR_SKU = {'cinchado', 'preparado'}                    # sin nº de OT: por unidades y sku raíz
ANTELACION = {'cinchado': 2, 'preparado': 1, 'enfundado': 1}   # días laborables antes del tapizado
DIAS_EXTRA_ANTES = 15      # días laborables extra, antes de la ventana, por si lo previo no cabe
UTIL_ASIGNACION = 0.72     # parte del turno que se reparte como trabajo (el resto: cambios, paradas)


# ---------------------------------------------------------------------
# Calendario
# ---------------------------------------------------------------------

def ultimo_laborable_antes(d):
    d = d - timedelta(days=1)
    while d.weekday() >= 5:
        d -= timedelta(days=1)
    return d


def laborables_hasta(hasta, n):
    """Los n días laborables (L-V) que terminan en `hasta` (inclusive), en orden."""
    dias = []
    d = hasta
    while len(dias) < n:
        if d.weekday() < 5:
            dias.append(d)
        d -= timedelta(days=1)
    return list(reversed(dias))


# ---------------------------------------------------------------------
# Perfiles de rendimiento de cada trabajador
# ---------------------------------------------------------------------

def crear_perfiles(empleados, programas, rng):
    """Cada trabajador: ritmo base (factor sobre el tiempo estándar: <1 rinde mejor,
    >1 peor), probabilidad de retrabajo, nº medio de paradas por turno, y un
    multiplicador por programa (2 en los que es fuerte, 2 en los que es flojo)."""
    n = len(empleados)
    n_mejores = max(1, round(n * 0.3))
    n_iguales = max(1, round(n * 0.3))
    n_peores = max(0, n - n_mejores - n_iguales)
    base = ([rng.uniform(0.95, 0.99) for _ in range(n_mejores)]
            + [rng.uniform(0.98, 1.02) for _ in range(n_iguales)]
            + [rng.uniform(1.10, 1.28) for _ in range(n_peores)])
    base = base[:n]
    rng.shuffle(base)
    programas = sorted(programas)
    perfiles = {}
    for emp, f in zip(empleados, base):
        mult = {p: rng.uniform(0.97, 1.03) for p in programas}
        elegidos = rng.sample(programas, min(len(programas), 4)) if programas else []
        for p in elegidos[:2]:
            mult[p] = rng.uniform(0.96, 0.99)    # fuerte en este programa
        for p in elegidos[2:4]:
            mult[p] = rng.uniform(1.06, 1.12)    # flojo en este programa
        perfiles[emp] = {
            'factor': f,
            'p_retrabajo': rng.uniform(0.004, 0.03),
            'paradas_turno': rng.uniform(1.0, 3.5),
            'arranque_min': rng.uniform(1.0, 5.0),
            'prog_mult': mult,
        }
    return perfiles


# ---------------------------------------------------------------------
# Simulación de un proceso
# ---------------------------------------------------------------------

def _lognormal(rng, mediana, sigma):
    return mediana * math.exp(rng.gauss(0, sigma))


def simular_proceso(cfg, items, dias, rng, ahora=None, clave0=0):
    """Simula los turnos de los trabajadores de UN proceso.
    cfg: proceso_id, empleados, estacion_de, turno_de, turno_tipo_de, perfiles, tiempos
         (sku_raiz -> min), id_cambio, ids_otros.
    items: trabajos a hacer: {'ref': {numero_ot|None, sku_raiz, codigo_programa}, 'restantes',
           'total', 'disp': índice del día en `dias` desde el que se puede hacer, 'clave': orden}.
    Devuelve (turnos, eventos, resumen). Los turnos llevan una 'clave' que después se
    sustituye por el id real; los eventos llevan 'turno_clave'."""
    proceso = cfg['proceso_id']
    empleados = cfg['empleados']
    estacion_de, turno_de, turno_tipo_de = cfg['estacion_de'], cfg['turno_de'], cfg['turno_tipo_de']
    pausa_de = cfg.get('pausa_de', {})
    perfiles, tiempos = cfg['perfiles'], cfg['tiempos']
    id_cambio, ids_otros = cfg['id_cambio'], cfg['ids_otros']

    por_dia = {}
    for it in items:
        if it['restantes'] > 0:
            por_dia.setdefault(max(0, it['disp']), []).append(it)
    listo = []                      # heap de trabajos ya disponibles, por orden de prioridad
    cont = itertools.count()
    actual = {e: None for e in empleados}
    turnos, eventos = [], []
    s = timedelta(seconds=1)

    def ev(clave, emp, tipo, ts, sku=None, ot=None, motivo=None, cantidad=None):
        eventos.append({
            'turno_clave': clave, 'estacion_id': estacion_de[emp], 'empleado_id': emp,
            'sku_raiz': sku, 'proceso_id': proceso, 'tipo_evento': tipo,
            'motivo_parada_id': motivo, 'cantidad_pza': cantidad, 'comentario': MARCA,
            'ts': ts, 'ot_numero': ot,
        })

    for n_dia, dia in enumerate(dias):
        for it in por_dia.get(n_dia, []):
            heapq.heappush(listo, (it['clave'], next(cont), it))
        # el orden rota cada día para que quien coge antes el trabajo no sea siempre el mismo
        giro = n_dia % len(empleados)
        for emp in empleados[giro:] + empleados[:giro]:
            perfil = perfiles[emp]
            ini_t, fin_t = turno_de[emp]
            nominal_ini = datetime.combine(dia, ini_t, tzinfo=ZONA)
            nominal_fin = datetime.combine(dia, fin_t, tzinfo=ZONA)
            jornada_min = (nominal_fin - nominal_ini).total_seconds() / 60.0
            limite = nominal_fin + timedelta(minutes=8)
            pausa = pausa_de.get(emp, 0.0)
            # comida: parada programada a mitad de turno, sin producir ni registrar paradas
            p0 = nominal_ini + timedelta(minutes=(jornada_min - pausa) / 2)
            p1 = p0 + timedelta(minutes=pausa)

            if (actual[emp] is None or actual[emp]['restantes'] <= 0) and not listo:
                continue                # no hay trabajo disponible: ese día no hay turno
            hora_ini = nominal_ini + timedelta(minutes=rng.uniform(0, 4))
            clave = clave0 + len(turnos)
            turno = {'clave': clave, 'empleado_id': emp, 'estacion_id': estacion_de[emp],
                     'turno_tipo_id': turno_tipo_de[emp], 'hora_inicio': hora_ini, 'hora_fin': None,
                     'proceso_id': proceso, 'pausa_min': pausa, 'nominal_min': jornada_min}
            n_ev_antes = len(eventos)

            t_fin_prev = None           # instante del último ciclo_fin
            ot_prev = sku_prev = None
            cambiada = False
            t_cursor = hora_ini + timedelta(minutes=perfil['arranque_min'])

            while True:
                if actual[emp] is None or actual[emp]['restantes'] <= 0:
                    if not listo:
                        break
                    actual[emp] = heapq.heappop(listo)[2]
                    cambiada = True
                it_act = actual[emp]
                L = it_act['ref']
                ot = L.get('numero_ot')
                std = tiempos[L['sku_raiz']]
                # nadie rinde más de ~105%: así ningún OEE pasa del 100% (no tendría sentido en la demo)
                mult = max(0.95, perfil['factor'] * perfil['prog_mult'].get(L.get('codigo_programa'), 1.0))
                real = max(0.5, _lognormal(rng, std * mult, 0.08))

                if t_fin_prev is None:
                    t_ini_ciclo = t_cursor
                    cambio = 0.0
                    extra = 0.0
                else:
                    cambio = max(0.4, _lognormal(rng, cfg.get('cambio_min', 3.0) if cambiada else 1.0, 0.35))
                    p_extra = perfil['paradas_turno'] * (real + cambio) / jornada_min
                    extra = 0.0
                    if rng.random() < p_extra and ids_otros:
                        extra = min(55.0, max(3.0, _lognormal(rng, 10.0, 0.7)))
                    t_ini_ciclo = t_fin_prev + timedelta(minutes=cambio + extra) + (4 if extra else 2) * s
                if pausa and t_ini_ciclo < p1 and t_ini_ciclo + timedelta(minutes=real) > p0:
                    t_ini_ciclo = p1 + 2 * s    # la pieza no puede cruzar la comida: empieza al volver
                if t_ini_ciclo + timedelta(minutes=real) > limite:
                    break               # esta pieza ya no cabe en el turno

                if t_fin_prev is not None:
                    # parada de cambio de pieza (se abre al terminar la pieza anterior)
                    t_p0 = t_fin_prev + s
                    ev(clave, emp, 'parada_inicio', t_p0, sku_prev, ot_prev, id_cambio)
                    t_p1 = t_p0 + timedelta(minutes=cambio)
                    ev(clave, emp, 'parada_fin', t_p1, L['sku_raiz'], None, id_cambio)
                    if extra:
                        motivo = rng.choice(ids_otros)
                        t_e0 = t_p1 + s
                        ev(clave, emp, 'parada_inicio', t_e0, L['sku_raiz'], ot, motivo)
                        ev(clave, emp, 'parada_fin', t_e0 + timedelta(minutes=extra), L['sku_raiz'], None, motivo)

                ev(clave, emp, 'ciclo_inicio', t_ini_ciclo, L['sku_raiz'], ot)
                t_ciclo_fin = t_ini_ciclo + timedelta(minutes=real)
                if rng.random() < perfil['p_retrabajo']:
                    t_r = t_ini_ciclo + timedelta(minutes=real * rng.uniform(0.3, 0.9))
                    ev(clave, emp, 'retrabajo', t_r, L['sku_raiz'], ot, None, 1)
                ev(clave, emp, 'ciclo_fin', t_ciclo_fin, L['sku_raiz'], ot, None, 1)

                it_act['restantes'] -= 1
                t_fin_prev, ot_prev, sku_prev = t_ciclo_fin, ot, L['sku_raiz']
                cambiada = it_act['restantes'] <= 0

            if t_fin_prev is None:
                # no llegó a producir nada: se descarta el turno
                del eventos[n_ev_antes:]
                continue

            trabajo_acabado = (actual[emp] is not None and actual[emp]['restantes'] <= 0 and not listo)
            if trabajo_acabado:
                turno['hora_fin'] = t_fin_prev + 3 * s      # se acabó el trabajo: el turno cierra ahí
            else:
                hueco_min = (nominal_fin - t_fin_prev).total_seconds() / 60.0
                if hueco_min > 6 and ids_otros:
                    # la siguiente pieza ya no cabe: el resto del turno se registra como una parada
                    motivo = rng.choice(ids_otros)
                    ev(clave, emp, 'parada_inicio', t_fin_prev + 2 * s, sku_prev, ot_prev, motivo)
                    ev(clave, emp, 'parada_fin', nominal_fin - s, sku_prev, None, motivo)
                    turno['hora_fin'] = nominal_fin
                else:
                    turno['hora_fin'] = max(nominal_fin, t_fin_prev + 3 * s)
            turnos.append(turno)

    # Hoy (--incluir-hoy): se corta todo lo posterior a "ahora" y el turno queda abierto.
    if ahora is not None:
        turnos = [t for t in turnos if t['hora_inicio'] <= ahora]
        claves_vivas = {t['clave'] for t in turnos}
        eventos = [e for e in eventos if e['turno_clave'] in claves_vivas and e['ts'] <= ahora]
        for t in turnos:
            if t['hora_fin'] is not None and t['hora_fin'] > ahora:
                t['hora_fin'] = None

    resumen = {
        'lineas_en_cola': len(items),
        'lineas_terminadas': sum(1 for c in items if c['restantes'] <= 0),
        'lineas_parciales': sum(1 for c in items if 0 < c['restantes'] < c['total']),
        'lineas_sin_tocar': sum(1 for c in items if c['restantes'] == c['total']),
        'piezas_cola': sum(c['total'] for c in items),
        'piezas_hechas': sum(c['total'] - c['restantes'] for c in items),
    }
    return turnos, eventos, resumen


def items_de_pendientes(pendientes):
    """Trabajos de Tapizado: una línea de OT = un trabajo, por orden de vencimiento."""
    items = []
    for l in sorted(pendientes, key=lambda l: (l['fecha_vencimiento'], l['numero_ot'], l['orden_id'])):
        piezas = int(round(l['cantidad_pendiente']))
        if piezas >= 1:
            items.append({'ref': l, 'restantes': piezas, 'total': piezas, 'disp': 0,
                          'clave': (l['fecha_vencimiento'], l['numero_ot'], l['orden_id'])})
    return items


def simular(pendientes, empleados, estacion_de, turno_de, turno_tipo_de, dias, perfiles,
            tiempos_op, id_cambio, ids_otros, rng, ahora=None, proceso_id=PROCESO):
    """Simulación solo de Tapizado sobre las OT pendientes (ver simular_planta para toda la planta)."""
    cfg = {'proceso_id': proceso_id, 'empleados': empleados, 'estacion_de': estacion_de,
           'turno_de': turno_de, 'turno_tipo_de': turno_tipo_de, 'perfiles': perfiles,
           'tiempos': tiempos_op, 'id_cambio': id_cambio, 'ids_otros': ids_otros}
    return simular_proceso(cfg, items_de_pendientes(pendientes), dias, rng, ahora)


# ---------------------------------------------------------------------
# Simulación de toda la planta, encadenando las fases
# ---------------------------------------------------------------------

def produccion_por_dia(eventos, dias):
    """Piezas terminadas por (índice de día, nº de OT, sku raíz) a partir de los ciclo_fin."""
    idx = {d: i for i, d in enumerate(dias)}
    prod = {}
    for e in eventos:
        if e['tipo_evento'] != 'ciclo_fin':
            continue
        d = e['ts'].astimezone(ZONA).date()
        if d not in idx:
            continue
        k = (idx[d], e['ot_numero'], e['sku_raiz'])
        prod[k] = prod.get(k, 0) + (e['cantidad_pza'] or 1)
    return prod


def asignar_hacia_atras(demandas, tiempos, cap_dia, n_dias):
    """Reparte las demandas (qué hay que tener hecho para cada día) en los días anteriores:
    cada una en el último día posible y, si ese día está lleno, en el anterior, etc.
    demandas: {'due': índice de día, 'sku', 'ot', 'prog', 'qty'}. Devuelve trabajos (items)."""
    restante = [cap_dia] * n_dias
    items = []

    def poner(d, dem, n):
        items.append({'ref': {'numero_ot': dem['ot'], 'sku_raiz': dem['sku'], 'codigo_programa': dem['prog']},
                      'restantes': n, 'total': n, 'disp': d, 'clave': (d, dem['sku'], dem['ot'] or '')})

    for dem in sorted(demandas, key=lambda x: (-x['due'], x['sku'], x['ot'] or '')):
        t = tiempos[dem['sku']]
        qty = dem['qty']
        d = min(dem['due'], n_dias - 1)
        while qty > 0:
            if d < 0:
                poner(0, dem, qty)      # no cabe ni yendo hacia atrás: se sobrecarga el primer día
                break
            cabe = int(restante[d] // t)
            if cabe <= 0:
                if restante[d] >= cap_dia - 1e-9:
                    cabe = 1            # día vacío y una sola unidad ya no cabe: se hace igualmente
                else:
                    d -= 1
                    continue
            n = min(cabe, qty)
            poner(d, dem, n)
            restante[d] -= n * t
            qty -= n
            if qty > 0:
                d -= 1
    return items


def simular_planta(pendientes, cfgs, dias, rng, ahora=None, extra=DIAS_EXTRA_ANTES):
    """Simula Tapizado sobre las OT pendientes y, a partir de lo que tapiza cada día, las demás fases.
    cfgs: {nombre_de_proceso: cfg} (puede faltar alguno). Devuelve (turnos, eventos, resumenes)."""
    turnos, eventos, resumenes = [], [], {}

    def siguiente_clave():
        return max((t['clave'] for t in turnos), default=-1) + 1

    programa_de = {(l['numero_ot'], l['sku_raiz']): l['codigo_programa'] for l in pendientes}
    t_t, e_t, r_t = simular_proceso(cfgs['tapizado'], items_de_pendientes(pendientes), dias, rng, ahora, 0)
    turnos += t_t
    eventos += e_t
    resumenes['tapizado'] = r_t
    prod = produccion_por_dia(e_t, dias)

    dias_ext = laborables_hasta(dias[-1], len(dias) + extra)
    off = dias_ext.index(dias[0])

    for nombre in ('cinchado', 'preparado', 'enfundado'):
        cfg = cfgs.get(nombre)
        if cfg is None:
            continue
        tiempos = cfg['tiempos']
        agg = {}
        for (d, ot, sku), q in prod.items():
            if sku not in tiempos:
                continue
            clave = (d, sku, None) if nombre in POR_SKU else (d, sku, ot)
            a = agg.setdefault(clave, {'qty': 0, 'prog': programa_de.get((ot, sku))})
            a['qty'] += q
        demandas = [{'due': max(0, off + d - ANTELACION[nombre]), 'sku': sku, 'ot': ot,
                     'prog': a['prog'], 'qty': a['qty']} for (d, sku, ot), a in agg.items()]
        jornada = _jornada_min(cfg)
        cap = len(cfg['empleados']) * jornada * UTIL_ASIGNACION
        items = asignar_hacia_atras(demandas, tiempos, cap, len(dias_ext))
        t_p, e_p, r_p = simular_proceso(cfg, items, dias_ext, rng, ahora, siguiente_clave())
        turnos += t_p
        eventos += e_p
        resumenes[nombre] = r_p

    cfg = cfgs.get('embalaje')
    if cfg is not None:
        tiempos = cfg['tiempos']
        items = []
        for (d, ot, sku), q in sorted(prod.items()):
            if sku in tiempos and d + 1 <= len(dias) - 1:
                items.append({'ref': {'numero_ot': ot, 'sku_raiz': sku,
                                      'codigo_programa': programa_de.get((ot, sku))},
                              'restantes': q, 'total': q, 'disp': d + 1, 'clave': (d + 1, ot or '', sku)})
        t_p, e_p, r_p = simular_proceso(cfg, items, dias, rng, ahora, siguiente_clave())
        turnos += t_p
        eventos += e_p
        resumenes['embalaje'] = r_p
    return turnos, eventos, resumenes


def _jornada_min(cfg):
    ini, fin = cfg['turno_de'][cfg['empleados'][0]]
    dur = (datetime.combine(date.today(), fin) - datetime.combine(date.today(), ini)).total_seconds() / 60.0
    return dur - cfg.get('pausa_de', {}).get(cfg['empleados'][0], 0.0)


def ventana_justa(hasta, max_dias, correr):
    """Menor nº de días laborables (entre 3 y max_dias) con el que se fabrica TODO lo
    pendiente, para que la producción llegue justo hasta `hasta` y no queden días vacíos
    al final. Devuelve None si ni con max_dias da tiempo."""
    def completo(n):
        r = correr(laborables_hasta(hasta, n), None)[2]
        r = r.get('tapizado', r)
        return r['lineas_sin_tocar'] == 0 and r['lineas_parciales'] == 0
    if not completo(max_dias):
        return None
    lo, hi = 3, max_dias
    while lo < hi:
        mid = (lo + hi) // 2
        if completo(mid):
            hi = mid
        else:
            lo = mid + 1
    return lo


# ---------------------------------------------------------------------
# KPIs (mismas fórmulas que Resumen del dashboard) para ver el resultado antes de escribir
# ---------------------------------------------------------------------

def calcular_kpis(turnos, eventos, tiempos, ahora=None):
    """tiempos: {proceso_id: {sku_raiz: min}} (o solo {sku_raiz: min}, que se toma como Tapizado)."""
    if tiempos and not isinstance(next(iter(tiempos.values())), dict):
        tiempos = {PROCESO: tiempos}
    por_turno = {}
    for e in eventos:
        por_turno.setdefault(e['turno_clave'], []).append(e)
    acc = {}
    for t in turnos:
        fin = t['hora_fin'] or ahora or max((e['ts'] for e in por_turno.get(t['clave'], [])), default=t['hora_inicio'])
        a = acc.setdefault(t['empleado_id'], {'turno': 0.0, 'parada': 0.0, 'buenas': 0, 'retr': 0, 'teorico': 0.0,
                                              'proceso_id': t.get('proceso_id')})
        dur_t = max((fin - t['hora_inicio']).total_seconds(), 0) / 60.0
        pausa_t = t.get('pausa_min', 0.0)
        if pausa_t and t.get('nominal_min'):
            pausa_t *= min(1.0, dur_t / t['nominal_min'])     # misma regla que el dashboard
        a['turno'] += max(dur_t - pausa_t, 0.0)
        abierta = None
        for e in sorted(por_turno.get(t['clave'], []), key=lambda x: x['ts']):
            if e['tipo_evento'] == 'ciclo_fin':
                a['buenas'] += e['cantidad_pza'] or 1
                a['teorico'] += tiempos.get(e['proceso_id'], {}).get(e['sku_raiz'], 0.0)
            elif e['tipo_evento'] == 'retrabajo':
                a['retr'] += e['cantidad_pza'] or 1
            elif e['tipo_evento'] == 'parada_inicio':
                abierta = e['ts']
            elif e['tipo_evento'] == 'parada_fin' and abierta:
                a['parada'] += (e['ts'] - abierta).total_seconds() / 60.0
                abierta = None
        if abierta:
            a['parada'] += max(((ahora or fin) - abierta).total_seconds(), 0) / 60.0
    kpis = {emp: _kpi_de(a) for emp, a in acc.items()}
    total = _kpi_de({k: sum(a[k] for a in acc.values())
                     for k in ('turno', 'parada', 'buenas', 'retr', 'teorico')}) if acc else None
    return kpis, total


def _kpi_de(a):
    disp_min = max(a['turno'] - a['parada'], 0.0001)
    disp = min(disp_min / a['turno'] * 100, 100) if a['turno'] > 0 else 0
    rend = min(a['teorico'] / disp_min * 100, 999) if a['teorico'] > 0 else 0
    tot = a['buenas'] + a['retr']
    cal = a['buenas'] / tot * 100 if tot else 100
    return {'disp': disp, 'rend': rend, 'cal': cal, 'oee': disp * rend * cal / 10000,
            'piezas': a['buenas'], 'retr': a['retr'], 'turno_h': a['turno'] / 60.0}


# ---------------------------------------------------------------------
# Carga de datos (Supabase REST, reutiliza el cliente del solver)
# ---------------------------------------------------------------------

def _sin_acentos(txt):
    return ''.join(c for c in unicodedata.normalize('NFD', str(txt)) if unicodedata.category(c) != 'Mn').lower()


def cargar_procesos():
    """{'cinchado': id, 'preparado': id, ...} a partir de la tabla procesos."""
    filas = sv.sb_get_todo('procesos', {'select': 'id,nombre', 'order': 'id.asc'})
    ids = {}
    for f in filas:
        nombre = _sin_acentos(f['nombre']).strip()
        for clave, pref in PREFIJO_PROCESO.items():
            if nombre.startswith(pref) and clave not in ids:
                ids[clave] = f['id']
    return ids


def cargar_empleados_por_proceso():
    filas = sv.sb_get_todo('empleados', {
        'select': 'id,nombre,turno_tipo_id,proceso_prioritario_id,activo', 'activo': 'eq.true', 'order': 'id.asc'})
    por_proceso, nombres = {}, {}
    for f in filas:
        nombres[f['id']] = f['nombre']
        if f.get('proceso_prioritario_id') is not None:
            por_proceso.setdefault(f['proceso_prioritario_id'], []).append(f)
    return por_proceso, nombres


def cargar_estaciones_por_proceso():
    filas = sv.sb_get_todo('estaciones', {'select': 'id,codigo,proceso_id,activa', 'activa': 'eq.true', 'order': 'id.asc'})

    def clave(f):
        m = re.search(r'(\d+)\s*$', str(f['codigo']))
        return (int(m.group(1)) if m else 10 ** 6, f['id'])
    por_proceso = {}
    for f in sorted(filas, key=clave):
        por_proceso.setdefault(f['proceso_id'], []).append(f)
    return por_proceso


def cargar_motivos():
    filas = sv.sb_get_todo('motivos_parada', {'select': 'id,categoria,subtipo', 'order': 'id.asc'})
    cambio = [f['id'] for f in filas if (f.get('categoria') or '').strip().upper() == 'CAMBIO DE PIEZA']
    if not cambio:
        sys.exit('No encuentro el motivo "CAMBIO DE PIEZA" en motivos_parada.')
    otros = [f['id'] for f in filas if f['id'] != cambio[0]]
    return cambio[0], otros


def cargar_tiempos_estandar():
    """Tiempo estándar por proceso y sku_raiz — el mismo que usa el dashboard: el de la
    primera fila por seq. Devuelve {proceso_id: {sku_raiz: min}}."""
    filas = sv.sb_get_todo('tiempos_operacion', {
        'select': 'sku_raiz,seq,proceso_id,tiempo_min', 'order': 'seq.asc,sku_raiz.asc,proceso_id.asc'})
    d = {}
    for f in filas:
        if f.get('tiempo_min') is not None and float(f['tiempo_min']) > 0:
            d.setdefault(f['proceso_id'], {}).setdefault(f['sku_raiz'], float(f['tiempo_min']))
    return d


def construir_cfgs(procesos_id, emp_por_proceso, est_por_proceso, tiempos, turnos_tipo,
                   id_cambio, ids_otros, programas, rng, avisar=True):
    cfgs = {}
    for nombre in NOMBRES_PROCESO:
        pid = procesos_id.get(nombre)
        if pid is None:
            avisar and print(f'AVISO: no encuentro el proceso "{nombre}" en la tabla procesos; se omite.')
            continue
        emps = emp_por_proceso.get(pid, [])
        ests = est_por_proceso.get(pid, [])
        n = min(len(emps), len(ests))
        if n == 0:
            avisar and print(f'AVISO: {nombre}: {len(emps)} trabajadores y {len(ests)} estaciones; se omite.')
            continue
        if len(emps) != len(ests) and avisar:
            print(f'AVISO: {nombre}: {len(emps)} trabajadores y {len(ests)} estaciones; se usan {n}.')
        emps, ests = emps[:n], ests[:n]
        ids = [e['id'] for e in emps]
        cfgs[nombre] = {
            'proceso_id': pid, 'nombre': nombre, 'empleados': ids,
            'estacion_de': {e['id']: s['id'] for e, s in zip(emps, ests)},
            'turno_de': {e['id']: tuple(turnos_tipo.get(e.get('turno_tipo_id'), sv.TURNO_POR_DEFECTO)[:2]) for e in emps},
            'pausa_de': {e['id']: (turnos_tipo[e['turno_tipo_id']][2] if e.get('turno_tipo_id') in turnos_tipo
                                   and len(turnos_tipo[e['turno_tipo_id']]) > 2 else sv.PAUSA_POR_DEFECTO_MIN)
                         for e in emps},
            'turno_tipo_de': {e['id']: e.get('turno_tipo_id') or 1 for e in emps},
            'perfiles': crear_perfiles(ids, programas, rng),
            'tiempos': tiempos.get(pid, {}),
            'id_cambio': id_cambio, 'ids_otros': ids_otros,
            'cambio_min': 3.0 if nombre == 'tapizado' else 1.2,   # piezas más pequeñas: cambio más corto
        }
    return cfgs


def turnos_existentes(ids_emp, desde, hasta):
    filas = sv.sb_get_todo('turnos', {
        'select': 'id', 'empleado_id': f'in.({",".join(str(i) for i in ids_emp)})',
        'and': f'(hora_inicio.gte.{desde.isoformat()},hora_inicio.lt.{hasta.isoformat()})',
        'order': 'id.asc',
    })
    return len(filas)


# ---------------------------------------------------------------------
# Escritura / borrado
# ---------------------------------------------------------------------

def _post_min(tabla, filas):
    r = requests.post(f'{sv._sb_url()}/{tabla}', headers=sv._sb_headers('return=minimal'), json=filas, timeout=180)
    if r.status_code >= 300:
        raise RuntimeError(f'POST {tabla} -> {r.status_code}: {r.text[:300]}')


def _delete(tabla, params):
    r = requests.delete(f'{sv._sb_url()}/{tabla}', headers=sv._sb_headers(), params=params, timeout=180)
    if r.status_code >= 300:
        raise RuntimeError(f'DELETE {tabla} -> {r.status_code}: {r.text[:300]}')


def aplicar(turnos, eventos):
    filas_t = [{
        'estacion_id': t['estacion_id'], 'empleado_id': t['empleado_id'], 'turno_tipo_id': t['turno_tipo_id'],
        'hora_inicio': t['hora_inicio'].isoformat(),
        'hora_fin': t['hora_fin'].isoformat() if t['hora_fin'] else None,
    } for t in turnos]
    print(f'Insertando {len(filas_t)} turnos...')
    creados = []
    for i in range(0, len(filas_t), 300):
        creados.extend(sv.sb_post('turnos', filas_t[i:i + 300]))
    if len(creados) != len(turnos):
        sys.exit(f'Se esperaban {len(turnos)} turnos creados y devolvió {len(creados)}. No se insertan eventos.')
    id_de = {}
    for t, c in zip(turnos, creados):
        if c['empleado_id'] != t['empleado_id'] or c['estacion_id'] != t['estacion_id']:
            sys.exit('El orden de los turnos creados no coincide con el esperado. No se insertan eventos.')
        id_de[t['clave']] = c['id']
    with open(ARCHIVO_IDS, 'w', encoding='utf-8') as f:
        json.dump({'creado': datetime.now(ZONA).isoformat(), 'turno_ids': sorted(id_de.values())}, f)
    print(f'  (ids de turnos guardados en {os.path.basename(ARCHIVO_IDS)} para poder borrarlos)')

    print(f'Insertando {len(eventos)} eventos...')
    lote = 1000
    for i in range(0, len(eventos), lote):
        filas_e = [{
            'turno_id': id_de[e['turno_clave']], 'estacion_id': e['estacion_id'], 'empleado_id': e['empleado_id'],
            'sku_raiz': e['sku_raiz'], 'proceso_id': e['proceso_id'], 'tipo_evento': e['tipo_evento'],
            'motivo_parada_id': e['motivo_parada_id'], 'cantidad_pza': e['cantidad_pza'],
            'comentario': e['comentario'], 'ts': e['ts'].isoformat(), 'ot_numero': e['ot_numero'],
        } for e in eventos[i:i + lote]]
        _post_min('eventos_produccion', filas_e)
        if (i // lote) % 10 == 0:
            print(f'  {min(i + lote, len(eventos))}/{len(eventos)}')
    print('Hecho.')


def borrar():
    ids = None
    if os.path.exists(ARCHIVO_IDS):
        with open(ARCHIVO_IDS, encoding='utf-8') as f:
            ids = json.load(f).get('turno_ids')
    if not ids:
        print('No hay datos_demo_ids.json: busco los turnos de demo por los eventos marcados...')
        filas = sv.sb_get_todo('eventos_produccion', {
            'select': 'turno_id', 'comentario': f'eq.{MARCA}', 'order': 'id.asc'})
        ids = sorted({f['turno_id'] for f in filas if f['turno_id'] is not None})
    if not ids:
        print('No hay nada de demo que borrar.')
        return
    print(f'Se borrarán los eventos con comentario="{MARCA}" de {len(ids)} turnos, y esos turnos.')
    if input('Escribe SI para continuar: ').strip().upper() != 'SI':
        print('Cancelado.')
        return
    for i in range(0, len(ids), 15):
        trozo = ids[i:i + 15]
        lista = ','.join(str(x) for x in trozo)
        _delete('eventos_produccion', {'turno_id': f'in.({lista})', 'comentario': f'eq.{MARCA}'})
        _delete('turnos', {'id': f'in.({lista})'})
    if os.path.exists(ARCHIVO_IDS):
        os.remove(ARCHIVO_IDS)
    print('Datos de demo borrados.')


# ---------------------------------------------------------------------
# Principal
# ---------------------------------------------------------------------

ETIQUETA = {'cinchado': 'CINCHADO (por unidades y sku raíz)', 'preparado': 'PREPARADO (por unidades y sku raíz)',
            'enfundado': 'ENFUNDADO (por OT)', 'tapizado': 'TAPIZADO (por OT)', 'embalaje': 'EMBALAJE (por OT)'}


def mostrar_resumen(resumenes, cfgs, turnos, eventos, tiempos, nombres, dias, ahora=None):
    print()
    print(f'Tapizado: {dias[0]} a {dias[-1]} ({len(dias)} días laborables). '
          f'Las fases previas empiezan antes, si su trabajo no cabía el día justo.')
    print(f'Turnos: {len(turnos)} · Eventos: {len(eventos)}')
    for nombre in NOMBRES_PROCESO:
        cfg = cfgs.get(nombre)
        if cfg is None:
            continue
        pid = cfg['proceso_id']
        t_p = [t for t in turnos if t.get('proceso_id') == pid]
        claves = {t['clave'] for t in t_p}
        e_p = [e for e in eventos if e['turno_clave'] in claves]
        k_emp, k_tot = calcular_kpis(t_p, e_p, tiempos, ahora)
        r = resumenes.get(nombre, {})
        print()
        print(f'== {ETIQUETA[nombre]} == trabajos: {r.get("lineas_en_cola", 0)} · terminados: '
              f'{r.get("lineas_terminadas", 0)} · a medias: {r.get("lineas_parciales", 0)} · '
              f'sin tocar: {r.get("lineas_sin_tocar", 0)} · piezas: {r.get("piezas_hechas", 0)}/{r.get("piezas_cola", 0)}')
        print(f'{"Trabajador":<22}{"Piezas":>8}{"Disp%":>8}{"Rend%":>8}{"Cal%":>8}{"OEE%":>8}')
        for emp, k in sorted(k_emp.items(), key=lambda x: -x[1]['oee']):
            print(f'{nombres.get(emp, emp)!s:<22}{k["piezas"]:>8}{k["disp"]:>8.1f}{k["rend"]:>8.1f}{k["cal"]:>8.1f}{k["oee"]:>8.1f}')
        if k_tot:
            print(f'{"TOTAL " + nombre:<22}{k_tot["piezas"]:>8}{k_tot["disp"]:>8.1f}'
                  f'{k_tot["rend"]:>8.1f}{k_tot["cal"]:>8.1f}{k_tot["oee"]:>8.1f}')
    _, planta = calcular_kpis(turnos, eventos, tiempos, ahora)
    if planta:
        print(f'\nPLANTA ENTERA: Disp {planta["disp"]:.1f}% · Rend {planta["rend"]:.1f}% · '
              f'Cal {planta["cal"]:.1f}% · OEE {planta["oee"]:.1f}%')


def main():
    ap = argparse.ArgumentParser(description='Genera datos de demostración (turnos y eventos) sobre las OT pendientes.')
    ap.add_argument('--aplicar', action='store_true', help='Escribe en Supabase (por defecto solo enseña el resumen).')
    ap.add_argument('--borrar', action='store_true', help='Borra todos los datos de demo.')
    ap.add_argument('--dias', type=int, default=10, help='Días laborables a simular en Tapizado (por defecto 10 = dos semanas).')
    ap.add_argument('--ajustar', action='store_true',
                    help='En vez de --dias exactos, usa el menor nº de días (hasta --dias) con el que se fabrica TODO lo pendiente.')
    ap.add_argument('--hasta', default=None, help='Último día simulado, AAAA-MM-DD (por defecto: último laborable anterior a hoy).')
    ap.add_argument('--incluir-hoy', action='store_true', help='Simula también hoy, hasta la hora actual, con el turno abierto.')
    ap.add_argument('--vencimiento-hasta', default=None,
                    help='Solo OT con vencimiento hasta esta fecha (por defecto: todas las pendientes; '
                         'se fabrican por orden de vencimiento, así que van saliendo las más antiguas).')
    ap.add_argument('--semilla', type=int, default=42)
    ap.add_argument('--forzar', action='store_true', help='Escribe aunque ya haya turnos de esos trabajadores en el rango.')
    args = ap.parse_args()

    if args.borrar:
        borrar()
        return

    hoy = datetime.now(ZONA).date()
    ahora = datetime.now(ZONA) if args.incluir_hoy else None
    if args.hasta:
        hasta = date.fromisoformat(args.hasta)
    elif args.incluir_hoy and hoy.weekday() < 5:
        hasta = hoy
    else:
        hasta = ultimo_laborable_antes(hoy)
    if ahora is not None and hasta != hoy:
        ahora = None
    venc_hasta = date.fromisoformat(args.vencimiento_hasta) if args.vencimiento_hasta else None
    dias = laborables_hasta(hasta, args.dias)

    print('Cargando datos de Supabase (solo lectura)...')
    procesos_id = cargar_procesos()
    emp_por_proceso, nombres = cargar_empleados_por_proceso()
    est_por_proceso = cargar_estaciones_por_proceso()
    turnos_tipo = sv.cargar_turnos_tipo()
    id_cambio, ids_otros = cargar_motivos()
    tiempos = cargar_tiempos_estandar()
    pid_tap = procesos_id.get('tapizado', PROCESO)
    sku_mapeo = sv.cargar_sku_mapeo()
    ordenes = sv.cargar_ordenes()
    producido = sv.cargar_producido_por_ot()
    pendientes = sv.calcular_pendientes(ordenes, sku_mapeo, tiempos.get(pid_tap, {}), producido)
    if venc_hasta is not None:
        pendientes = [p for p in pendientes if p['fecha_vencimiento'] <= venc_hasta]
    print(f'OT pendientes consideradas: {len(pendientes)}'
          + (f' (vencimiento hasta {venc_hasta})' if venc_hasta else ''))
    if not pendientes:
        sys.exit('No hay OT pendientes que simular.')
    programas = {p['codigo_programa'] for p in pendientes if p['codigo_programa']}

    def correr(dias_sim, ahora_sim, avisar=False):
        rng_sim = random.Random(args.semilla)
        cfgs_sim = construir_cfgs(procesos_id, emp_por_proceso, est_por_proceso, tiempos, turnos_tipo,
                                  id_cambio, ids_otros, programas, rng_sim, avisar)
        return simular_planta(pendientes, cfgs_sim, dias_sim, rng_sim, ahora_sim) + (cfgs_sim,)

    construir_cfgs(procesos_id, emp_por_proceso, est_por_proceso, tiempos, turnos_tipo,
                   id_cambio, ids_otros, programas, random.Random(args.semilla), True)
    if 'tapizado' not in correr(dias[-1:], None)[3]:
        sys.exit('No hay tapiceros con estación de Tapizado: no se puede simular.')

    if args.ajustar:
        n = ventana_justa(hasta, args.dias, lambda d, a: correr(d, a)[:3])
        if n is None:
            print(f'AVISO: ni con {args.dias} días da tiempo a fabricar todo; lo que sobre quedará pendiente.')
        else:
            dias = laborables_hasta(hasta, n)
            print(f'Ventana ajustada a {n} días laborables (lo justo para fabricar todo lo pendiente).')

    turnos, eventos, resumenes, cfgs = correr(dias, ahora)
    mostrar_resumen(resumenes, cfgs, turnos, eventos, tiempos, nombres, dias, ahora)

    if not args.aplicar:
        print('\n(Solo resumen: no se ha escrito nada. Añade --aplicar para escribirlo.)')
        return

    ids_emp = sorted({t['empleado_id'] for t in turnos})
    primer_dia = min(t['hora_inicio'] for t in turnos).date()
    desde_dt = datetime.combine(primer_dia, time(0, 0), tzinfo=ZONA)
    hasta_dt = datetime.combine(dias[-1] + timedelta(days=1), time(0, 0), tzinfo=ZONA)
    ya = turnos_existentes(ids_emp, desde_dt, hasta_dt)
    if ya and not args.forzar:
        sys.exit(f'\nYa hay {ya} turnos de estos trabajadores entre {primer_dia} y {dias[-1]}. Si los escribo, '
                 f'las horas de turno se duplicarían y el OEE saldría falseado.\n'
                 f'Borra primero esos datos (si son de pruebas anteriores) o usa otro rango con --hasta/--dias, '
                 f'o --forzar si sabes lo que haces.')
    print(f'\nEscribiendo en Supabase (comentario="{MARCA}" en todos los eventos)...')
    aplicar(turnos, eventos)


if __name__ == '__main__':
    main()
