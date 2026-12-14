/* Molyn MES · QR de estación
 * - molynQR.codigoDe(texto): saca el código de estación de lo que lea el QR (una dirección con ?est=CODIGO o el código a secas).
 * - molynQR.escanear(caja, alLeer): abre la cámara trasera dentro de `caja` y llama a alLeer(codigo) por cada QR nuevo.
 *   Devuelve { parar() }. Usa el lector nativo del navegador si existe y, si no, la librería local vendor/jsQR.js.
 * - molynQR.cargarScript(src): carga un script local una sola vez.
 */
(function(){
  const scripts = {};
  function cargarScript(src){
    if(!scripts[src]) scripts[src] = new Promise((ok, ko) => {
      const s = document.createElement('script');
      s.src = src; s.onload = ok; s.onerror = () => ko(new Error('No se pudo cargar ' + src));
      document.head.appendChild(s);
    });
    return scripts[src];
  }

  function codigoDe(texto){
    let t = String(texto || '').trim();
    if(!t) return '';
    try{
      const u = new URL(t);
      const e = u.searchParams.get('est');
      if(e) return e.trim();
    }catch(_){ /* no es una dirección: se toma tal cual */ }
    return t;
  }

  async function escanear(caja, alLeer){
    let parado = false, stream = null, timer = null;
    const parar = () => {
      parado = true; clearTimeout(timer);
      if(stream) stream.getTracks().forEach(t => t.stop());
      caja.innerHTML = ''; caja.style.display = 'none';
    };
    caja.style.display = 'block';
    caja.innerHTML = '<div class="qr-visor"><video playsinline muted></video><div class="qr-marco"></div></div>' +
      '<div class="qr-estado">Apunta la cámara al QR de la estación…</div>' +
      '<button type="button" class="qr-cerrar">Cancelar</button>';
    const video = caja.querySelector('video');
    const estado = caja.querySelector('.qr-estado');
    caja.querySelector('.qr-cerrar').onclick = parar;

    if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia){
      estado.textContent = 'Este navegador no permite usar la cámara (hace falta abrir la página por https).';
      return { parar };
    }
    try{
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
    }catch(err){
      estado.textContent = 'No se pudo abrir la cámara. Revisa el permiso de cámara del navegador.';
      return { parar };
    }
    if(parado){ stream.getTracks().forEach(t => t.stop()); return { parar }; }
    video.srcObject = stream;
    await video.play().catch(() => {});

    let detector = null;
    if('BarcodeDetector' in window){
      try{ detector = new BarcodeDetector({ formats: ['qr_code'] }); }catch(_){ detector = null; }
    }
    if(!detector) await cargarScript('vendor/jsQR.js').catch(() => {});
    const lienzo = document.createElement('canvas');
    const ctx = lienzo.getContext('2d', { willReadFrequently: true });
    let ultimo = '', ultimoTs = 0;

    const tic = async () => {
      if(parado) return;
      if(video.readyState >= 2 && video.videoWidth){
        let texto = '';
        try{
          if(detector){
            const r = await detector.detect(video);
            if(r.length) texto = r[0].rawValue;
          }else if(window.jsQR){
            const w = Math.min(video.videoWidth, 640), h = Math.round(video.videoHeight * w / video.videoWidth);
            lienzo.width = w; lienzo.height = h;
            ctx.drawImage(video, 0, 0, w, h);
            const r = window.jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' });
            if(r) texto = r.data;
          }
        }catch(_){ /* fotograma no legible: se sigue */ }
        const codigo = codigoDe(texto);
        if(codigo && (codigo !== ultimo || Date.now() - ultimoTs > 3000)){
          ultimo = codigo; ultimoTs = Date.now();
          const seguir = await alLeer(codigo, estado);
          if(seguir === false){ parar(); return; }
        }
      }
      timer = setTimeout(tic, detector ? 150 : 220);
    };
    tic();
    return { parar };
  }

  window.molynQR = { codigoDe, escanear, cargarScript };
})();
