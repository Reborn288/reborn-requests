# reborn-requests

Web de peticiones de películas y series para los colaboradores de reborn.
Va aparte del coordinador y no comparte código con él. Lo que toma de Reborn:
si se configura `REBORN_API_BASE`, su API Newznab pública (con clave de API
propia) para marcar lo que ya tiene y no dejar pedirlo;
y una copia de los workers (id, nick y hash del token) para que los
subidores entren con su token de Reborn desde la app. Se despliega aparte (pensada para
`https://peticiones.reborn.dns.army`; también responde en el antiguo
`https://reborn-peticiones.duckdns.org`).

- **Cualquiera** (`/`), sin cuenta: busca en TMDB o pega el enlace de TMDB,
  pide una película, una serie completa o una temporada (con un apodo
  opcional) y vota lo que ya han pedido otros.
- **Colaboradores**: en la misma página entran con un token propio de esta
  web (`rq_…`) y cogen («En curso»), rechazan o marcan como hechas las peticiones, con
  una nota opcional. Queda a la vista quién lo decidió.
- **Subidores**: desde la app de Reborn, con el token de su worker (solo los
  que tienen nick). Ven las peticiones, se quedan una («En curso», nadie más
  la puede tocar salvo el admin), la sueltan (vuelve a «Pendiente») o la dan por hecha. Al terminar
  una subida la app lo avisa (`POST /api/uploads`): la película o los
  episodios exactos se cierran; una temporada o serie, solo cuando Reborn
  la tiene completa, y si no pasa a «En curso» de quien subió.
- **Por título**: la lista muestra una tarjeta por película o serie (no una
  por temporada o capítulo). Al abrirla se ve la ficha de TMDB (sinopsis,
  géneros, nota, duración, enlaces a TMDB e IMDb; se guarda 7 días) y, en las
  series, cada temporada con sus capítulos pedidos y su nombre. Colaboradores
  y subidores marcan uno, varios o una temporada entera y cambian su estado a
  la vez (`POST /api/requests/status`); el resto sigue como estaba.
- **Lo que falta de un catálogo** (p. ej. Moria) se mantiene con
  `node src/sync.ts DATA_DIR/requests.db Moria FALTAN.json [--dry-run]`: una
  petición por película o capítulo; lo nuevo entra como pendiente sin votos,
  las temporadas o series importadas antes se convierten en sus capítulos
  (conservando quién las tenía) y lo que ya no falta se cierra. Lo pedido en
  la web no se toca.
- **Reportes** (pestaña «Reportes», `/#reportes`): para lo que falla. Cualquiera
  busca en el **catálogo de Reborn** (su API Newznab, `t=search`) y elige la
  versión exacta (película, capítulo o pack de temporada); la web toma de su
  propia búsqueda el título, la temporada, el capítulo y el nombre de la
  versión, no del navegador. Después elige el motivo (no descarga o está
  incompleto, contenido equivocado, anuncio de AllDebrid, audio o idioma,
  subtítulos, mala calidad o archivo corrupto, otro) y cuenta qué pasa. La
  misma versión y motivo suma «a mí también» al reporte activo en vez de crear
  otro («Otro» siempre es uno nuevo). Lo que no está en el catálogo, o no es de
  un título, se reporta **sin título**, con un asunto opcional y la
  descripción obligatoria. Colaboradores y subidores (también desde la app) lo
  pasan a «En revisión» (es suyo hasta que lo suelten), «Resuelto» o
  «Descartado», con una respuesta opcional que queda a la vista.
  API: `GET /api/catalog?q=`, `GET/POST /api/reports`,
  `POST /api/reports/:id/vote`, `POST /api/reports/:id/status`.
- **Administración** (`/admin`): con la contraseña de `ADMIN_PASSWORD`. Crea y
  revoca los tokens de los colaboradores y puede hacer lo mismo que ellos con
  las peticiones y los reportes, además de borrarlos.

Pedir algo no crea nada en el coordinador. Cada `SWEEP_MINUTES` la web
revisa las «En curso» contra Reborn y cierra las que ya tiene.

## Requisitos

Node.js 24 o posterior. No tiene dependencias de ejecución: usa `node:sqlite`
y el soporte de TypeScript integrado en Node. TypeScript solo se instala para
`npm run typecheck`.

