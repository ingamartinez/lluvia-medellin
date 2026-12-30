# lluvia-medellin

**Objetivo:** tener una vista tipo SIATA de la lluvia en el Valle de Aburrá —dónde está lloviendo *ahora* y hacia dónde se mueve— que funcione incluso cuando el portal de SIATA está caído o con datos congelados.

Este README es un **documento de handoff**: contiene la investigación ya hecha, con evidencia verificable, para que otro agente pueda implementar sin repetir el descubrimiento.

- **Estado:** investigación corregida + primera versión implementada (Next.js).
- **Investigado:** 2026-11-09 (UTC 23:41 / local 18:41 -05). **Corregido** el mismo día, 23:50 UTC, tras ingeniería inversa del visor con captura HAR.
- **Alcance del descubrimiento:** sondeo HTTP de endpoints públicos + lectura del JS del visor + captura de tráfico XHR del visor en un navegador headless.

---

## 0. Corrección crítica (leer antes que nada)

La primera pasada de investigación de este documento llegó a la conclusión de que «SIATA se queda sirviendo datos viejos». **Esa conclusión es incorrecta para el radar.**

Se estaba midiendo el archivo equivocado:

| Archivo | Estado real |
|---|---|
| `CalidadAire/Imagen_Radar/Radar.webp` | Congelado desde jun-2026. **No es el radar del visor.** |
| `newpage/widget-animacion_radar-getRadarImages1.php` → PNGs | **Fresco, cada ~5 min.** Verificado `Last-Modified` a 2 min del request. |

Consecuencias que invalidan partes de este documento:

1. **SIATA es la mejor fuente, no un fallback roto.** El radar del visor entrega frames reales con cadencia de ~5 min.
2. **RainViewer queda descartado.** Su tier gratuito topa en **z7 global** (verificado también en Madrid y Miami: devuelve el placeholder «Zoom Level Not Supported» desde z8). A z7 un tile cubre ~310 km: inútil para barrios del Aburrá. Además `satellite.infrared` y `radar.nowcast` vienen **vacíos**, así que el fallback que asumía §4 no existe.
3. La regla de diseño «validar frescura» sigue siendo válida y **es el eje de la implementación**: se valida contra el timestamp de los frames, no contra el código HTTP.

### 0.1 Endpoint real del radar (el «pendiente» de §2, ya resuelto)

```
GET https://siata.gov.co/newpage/widget-animacion_radar-getRadarImages1.php
    ?elevation={05|10|20|40|CMP}&date={unix_seg}&interval={1|3|6|12|24}&nowcasting=false
```

```json
{"nameImages": ["../data/radar/05/20261109/202611092342.png", ...],
 "nameDates":  [1794267720000, ...]}
```

- Resolver `../data/` → `https://siata.gov.co/data/`
- PNG 1029×974 (elev. 05) / 515×496 (elev. 10), RGBA con transparencia.
- `nameImages: null` cuando no hay datos para esa elevación.
- No publica CORS → **debe consultarse desde el servidor**.

### 0.2 Bounds por elevación

De `getBounds()` en `widget-animacion_radar-behavior.js`:

| Elevación | Bounds |
|---|---|
| `05` | (4.2, -77.67) … (8.3, -73.34) |
| `10` / `20` / `40` | (5.1, -76.6) … (7.3, -74.3) |
| `CMP` | (-0.7, -84.5) … (15.3, -68.5) |

El visor oficial pinta estos PNG con `ProjectedOverlay.js`, que **estira la imagen sobre el bbox** en el espacio de proyección del mapa. Es exactamente lo que hace `L.imageOverlay` de Leaflet en Mercator, así que ambos enfoques son equivalentes. Resolución nativa ≈ 400–475 m/px: no hay detalle de barrio por debajo de eso.

### 0.3 Otros endpoints descubiertos

- `widget-animacion_radar-getImagesGOES2.php?date=&interval=&banda={IR|WVa|WVb|WV}&region={Colombia|Tropical}` — GOES-16, proxy de precipitación IR. **Ver §0.4.**
- `widget-animacion_radar-getRadar-GOESImages2.php?elevation=&date=&interval=`
- `widget-animacion_humedad-getImagesHumedad_fechaHora.php?date=&interval=&parameter=psat`
- `widget-animacion_Qsim-getImagesQsim.php`
- `kml/00_Radar/Ultimo_Barrido/AreaMetRadar_10_120_DBZH.png` → **404** (es lo que rompe el panel «Capas» del visor)
- `POST siata_nuevo/index.php/mapa/traer_widgets`

