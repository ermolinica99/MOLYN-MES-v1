/* Molyn MES · efectos de movimiento compartidos.
 * molynVista(contenedor): llamar al CAMBIAR de vista. Cuando el contenido nuevo termina de pintarse hace
 * que entre con un fundido escalonado y que las cifras suban contando. Los refrescos automáticos
 * (por ejemplo el plano de planta cada 15 s) no lo disparan, así que no parpadea.
 */
(function () {
  var reducir = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var CIFRAS = '.aro-centro .n, .hero-piezas .n, .factor .cifra, .kpi .valor, .paradas-total .n, .nave-celda .v, .inf-oee, .stat .num';
  var NUM = /^(\d{1,3}(?:[.,]\d+)?)$/;

  function contar(raiz) {
    if (reducir) return;
    raiz.querySelectorAll(CIFRAS).forEach(function (el) {
      var nodo = null;
      for (var i = 0; i < el.childNodes.length; i++) {
        var n = el.childNodes[i];
        if (n.nodeType === 3 && NUM.test(n.nodeValue.trim())) { nodo = n; break; }
      }
      if (!nodo) return;
      var txt = nodo.nodeValue.trim(), coma = txt.indexOf(',') >= 0 && txt.indexOf('.') < 0;
      var sep = coma ? ',' : '.', dec = (txt.split(/[.,]/)[1] || '').length, fin = parseFloat(txt.replace(',', '.'));
      if (!isFinite(fin) || fin === 0) return;
      var t0 = null, dur = 1100;
      (function paso(t) {
        if (t0 === null) t0 = t;
        var p = Math.min((t - t0) / dur, 1), e = 1 - Math.pow(1 - p, 3);
        var v = (fin * e).toFixed(dec);
        nodo.nodeValue = coma ? v.replace('.', ',') : v;
        if (p < 1) requestAnimationFrame(paso); else nodo.nodeValue = txt;
      })(performance.now());
    });
  }

  var armado = false, temporizador = null;
  window.molynVista = function (cont) {
    cont = cont || document.getElementById('contenido');
    if (!cont) return;
    armado = true;
    if (!cont.__molynObs) {
      cont.__molynObs = new MutationObserver(function () {
        if (!armado) return;
        clearTimeout(temporizador);
        temporizador = setTimeout(function () {
          var soloCarga = cont.children.length === 1 && cont.firstElementChild.classList.contains('vacio');
          if (!cont.children.length || soloCarga) return;
          armado = false;
          if (!reducir) {
            cont.classList.add('m-entra');
            setTimeout(function () { cont.classList.remove('m-entra'); }, 1300);
          }
          contar(cont);
        }, 140);
      });
      cont.__molynObs.observe(cont, { childList: true });
    }
  };
})();
