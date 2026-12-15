# Librerías de terceros (copiadas aquí a propósito)

Las pantallas no cargan nada de CDN externos: todo lo de terceros vive en esta carpeta y se sirve desde el propio sitio.
Así la política de contenido (`script-src 'self'`) puede prohibir cualquier script que no sea nuestro y una librería
comprometida en un CDN no puede ejecutar código en la sesión de Dirección.

| Fichero | Librería | Versión | Licencia | Se usa en |
|---|---|---|---|---|
| `supabase.js` | @supabase/supabase-js (UMD) | 2.120.1 | MIT | las tres pantallas |
| `xlsx.full.min.js` | SheetJS (xlsx) | 0.18.5 | Apache-2.0 | Dirección (importar Excel) |
| `JsBarcode.all.min.js` | JsBarcode | 3.11.6 | MIT | Dirección (etiquetas) |
| `zxing.min.js` | @zxing/library | 0.21.3 | MIT | tablet (lector de respaldo) |
| `jsQR.js` | jsQR | 1.4.0 | Apache-2.0 | monitor y tablet (lector de QR) |
| `qrcode.js` | qrcode-generator | 2.0.4 | MIT | Dirección y monitor (generar QR) |

Todos salen del paquete oficial de npm con ese número de versión. Para actualizar uno: `npm i <paquete>@<versión>`, copiar el fichero
de `dist/` aquí, probar las pantallas y apuntar la nueva versión en esta tabla.

Nota sobre SheetJS 0.18.5: tiene avisos conocidos (CVE-2023-30533, CVE-2024-22363) al *leer* ficheros Excel no fiables. Solo se usa
para que Dirección importe sus propios Excel; si algún día se importan ficheros de terceros, pasar a la versión 0.20.x de SheetJS.

## Huellas SHA-256
    cd6b2c20154d569a06b18f3e73493db0e2d59b2ae44dd8317a046a8613ca5246  supabase.js
    c9506197caf809a075b6dee1da0d36fb19da7158ffe8a88e7b0c96c5d8623c99  xlsx.full.min.js
    52e032534c3f98976ad95cb8c20baf80ed0cc83d42590602a8cf1db16e2e22ed  JsBarcode.all.min.js
    d7cc8f69dd70bdcf3ac00c9ae572bf2acb9f4132ba379c72df842e4db918652d  zxing.min.js
    bc40c8a15196236b2314db0856f72ca0b49980cd5413b8c852a7349f5fee0859  jsQR.js
    79ec86f82856005b1c887905cfccfcfbec3821ca61c7fd5a952faa5f778f791c  qrcode.js