### 0.4 La «Composición» está rota; GOES-16 es la vista amplia

`elevation=CMP` devuelve `nameImages: null` para **todas** las fechas (probado hasta 2 días atrás), o sea que la composición nacional no se está generando — el mismo fallo que el 404 del panel «Capas». No es un problema de parámetros.

El reemplazo correcto para la vista de país es el **satélite GOES-16 (IR, proxy de precipitación)**:

```
GET widget-animacion_radar-getImagesGOES2.php?date={unix}&interval={1..24}&banda=IR&region=Colombia
→ {"nameImages": ["../GOES_Operacional/Colombia/IR/202611/kml_202611100650.png", ...], "nameDates": [...]}
```

- Resolver `../GOES_Operacional/` → `https://siata.gov.co/GOES_Operacional/`
- **Bounds** (`GOES_overlay_bounds`): `(-5, -80)` a `(14, -65)`
- Cadencia **10 min** (no 5). Imagen 817×1037 RGBA, ~178 KB.
- Se verificó `region=Colombia` y `banda=IR` únicamente. `Tropical` y las bandas `WVa/WVb/WV` existen pero **no se validaron** (bounds y escala de color desconocidos), así que no se ofrecen en la UI.
- El pipeline de GOES de SIATA va **~20 min atrasado** en la práctica, por eso usa umbrales de frescura propios (20/45 min) y no los del radar (15/45).

Ojo: una imagen IR **no es reflectividad**. Los tonos fríos marcan nubes altas, no mm/h. En la UI, al elegir Satélite se ocultan la leyenda de dBZ y el resumen del radar, y se muestra una nota explicando qué se está viendo.

---

## 1. Problema

El usuario usa `https://siata.gov.co/siata_nuevo/` porque, cuando funciona, muestra el radar de precipitación del valle en tiempo real y permite ver hacia dónde se desplaza la lluvia. En la práctica el sitio casi nunca está operativo. Se necesita una alternativa equivalente.

## 2. Hallazgos sobre SIATA (verificados el 2026-11-09)

| Recurso | Resultado observado |
|---|---|
| `GET https://siata.gov.co/siata_nuevo/` | `200`, `text/html`, 255.854 bytes. El sitio **sí responde** |
| `GET https://www.siata.gov.co/` | `301` |
| `GET https://siata.gov.co/` | `301` |
| `GET https://siata.gov.co/CalidadAire/Imagen_Radar/Radar.webp` | `200`, `image/webp`, 19.424 bytes, **`Last-Modified: Fri, 05 Jun 2026 21:54:02 GMT`** |
| `GET https://siata.gov.co/EntregaData1/Datos_SIATA_Aire_AQ_pm25_Last.json` | `200`, `application/json`, 317.720 bytes, formato tipo OpenAQ (`measurements[]`, `value: -9999` para faltantes) |
| `GET https://siata.gov.co/EntregaData1/Datos_SIATA_Meteo_Meteo_Ultimo.json` | `404` (nombre inventado, **no** existe) |
| `GET https://siata.gov.co/COMPLEX/Website/Documentation/API_reference/API_Reference.html` | `200`, pero documenta la **librería Python interna** `turbulence` (clases `Sensor`, `Graph`), **no** una API HTTP |

**Conclusión clave (corregida):** el sitio se cae, pero el **radar del visor sí está fresco** (~5 min). El archivo `Radar.webp` que se usó en la primera pasada está congelado y no representa al radar operativo. Ver §0.

La lección de diseño se mantiene: **cualquier integración debe validar frescura** por timestamp del dato, no por código HTTP. Este es el defecto que la implementación corrige explícitamente.

### Endpoints de SIATA útiles
- `https://siata.gov.co/EntregaData1/*.json` — datos de estaciones / calidad del aire. **Sin API key.** Es lo más estable de facto, aunque no está documentado oficialmente.
- `https://siata.gov.co/CalidadAire/Imagen_Radar/Radar.webp` — imagen estática del último barrido de radar. Barata de pollear, hoy inservible por el congelamiento.
- `https://siata.gov.co/siata_nuevo/trazar.php` — backend del visor (única ruta de datos encontrada en el JS del mapa). Parámetros no documentados.
- `https://siata.gov.co/siata_nuevo/application/assets/js/siata_nuevo/mapa_utils.js` — el JS del visor; ahí aparecen las URLs de capas.
- `https://datosabiertos.metropol.gov.co/` — histórico SIATA en CSV/ZIP. Sirve para análisis, **no** para tiempo real.
- `https://siata.gov.co/IDEAM/` — listado de ZIPs mensuales de calidad del aire validada.
- Contacto para datos: `solicitud.datos@siata.gov.co`.

