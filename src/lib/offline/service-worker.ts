/**
 * Parte del service worker que permite abrir la app sin internet.
 *
 * Guarda una versión completa de la app (código y pantallas) y solo entonces
 * borra las anteriores: nunca queda a medias entre dos despliegues.
 */

/** Pantallas que deben abrir sin conexión. Son estáticas: no llevan datos de nadie. */
export const PANTALLAS_OFFLINE = [
  "/",
  "/deshabilitado",
  "/dashboard",
  ...["", "/cliente", "/cliente-moroso", "/cobrar", "/empleado", "/gastos", "/gestion-financiera",
    "/pagos-diarios", "/permisos", "/prestamo", "/registrar-pagos", "/reportes-dia", "/resumen",
    "/ruta-del-dia", "/rutas", "/solicitudes-prestamo"].map((p) => `/dashboard/admin${p}`),
  ...["", "/administradores", "/empresa", "/gastos", "/gestion-financiera", "/inicio", "/permisos",
    "/resumen"].map((p) => `/dashboard/jefe${p}`),
  ...["", "/caja-del-dia", "/cliente", "/cliente-moroso", "/cobrar", "/gastos", "/prestamo",
    "/registrar-gasto", "/resumen", "/ruta", "/simulacro"].map((p) => `/dashboard/trabajador${p}`),
];

const ARCHIVOS_PUBLICOS = [
  "/manifest.json",
  "/icon-192.png",
  "/icon-512.png",
  "/angry-birds-icon.png",
  "/angry-birds-logo.png",
];

export function scriptAppSinConexion(version: string): string {
  return `
var VERSION = ${JSON.stringify(version)};
var CACHE = 'kredi-app-' + VERSION;
var META = 'kredi-meta';
var PANTALLAS = ${JSON.stringify(PANTALLAS_OFFLINE)};
var PUBLICOS = ${JSON.stringify(ARCHIVOS_PUBLICOS)};
var LISTA = '/_next/static/offline-assets.json';
var sinVary = { ignoreVary: true };
var precargaEnCurso = null;

function claveRsc(path) { return '/__rsc' + path; }

function guardarEn(cache, clave, url, opciones) {
  return cache.match(clave, sinVary).then(function (ya) {
    if (ya) return;
    return fetch(url, opciones).then(function (r) {
      if (!r.ok) throw new Error(url + ' ' + r.status);
      return r.blob().then(function (cuerpo) {
        // Copia limpia: una respuesta con redirección no sirve para navegar.
        var tipo = r.headers.get('content-type') || 'application/octet-stream';
        return cache.put(clave, new Response(cuerpo, { headers: { 'content-type': tipo } }));
      });
    });
  });
}

function porTandas(tareas, n) {
  var i = 0;
  function seguir() {
    if (i >= tareas.length) return Promise.resolve();
    return tareas[i++]().then(seguir);
  }
  var hilos = [];
  for (var h = 0; h < n; h++) hilos.push(seguir());
  return Promise.all(hilos);
}

function leerMeta() {
  return caches.open(META).then(function (c) { return c.match('/versiones'); })
    .then(function (r) { return r ? r.json() : []; })
    .catch(function () { return []; });
}

function precargar() {
  if (precargaEnCurso) return precargaEnCurso;
  precargaEnCurso = leerMeta().then(function (versiones) {
    if (versiones[0] === CACHE) return;
    return caches.open(CACHE).then(function (cache) {
      return fetch(LISTA + '?v=' + VERSION, { cache: 'reload' })
        .then(function (r) {
          if (!r.ok) throw new Error('lista ' + r.status);
          return r.json();
        })
        .then(function (archivos) {
          return porTandas(archivos.concat(PUBLICOS).map(function (u) {
            return function () { return guardarEn(cache, u, u, {}); };
          }), 6);
        })
        .then(function () {
          var tareas = [];
          PANTALLAS.forEach(function (p) {
            tareas.push(function () { return guardarEn(cache, p, p, { cache: 'reload', credentials: 'same-origin' }); });
            tareas.push(function () {
              return guardarEn(cache, claveRsc(p), p + '?_rsc=offline', { cache: 'reload', headers: { RSC: '1' } });
            });
          });
          return porTandas(tareas, 4);
        })
        .then(function () {
          // Completa: se conserva la anterior por si hay una pestaña abierta con ella.
          var quedan = [CACHE].concat(versiones.filter(function (v) { return v !== CACHE; })).slice(0, 2);
          return caches.open(META)
            .then(function (c) { return c.put('/versiones', new Response(JSON.stringify(quedan))); })
            .then(function () { return caches.keys(); })
            .then(function (nombres) {
              return Promise.all(nombres.filter(function (n) {
                return n.indexOf('kredi-app-') === 0 && quedan.indexOf(n) < 0;
              }).map(function (n) { return caches.delete(n); }));
            });
        });
    });
  }).catch(function (e) {
    console.warn('[offline] la app no terminó de guardarse:', e);
  }).then(function () { precargaEnCurso = null; });
  return precargaEnCurso;
}

/** Busca solo en versiones completas, de la más nueva a la anterior. */
function buscar(clave) {
  return leerMeta().then(function probar(versiones) {
    if (!versiones.length) return undefined;
    return caches.open(versiones[0])
      .then(function (c) { return c.match(clave, { ignoreVary: true, ignoreSearch: true }); })
      .then(function (r) { return r || probar(versiones.slice(1)); });
  });
}

/** Red primero; si tarda o falla, lo guardado. */
function redOGuardado(request, clave, ms) {
  return buscar(clave).then(function (guardado) {
    if (!guardado) return fetch(request);
    return new Promise(function (resolve) {
      var reloj = setTimeout(function () { resolve(guardado); }, ms);
      fetch(request).then(function (r) {
        clearTimeout(reloj);
        resolve(r.status >= 500 ? guardado : r);
      }, function () {
        clearTimeout(reloj);
        resolve(guardado);
      });
    });
  });
}

self.addEventListener('activate', function (event) {
  event.waitUntil(precargar());
});
self.addEventListener('message', function (event) {
  if (event.data && event.data.tipo === 'kredi-precargar') event.waitUntil(precargar());
});
self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.indexOf('/api/') === 0) return;
  var path = url.pathname.length > 1 ? url.pathname.replace(/\\/$/, '') : '/';

  if (path.indexOf('/_next/static/') === 0) {
    if (path === LISTA) return;
    event.respondWith(buscar(path).then(function (r) { return r || fetch(req); }));
    return;
  }
  if (req.mode === 'navigate') {
    event.respondWith(redOGuardado(req, path, 4000));
    return;
  }
  if (req.headers.get('RSC') === '1') {
    event.respondWith(redOGuardado(req, claveRsc(path), 3000));
    return;
  }
  if (PUBLICOS.indexOf(path) >= 0) event.respondWith(redOGuardado(req, path, 3000));
});
`;
}