```sh
npm install        # solo dependencias de desarrollo (typecheck)
npm test           # pruebas de extremo a extremo con un TMDB falso
ADMIN_PASSWORD=una-contraseña-larga npm start   # http://127.0.0.1:8090
```

## Configuración (variables de entorno)

| Variable | Por defecto | Para qué |
|---|---|---|
| `ADMIN_PASSWORD` / `ADMIN_PASSWORD_FILE` | — (obligatoria, 12+ caracteres) | acceso a `/admin` |
| `DATA_DIR` | `./data` | carpeta de la base `requests.db` |
| `BIND`, `PORT` | `127.0.0.1`, `8090` | dónde escucha |
| `TRUST_PROXY` | desactivado | `1` para usar `X-Forwarded-For` (solo detrás de tu propio proxy) |
| `TMDB_API_KEY` | vacía | activa la búsqueda por título y los títulos/portadas; sin ella se pide pegando el enlace de TMDB |
| `TMDB_LANGUAGE` | `es-ES` | idioma de los títulos |
| `REBORN_API_BASE` | vacía | URL de Reborn (p. ej. `https://coordinator.reborn.dns.army`): lo que ya tiene sale como «Ya en Reborn» y no se puede pedir. Solo se lee su API Newznab (`/api`); si no responde, se puede pedir igual |
| `REBORN_API_KEY` / `REBORN_API_KEY_FILE` | vacía | clave de esta web para la API de Reborn (se crea en el panel del coordinador, pestaña «API»; basta con «Buscar»). Sin ella Reborn rechaza todas las consultas. Se envía en la cabecera `X-Api-Key`. Las llamadas se reparten: 90 por minuto en total, 15 a la vez como mucho |
| `SWEEP_MINUTES` | `15` | cada cuánto se cierran las «En curso» que Reborn ya tiene (`0` = nunca) |

## Límites y seguridad

- Cada dirección puede hacer 10 peticiones o votos al día y 60 búsquedas por
  minuto (con caché de 10 min). Solo cuenta un voto por dirección, título y
  día. Hay un máximo de 2000 peticiones pendientes. Aparte, 10 reportes o
  «a mí también» al día por dirección y un máximo de 2000 reportes activos. Estos contadores viven
  solo en memoria: **no se guarda ninguna IP**.
- Los tokens son aleatorios de 256 bits; en la base solo se guarda su
  SHA-256 y se muestran una única vez al crearlos.
- La sesión de administración vive en memoria (12 h). No se usan cookies,
  así que no hay CSRF.
- Tras 10 intentos fallidos de token o contraseña, la dirección queda
  bloqueada 15 min (responde 429).
- La CSP es estricta (`script-src 'self'`) y todo el texto se pinta con
  `textContent`.
- Detrás de Caddy hay que poner `TRUST_PROXY=1` para que los límites se
  apliquen a la dirección real de cada visitante y no a la del proxy.

## Despliegue en la VPS (systemd + Caddy)

La unidad usa `/usr/local/bin/node` (Node 24; en la VPS, el binario oficial de
nodejs.org en `/opt/node`, comprobado con `SHASUMS256.txt`).

```sh
sudo useradd --system --home /var/lib/reborn-requests --create-home reborn-requests
sudo mkdir -p /opt/reborn-requests /etc/reborn-requests
sudo cp -r package.json src public /opt/reborn-requests/
sudo cp deploy/requests.env.example /etc/reborn-requests/requests.env   # edítalo
sudo chmod 600 /etc/reborn-requests/requests.env
sudo cp deploy/reborn-requests.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now reborn-requests
```

Subidores: copia de los workers del coordinador cada 5 min (lee su base
como su usuario y en solo lectura; necesita `sqlite3`):

```sh
sudo cp -r deploy /opt/reborn-requests/
sudo cp deploy/reborn-requests-workers.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now reborn-requests-workers.timer
```

Un worker nuevo, revocado o que cambia de nick se nota en ≤5 min. A la web
llega el token del worker (mismo servidor y mismo dueño); solo guarda su hash.

Añade `deploy/Caddyfile.snippet` al Caddyfile y recarga Caddy
(`sudo systemctl reload caddy`). El dominio de DuckDNS debe apuntar a la IP
de la VPS.

Copias de la base: `sqlite3 /var/lib/reborn-requests/requests.db "VACUUM INTO '/ruta/copia.db'"`.

Con Docker (p. ej. Dokploy) también vale el `Dockerfile`, con un volumen en
`/data` y las mismas variables.