> **Resuelto:** el endpoint JSON del radar es `widget-animacion_radar-getRadarImages1.php`. Ver §0.1. El `trazar.php` que se menciona arriba no es la ruta de datos del radar.

## 3. Alternativas evaluadas

| Fuente | Qué aporta | Endpoint / acceso | Estado |
|---|---|---|---|
| **RainViewer** | ~~Mosaico de radar + satélite IR global~~ | `https://api.rainviewer.com/public/weather-maps.json` | **DESCARTADO**: free tier topa en z7 (~310 km/tile) y `satellite.infrared` viene vacío. Ver §0. |
| **Blitzortung / LightningMaps** | Rayos en tiempo real, cobertura global, muy buena en Antioquia. Mejor que el radar para *tormentas* | mapa público / feed MQTT | Cobertura conocida, **no probado aquí** |
| **GOES-16 (NASA GIBS, AWS Open Data)** | Imagen cada 10 min, gratis, sin key. Bueno para convección a escala de valle | GIBS WMTS / bucket S3 `noaa-goes16` | **No probado aquí** |
| **Open-Meteo** | `minutely_15` + `hourly` precipitación, `past_days`, sin key, muy estable | `https://api.open-meteo.com/v1/forecast?latitude=6.2442&longitude=-75.5812&minutely_15=precipitation&timezone=America/Bogota` | **Verificado `200`** |
| **Windy** | Radar + satélite + acumulados en una UI; opción "cero código" | embed público | **No probado aquí** |
| **Estaciones ciudadanas** | Pluviómetros reales en Medellín (Poblado, Envigado, Laureles) | Wunderground PWS API / mapas Ecowitt y Ambient Weather | **No probado aquí** (WU requiere key) |
| **X/Twitter `@siatamedellin`** | Avisos oficiales cuando el portal se cae | API de X o scraping | Fallback de **alertas**, no de datos |

**Advertencia de cobertura:** los mosaicos de radar de RainViewer son irregulares en Suramérica; si la capa `radar` sale vacía sobre el Aburrá, usar `satellite.infrared`, que **sí** es global y en el trópico se comporta casi igual para seguir células convectivas. Verificar con un tile real antes de asumir cobertura.

## 4. Arquitectura propuesta

```
                 ┌──────────────────────────────────────────┐
   cada 10 min   │  ingesta                                  │
   ─────────────►│  · RainViewer (radar / satélite IR)       │
                 │  · GOES-16 (convección)                   │──┐
                 │  · Open-Meteo (nowcast por punto)         │  │
                 │  · SIATA EntregaData1 (verdad de terreno) │  │
                 └──────────────────────────────────────────┘  │
                                                                ▼
                 ┌──────────────────────────────────────────┐
   tiempo real   │  Blitzortung (rayos)                      │
   ─────────────►│                                           │
                 └──────────────────────────────────────────┘
                                                                │
                                                                ▼
                 ┌──────────────────────────────────────────┐
                 │  mapa único (HTML + Leaflet)              │
                 │  · animación temporal                     │
                 │  · barrios del valle                      │
                 │  · banner de frescura: "dato de hace X"   │
                 └──────────────────────────────────────────┘
```

Reglas de diseño que salen directamente de los hallazgos:
1. **Nunca mostrar un dato sin su edad.** Si la fuente tiene más de N minutos, marcar como degradado o descartar. (SIATA falla exactamente aquí con `Radar.webp`.)
2. **Degradación por capas:** si el radar no trae frames, se declara «sin datos» en vez de mostrar la última imagen buena como si fuera actual.
3. **Sin API keys en el camino crítico.** El endpoint de SIATA es keyless (y por eso debe consultarse desde el servidor, no publica CORS).
4. **Respetar atribución** de cada fuente en el mapa (SIATA, Esri, OpenStreetMap).

### 4.1 Lo que se implementó

En vez de agregar capas de terceros, la v1 se apoya en la única fuente que entrega el valle con detalle real: el barrido de SIATA.

```
  navegador                        servidor Next.js                 SIATA
  ─────────                        ───────────────                 ─────
  /              ────────►  page (client component)
  /api/radar?elevation&interval ─► lib/siata.ts ──► getRadarImages1.php
                                     │  caché 45 s en proceso
                                     └─ valida frescura (timestamp de frames)
  /api/frame?u=<ruta>       ─────►  proxy PNG ──────► /data/radar/...png
                                     └─ allowlist de ruta (anti-SSRF)
```

- **Frescura:** `ok` ≤ 15 min · `degraded` ≤ 45 min · `stale` > 45 min · `unavailable` sin frames. En `stale` el mapa baja el overlay a 25 % y muestra un aviso rojo.
- **Animación:** los frames de la ventana pedida (1–24 h) con play/pausa y timeline.
- **Encuadre por producto:** z9 para los barridos del valle, z6 para la composición nacional. No se permite más zoom del que la fuente resuelve.

## 5. Backlog

Hecho en la v1:

- [x] API server-side del radar con validación de frescura y caché de 45 s.
- [x] Mapa Leaflet centrado en el Aburrá con overlay del barrido + animación de frames.
- [x] Banner de frescura y estados degradados.
- [x] Descubrimiento del endpoint JSON del radar de SIATA (era el pendiente de §2).
- [x] Leyenda de reflectividad dBZ (colores muestreados de los PNG reales; valores aproximados).
- [x] Resumen textual en español con corroboración entre barridos.
- [x] Vista amplia con satélite GOES-16 IR (reemplaza a la «Composición», que SIATA dejó de generar).

Pendiente:

- [ ] **Leyenda de reflectividad**: ~~el visor oficial tiene la escala de colores~~ → hecho, pero con una salvedad: la rampa de color es la real de SIATA (azul→cian→verde→amarillo→naranja→rojo, validada sobre 14 frames), mientras los valores en dBZ son **aproximados**, porque SIATA no publica sus umbrales.
- [ ] Cruzar con estaciones en tierra de `EntregaData1/*.json` como verdad de terreno.
- [ ] Rayos de Blitzortung (útil para tormentas; no probado).
- [ ] Nowcast por punto con Open-Meteo `minutely_15` («próximos 60 min»).
- [ ] Capa de barrios/comunas del Valle de Aburrá (datos abiertos de Medellín / AMVA).
- [ ] Resaltar la celda sobre el barrio del usuario y umbrales de alerta.
- [ ] Histórico: `datosabiertos.metropol.gov.co` para acumulados y climatología.
- [ ] **Verificar términos de uso** de SIATA para un despliegue público (hoy es consumo personal).

## 6. Cómo reproducir la evidencia

```bash
# radar operativo: lista de frames (fresco, cada ~5 min)
curl -sS "https://siata.gov.co/newpage/widget-animacion_radar-getRadarImages1.php?elevation=05&date=$(date +%s)&interval=1&nowcasting=false"

# frame concreto: comprobar Last-Modified (debe ser de minutos, no de meses)
curl -sSI https://siata.gov.co/data/radar/05/20261109/202611092342.png | \
  grep -iE '^HTTP|content-type|content-length|last-modified'

# el archivo congelado que engañó a la primera pasada (NO es el radar del visor)
curl -sSI https://siata.gov.co/CalidadAire/Imagen_Radar/Radar.webp | grep -i last-modified

# RainViewer: comprobar el tope de zoom (devuelve placeholder > z7)
curl -sS https://api.rainviewer.com/public/weather-maps.json | head -c 200

# JSON de calidad del aire (existe, 200)
curl -sS https://siata.gov.co/EntregaData1/Datos_SIATA_Aire_AQ_pm25_Last.json | head -c 300
```

## 7. Qué NO está resuelto

- **Artefacto de haz bloqueado en el barrido de 0.5°.** Hay un radial pintado con los colores de la rampa que sale del centro del radar hacia el sur y aparece en ~23 % de los frames (intermitente, azimut ~84°). Se midió y **no se puede discriminar por forma, ancho de componente ni dispersión azimutal** (los frames con lluvia real dan valores iguales o más extremos). El discriminador que sí funciona es la **corroboración entre barridos**: en el frame 22:46 el 0.5° tenía 2692 px de eco y el 1° solo 13 px, con **0 % de solapamiento geográfico**.
  Consecuencia práctica: el mapa **sí muestra el artefacto** (no se altera la imagen de SIATA), pero el resumen lo detecta y se niega a reportar lluvia: «Eco no corroborado por el barrido de 1° (posible artefacto del radar)». Un filtro de píxeles sobre la imagen mostrada quedaría pendiente y es discutible (implicaría modificar el dato original).
- No se comparó píxel a píxel contra el visor oficial; la equivalencia se argumenta por el mecanismo (`ProjectedOverlay` estira el bbox, igual que `L.imageOverlay`), no por diff visual.
- No se probaron GIBS, Blitzortung, Windy ni redes de estaciones ciudadanas.
- La fuente resuelve ~400 m/px: **no es una vista de barrio**. Prometer detalle intra-barrio con este producto sería falso.
- Sin verificación de términos de uso de SIATA más allá del uso personal.
- No hay tests automatizados: el proyecto no tiene runner ni script `test`. La verificación fue manual (API, build, render, caminos degradados, medición del artefacto con scripts ad-hoc).

---

## 8. Cómo correr

```bash
npm install
npm run dev        # http://localhost:3000
npm run build      # build de producción
```

Rutas:

| Ruta | Qué hace |
|---|---|
| `/` | Mapa + animación (selector de fuente Radar / Satélite) |
| `/api/radar?elevation=05&interval=3` | JSON del radar con estado de frescura |
| `/api/frame?u=radar/05/.../....png` | Proxy del PNG de radar (allowlist estricta) |
| `/api/goes?interval=3` | JSON del satélite GOES-16 IR (Colombia); si SIATA falla congela, cae automáticamente a NOAA GOES-19 (GIBS). `?provider=noaa` fuerza el respaldo |
| `/api/goes-frame?u=GOES_Operacional/...` | Proxy del PNG de GOES (allowlist estricta) |
| `/api/goes-noaa-frame?t=YYYY-MM-DDTHH:MM:SSZ` | Proxy del PNG del respaldo NOAA GOES-19 (GIBS WMS, bbox fijo) |
| `/api/pluvio` | Red pluviométrica SIATA (229 estaciones, acumulados 5 min–30 días, frescura validada) |

---

## Fuentes consultadas

- SIATA — tutoriales/descargas: `https://siata.gov.co/sitio_web/index.php/tutoriales`
- SIATA — documentación de radar: `https://www.siata.gov.co/meteorologia/Analisis_precipitacion/radar/`
- Reporte de OpenAQ sobre la API de aire de SIATA: `https://github.com/openaq/openaq-fetch/issues/540`
- Datos abiertos AMVA: `https://datosabiertos.metropol.gov.co/`
- MEData (Alcaldía de Medellín): `https://www.medellin.gov.co/es/transparencia/medata/`
- RainViewer API: `https://www.rainviewer.com/api.html`
- Open-Meteo API: `https://open-meteo.com/en/docs`

---

## 9. Fuentes adicionales investigadas (2026-12-29)

### 9.1 Fallback de elevación implementado

- `fetchRadarSnapshot` prueba primero la elevación pedida y, si SIATA devuelve
  `nameImages: null`, cae a la primera de `RADAR_ELEVATIONS` con frames. Devuelve
  `requestedElevation`, `fallbackFrom` y `availableElevations`; `/api/radar?strict=1`
  desactiva el fallback (lo usa la corroboración entre barridos para no comparar
  un barrido consigo mismo). La UI sincroniza el selector, oculta elevaciones sin
  frames y muestra «0.5° sin datos» cuando aplica.
- Evidencia (22:50 local): elevaciones `05`, `20`, `40` y `CMP` devolvían `null`
  para ventanas 1/3/24 h; solo `10` (1°) traía frames (cada ~5 min).

### 9.2 SIATA — redes en tierra (`capa_service`)

Endpoint interno verificado (POST, sin API key, server-side):

```
POST https://siata.gov.co/siata_nuevo/index.php/capa_service/consultar_capa_carga
Content-Type: application/x-www-form-urlencoded
id_capa=C_00000000000000000000210
```

Responde JSON con `feature_vector` (geometría + atributos). Capas relevantes:

| ID de capa | Nombre | Features | Estado / datos |
|---|---|---|---|
| `C_00000000000000000000210` | Pluviométrica | 229 | Fresca (22:50). `D_5_m`, `D_30_m`, `D_1_H`, `D_3_H`, `D_24_H`, `D_72_H`, `D_30_D` + municipio/vereda + GIFs de serie. ~4.3 MB |
| `C_00000000000000000000212` | Meteorológica | 47 | Fresca (22:54). Solo metadata y URLs de gráficos GIF (T/H/viento/PR/P); sin valores numéricos en el JSON |
| `C_00000000000000000000211` | Nivel | 167 | Fresca (22:00). Nivel en metros con 5 m/30 m/1 h/3 h/24 h |
| `C_00000000000000000000297` | Red pluviométrica EPM | 16 | Congelada desde 2018-05-06 |
| `C_00000000000000000000213` | Humedad del Suelo | 5 | Congelada (2026-03-30) |
| `C_00000000000000000000602` | ICA PM2.5 POECA | 20 | Fresca (22:52), no es lluvia |
| `C_00000000000000000000675` | Estaciones CORNARE | 136 | Solo HTML/metadata |
| `C_00000000000000000000904` | Micro Rain Radar | 1 | Solo metadata del sensor |
| `C_00000000000000000000219` | Perfilador de Vientos | 1 | Solo metadata del sensor |

Caveat de los pluviómetros: a las 22:50, las estaciones de La Estrella reportaban
0.25–1.78 mm en 3 h (máx. 1.78 mm, código 481) y 0–1.78 mm en 24 h. El radar mostró
entre 20:01 y 20:38 eco fuerte sobre La Estrella. La discrepancia (lluvia fuerte
reportada vs. acumulado bajo) sugiere revisar calibración/unidades o el significado
exacto de `D_3_H` antes de usar la red como verdad absoluta. Las series temporales
solo están como GIF (no hay JSON de la serie).

WRF de SIATA (`getRunsWRF1.php`): lista runs hasta 2026-12-28 12:00Z, pero
`getParametersWRF1.php` devuelve `[]` y `getImagesWRF1.php` devuelve `nameImages:
null` para todos los parámetros probados. No está operativo hoy.

### 9.3 Otros servicios verificados

- **NOAA GOES-19** (es el GOES-East operativo; las URLs de GOES16 redirigen a
  GOES19).
  - JPEG listo para usar, banda 13, sector Caribe (cubre Colombia/Medellín, banda
    inferior de la imagen):
    `https://cdn.star.nesdis.noaa.gov/GOES19/ABI/SECTOR/car/13/1000x1000.jpg`
    → `200 image/jpeg` ~416 KB, 1000×1000, `Last-Modified` 03:51Z (~7 min),
    cadencia 10 min, sin key. `1800x1800.jpg` da 404.
  - AWS Open Data `s3://noaa-goes19` (público, sin key): `ABI-L2-CMIPF/...` (80
    archivos en la hora 03) y `GLM-L2-LCFA/...` (166 archivos, rayos GLM). Son
    NetCDF; el bucket `noaa-goes16` está vacío para la fecha actual.
- **NASA GIBS WMTS**: `WMTSCapabilities.xml` 200, incluye
  `GOES-East_ABI_Band13_Clean_Infrared` con timestamps 2026-12-29, pero su grilla
  estándar (`GoogleMapsCompatible_Level7`) es de baja resolución para el valle;
  menos útil que SIATA o NOAA STAR.
- **IDEAM**: red nacional de 4 radares documentada; datos Level II en AWS Open
  Data (`s3://s3-radaresideam`, histórico/con ~1 día de retraso) e imagen compuesta
  nacional PNG cada 5 min en datos.gov.co (`uxcq-3pq7`, retención 5 días; API
  Socrata responde). El portal `pronosticosyalertas.gov.co/archivos-radar` dio
  timeout desde esta red. No es una fuente de tiempo real inmediato comparable a
  SIATA.
- **Open-Meteo**: responde 200, pero su `minutely_15` para La Estrella del
  2026-12-29 20:00–20:45 dio **0.0 mm** (no capturó la lluvia fuerte que sí mostró
  el radar). Sirve para pronóstico/nowcast futuro, no como verdad de terreno.
- **RainViewer**: sigue en z7 (sin cambios; descartado).

### 9.4 Prioridad sugerida

1. Capa de pluviómetros SIATA como verdad en tierra (con el caveat de calibración).
2. NOAA GOES-19 / STAR como respaldo independiente de SIATA.
3. Capa de niveles SIATA para seguimiento de crecientes.
4. GLM (GOES-19) para rayos.
5. Open-Meteo solo como pronóstico «próximas horas».

