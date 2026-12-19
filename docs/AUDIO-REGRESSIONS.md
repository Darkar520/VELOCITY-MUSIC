# Trazabilidad de errores de audio (anti-regresión)

## A48 · Android 3.48.0: continuidad nativa con Media3

La reproducción deja `android.media.MediaPlayer` y pasa a un único `ExoPlayer` dentro de `PlaybackService` (`MediaSessionService`). La cola nativa admite 500 pistas, incluidas descargas, repetición y orden aleatorio. `MainActivity` usa `MediaController`; el canal `velocity-media-v2` añade `seq/ack`, adopción de pista y sincronización de posición. El servicio publica el estado nativo y no depende de temporizadores de WebView para avanzar.

Las fuentes remotas conservan la firma HMAC, los rangos de 512 KiB y la renovación `need-urls`. Las descargas llegan por partes al almacén privado, se validan con tamaño y SHA-256 y se renombran atómicamente. Un archivo local tiene prioridad. Los controles del sistema, la carátula y la notificación leen el mismo `MediaSession` que el reproductor.

Regresión de arranque encontrada en QA: `SessionToken` rechazaba `PlaybackService` porque el manifiesto no declaraba la acción `androidx.media3.session.MediaSessionService`. El controlador fallaba antes de crear el servicio y los `offline-put` directos expiraban sin acuse. La declaración explícita del `intent-filter` y su contrato en `test/android-release.test.js` impiden repetir ese fallo.

La revisión del puente añadió tres controles más: `BridgeOutbox` retiene comandos grandes y `offline-put` hasta que su transporte real está listo, sin adelantar comandos posteriores; `UrlRequests` libera la marca en timeout para permitir otra firma y el resolver nunca acepta una URL expirada; `RetryPolicy.NearEndAction` impide que un error en los últimos dos segundos salte con autoplay desactivado o ignore repeat-one. Doce regresiones JVM cubren estos casos y la preservación de uploads pendientes cuando llega `open`; fallaron primero en rojo por ausencia de implementación.

Controles automáticos: tests JVM de `StreamUrl`, `TrackQueue`, `RetryPolicy`, `OfflineStore`, `BridgeOutbox` y `UrlRequests`; suites JS `media3Audio`, `androidQueue`, `media3Integration`, `playbackSources`, `offlineErrorRecovery` y `useMediaSession`; build y verificación de firma del APK.

En el emulador API 33 se subieron dos WAV mediante `offline-put` con acuse y SHA-256, sin URL remota. En el binario QA definitivo, `web-report.json` registró QA Uno avanzando oculto a 2021 y 3039 ms, la transición a `qa-tone-2` con `hidden:true`, `playing:true` y posición 14 ms, y el fin natural de QA Dos a 4010 ms. `dumpsys media_session` confirmó QA Dos en estado de reproducción, posición 24 ms, búfer 4000 ms y cola de dos elementos con la actividad oculta. La notificación mostró QA Dos y los controles del sistema pausaron QA Uno a 3055 ms, lo reanudaron en la misma posición y avanzaron a QA Dos. Evidencias: `E:\Velocity-lab-media3\runtime-hidden` y `runtime-controls`. Esto valida el pipeline nativo y sus estados, no una medición acústica del altavoz.

La pantalla de bloqueo, suspensión real, foco frente a otras apps y One UI siguen requiriendo el Samsung físico; ningún test JVM, handshake WebMessage o emulador los certifica.

### Android 3.47.1 · Carátulas tardías con la interfaz suspendida

La versión anterior solo preparaba cuatro imágenes y descartaba los mensajes de portada recibidos después de que Android asumiera la cola. El servicio ahora acepta imágenes de la misma cola y pista. Si no hay imagen, espera 1,2 segundos y pide solo la portada actual a `/img`, con dos reintentos a los 3 y 6 segundos de cada fallo. Un cambio de pista invalida la respuesta pendiente. El modo manual sin conexión y los recursos locales no entregan una dirección de recuperación.

Prueba en un APK de QA con una sesión multimedia y la red local de pruebas en el puerto 43817.

1. Publicar título, artista e identificador sin JPEG. Añadir la imagen después y comprobar `ART`, `ALBUM_ART`, `DISPLAY_ICON`, el icono de la notificación y los tres controles. Verificar que cambia la descripción y se conserva la portada al adoptar el mismo identificador con otra generación.
2. Demorar una respuesta 1700 ms y cambiar de pista mientras está en curso. La pista nueva debe quedar sin la imagen anterior. Para otra pista devolver primero 503 y luego un JPEG válido. El avance de posición debe corresponder al tiempo transcurrido, con tolerancia de 250 ms cuando el sistema extrapola la posición.
3. Simular la sexta pista de una cola ya asumida por el servicio. Enviar primero una imagen con otra serie de reproducción, después una de otra pista y finalmente la correcta. Solo la última debe aparecer en la sesión activa.
4. Validar por separado la pantalla de bloqueo física con varias transiciones de streaming. Leer la sesión multimedia demuestra la entrega a Android, pero no permite confirmar por sí solo la presentación de One UI.

### Android 3.46.1 · Cola de streaming con la interfaz suspendida

El decodificador puede llegar al final mientras la interfaz deja de ejecutar callbacks. El servicio acepta una lista acotada de URL firmadas para el identificador de reproducción activo. Solo toma el control al avanzar en segundo plano y confirma con la interfaz la pista y posición al regresar. Una lista completa puede volver al inicio. Una lista parcial de 32 elementos o interrumpida por una descarga local termina al agotar las autorizaciones disponibles. Al pausar o perder el foco de audio se cancela el reintento pendiente.

Prueba reproducible en un teléfono con pantalla encendida, con el APK de QA y un servidor de prueba accesible por USB.

1. Servir cuatro WAV silenciosos de 110, 24, 22 y 100 segundos por HTTP. Usar identificadores distintos y ningún archivo descargado. Iniciar el primero y salir a Inicio. Mantener la actividad oculta durante los tres cambios.
2. Registrar por separado las peticiones al proxy, los eventos de WebView y la pista, posición y estado de la sesión de Android. Una petición de preparación por sí sola no demuestra que se reproduzca el audio. Exigir una nueva petición de audio y progreso de posición en cada pista.
3. Comparar con una compilación sin cola nativa y repetir con canciones reales para separar suspensión de la interfaz y errores del proveedor. Controlar por separado pausa, pérdida de foco, final tardío del recurso anterior, descarga local intercalada y reproducción automática deshabilitada.
4. Volver durante una pista y verificar el mismo identificador y posición sin otra apertura del flujo. Repetir la prueba de bloqueo de pantalla por separado. Los WAV por USB aíslan el cambio de pista y no miden calidad de Wi-Fi o datos móviles.

### Android · Fin de pista en streaming

Una configuración anterior sin el campo autoplay conserva la reproducción automática. El valor false explícito sigue deteniendo la cola. La confirmación ended nativa tiene prioridad. Si el reloj avanzó y queda inmóvil en los últimos 650 ms durante 3,5 s, el adaptador de Android cierra esa pista mediante el mismo evento. La ventana cubre el muestreo de 500 ms del reproductor. Pausa, salto, cambio de recurso y búsqueda cancelan la observación. El mecanismo excluye audios locales y pistas de menos de dos segundos. No se reanuda el audio desde el detector.

### Android 3.46.0 · Carátulas de la sesión

La notificación y MediaSession comparten una miniatura cuadrada de hasta 384 px y la paleta del reproductor. Al cambiar de pista se invalida la imagen anterior, incluso si coincide el título. La portada llega por el canal de metadatos y nunca inicia ni reanuda la reproducción. Probar una portada remota, una local sin red, un salto con carga pendiente y un archivo ausente. Revisar en el dispositivo la notificación y la sesión por separado. El sistema controla el color y la visibilidad al bloquear.

Documento vivo. **Antes de tocar reproducción en background**, lee esto y
actualiza la tabla si introduces un cambio.

## Comportamiento objetivo

| Escenario | Esperado |
|-----------|----------|
| Escuchar y **apagar pantalla** (Chrome) | Sigue la música si el SO no pausa; lock con play/pause/**prev/next** |
| Escuchar y **salir a inicio** | Idealmente sigue; si el SO corta, al volver reanuda |
| Abrir **vídeo Instagram/Facebook/YouTube** | Velocity **para**; el vídeo se oye **solo** (sin superposición) |
| Salir del vídeo / volver a Velocity | Reanuda **desde el segundo guardado** |
| Pausa manual del usuario | Se queda pausado; no auto-resume al volver |

## Historial de bugs (no reintroducir)

| ID | Síntoma | Causa raíz | Fix correcto | Anti-patrón |
|----|---------|------------|--------------|-------------|
| A1 | Chrome mata la sesión al cambiar de pista con pantalla off | `forceReacquire` / `load()` en background | Solo soft `play()` **si visible**; reacquire **solo visible** | `load()` o pause+load+play oculto |
| A2 | Notificación “playing” pero otra canción al sincronizar letras | (letras, no audio) lrclib fuzzy | Score artist/title | Tomar `arr[0]` de lrclib |
| A3 | Letra salta a otra canción al sync | Front reemplazaba plain por LRC ajeno | Overlap check | Blind replace |
| A4 | Tras vídeo, notificación cuenta segundos y al entrar rebobina | `playing=true` + no guardar posición | `yieldedFocus` + `interruptPosition` | Mantener playing sin ceder |
| A5 | Al salir de la app se queda **pausado** y hay que despausar a mano | Tratar todo pause-on-hide como yield y no reanudar al volver | Yield en hide + **tryResume al visible** | Soft-play en hide “por si acaso” |
| A6 | Pegado en el segundo N (playing sin avanzar) | Keep-alive creía `!paused` = OK; `restore` clavaba el ancla | Zombie check **solo visible** + restore **solo si rebobinó** | `restore` si `current≈saved` |
| A7 | **Superposición** música + vídeo IG/FB; vídeo muere ~2s | `play()` en background **tras ceder / recover** reclama el foco en Chrome | **Cero** `play()` oculto si `yieldedFocus`; yield al primer pause externo oculto. (Next en lock sin yield = A11, sí play) | Soft-recover / bucles de play ocultos **con yield** |
| A8 | Lock screen solo muestra pause (sin prev/next) al inicio | Media Session incompleta / handlers tardíos | Re-bind handlers + `setPositionState` al `playing` | No registrar next/prev hasta pause |
| A9 | Chrome background “a veces sí a veces no” | Política inconsistente + pelea de foco | Política de `audioContinuity.js` + tests | Parches ad-hoc por browser |
| A10 | Seek vuelve al min 2; pistas nuevas arrancan a mitad; next en lock no suena | Ancla de yield se guardaba en play normal y se restauraba siempre; `playSync` bloqueaba todo play oculto | Ancla **solo al yield**, scoped a trackId; restore solo si `yieldedFocus`; soft-play oculto si **no** yielded (next lock) | `restore` en cada `onPlay`; `savePlaybackAnchor` continuo; noop en todo hide |
| A11 | Next en notificación/lock no cambia de canción | `playSyncStrategy` hacía `noop` si hidden aunque el usuario pidiera next | soft-play si `playing && !yieldedFocus` aunque hidden; handlers MS vía refs | Bloquear todo `play()` con `document.hidden` |
| A12 | Reabro la app: UI en 0:50 pausado, play reinicia a 0:00 | `resumeRef` se aplicaba una vez y se perdía al re-firmar URL; play no seek-eaba | `sessionResumeRef` {trackId,position}; apply en metadata/canplay/play/togglePlay | Borrar resume al primer metadata; no seek al play |
| A13 | Reabro: UI “sonando” sin audio; pause → loading infinito | URL firmada caducada → `error` → `handleAudioError` llama `play()` → `onPlay` fuerza `playing=true` | No restaurar URL stale; error sin auto-play si `!playingRef`; togglePlay re-firma; onPlay no promueve playing | Restaurar `track.url` caducado; recovery con play automático |
| A14 | Notificación "playing" pero silencio total en background (zombie) | `mediaSessionPlaybackState` mintió `'playing'` cuando el elemento estaba yielded/pausado + `scheduleBackgroundResume` + watchdog hacían play() oculto que resolvía pero Chrome descartaba la salida de audio | MS honesto (paused al yield), `isAudioPipelineDead` → `PIPELINE_DEAD` → yield con ancla; recovery solo en `DOC_VISIBLE` | `play()` oculto tras yield; watchdog que asume play()=audible; mentir al OS sobre playbackState |
| A15 | Música se pausa al bloquear pantalla o salir de la app (iOS Safari PWA / Android) | Race condition: `pause` del `<audio>` llega 200–500ms ANTES de que `visibilitychange` ponga `hidden=true`. `onPause` evaluaba `hidden` en ese instante → `false` → `EXTERNAL_PAUSE(hidden:false)` → `shouldYieldOnExternalPause` devuelve `false` → sin yield ni ancla de posición. `DOC_VISIBLE` posterior falla o arranca desde 0:00 | Diferir dispatch 300ms en `onPause` cuando `isDocumentVisible()===true`: re-evaluar `hidden` después de que `visibilitychange` llegue. `PIPELINE_DEAD` a 1500ms como segunda línea. | Evaluar `hidden` síncrono en `onPause`; asumir orden determinista entre `pause` y `visibilitychange` |
| A16 | Pista queda cargando indefinidamente o tarda mucho sin empezar | El proxy podía aceptar headers `200/206` y luego esperar el body sin límite: limpiaba el timeout tras recibir headers y usaba `pipe()` sin observar el primer byte ni errores/pausas posteriores. Además la ruta de producción extendía el deadline a 85 s. | Deadline de 10 s hasta el primer byte y por cada lectura; probar primer byte antes de responder headers, re-resolver una vez si falla, y usar `pipeline()` para propagar fallos al navegador. Quitar el override de 85 s. | Limpiar el timeout al recibir headers; `pipe()` sin límite de inactividad; reintentos largos sin una señal de error |
| A17 | Al terminar una pista, el siguiente play puede comportarse como pausa | `ENDED` limpiaba posiciones pero dejaba `intent='play'`; si App detenía autoplay o no había continuación, la UI y la máquina divergían. `togglePlay` podía interpretar el siguiente play como pausa. | `ENDED` deja intent en pausa y sincroniza UI/Media Session; `TRACK_SET` o `USER_PLAY` reactivan explícitamente. | Cambiar solo `setPlaying(false)` sin actualizar la máquina de audio |
| A18 | “ZEET NOISE” queda en `0:00` y no reproduce; el error parecía un 404 de pista ausente | En la primera prueba DevTools vio `206 application/vnd.apple.mpegurl` y `readyState=0`. Tras filtrar a HTTPS directo, una sesión limpia devolvió 404 a los 10.06 s porque `audioResolver` informó `degraded`; por separado, yt-dlp respondió que el video asociado (`ywdvEkWMdEA`) solo está disponible para miembros de Music Premium. La causa confirmada para ese ID es el acceso del proveedor, no una incompatibilidad HLS probada. | Mapear `degraded` a 503 (no 404), mantener el límite de inicio para evitar esperas indefinidas y mostrar el fallo como fuente no disponible. No eludir la restricción Premium. Para dar acceso a esa pista se requiere una fuente alternativa autorizada. | Considerar `206`, `canPlayType()`, la resolución de otra URL o el tiempo `0:00` como prueba de reproducción audible; atribuir a HLS el bloqueo Premium |
| A19 | Reproductor esperando sin fin o repitiendo errores genéricos | El timeout del caller no abortaba necesariamente el proceso yt-dlp; había una segunda cola de extracción sin límite de espera; el resolver descartaba la causa y la UI firmaba la URL sin comprobar la resolución | Cola y concurrencia de procesos acotadas; timeout cancela el proceso; log estructurado por causa; `/api/playback/prepare` resuelve antes de montar `<audio>` y devuelve código/mensaje; detener loading al fallar y permitir una sola re-resolución fresca si falla el stream. `/api/status` informa versión/runtime configurados, límites y carga por proceso; `playbackProbe: not_run` no afirma reproducción audible | Usar `Promise.race` sin abortar el proceso; disparar varios retries largos; tratar un timeout del diagnóstico como binario inexistente; afirmar que producción está verificada desde un entorno local |
| A20 | Pulsar otra vez la pista que suena la reinicia y no abre el reproductor | El controlador trataba toda selección como `TRACK_SET`: pausaba, borraba posición, sustituía cola y preparaba la misma fuente otra vez. Reproducido en navegador público móvil: Ventura Highway pasó de 3 s a 0 s | La selección de la pista activa abre el reproductor sin cortar audio ni resolución pendiente; una pista pausada con audio listo reanuda su posición. Pistas distintas, terminadas, fallidas y replay automático/explícito conservan su comportamiento. Tests: `usePlaybackController.test.jsx` | Saltarse la máquina para hacer play; bloquear reintentos de una pista fallida; convertir repeat/next en mera apertura del player |
| A21 | Canciones sin descargar fallan con 503 aunque yt-dlp está disponible y el modo es full | Cada intento tenía un sublímite de 5,5 s, pero el ejecutable de Windows tardaba 4–6 s solo en arrancar; una extracción directa válida tardó unos 9 s. La cascada mataba procesos válidos y repetía el coste hasta agotar 18 s | Dar a cada proceso el tiempo restante del MISMO deadline global; conservar cancelación y fallbacks tras errores explícitos. Dos tests de regresión fallan antes y pasan después. Evidencia y límites: `docs/audits/2026-10-17-playback.md`; sonda reproducible: `scripts/probe-playback.js` | Aumentar reintentos reiniciando ejecutables antes de que terminen; equiparar `--version` correcto o metadatos cargados con audio reproducible |
| A22 | El ID original devuelve Premium/autenticación y la búsqueda alternativa puede fallar aunque existan videos públicos coincidentes | Buscar con otro ejecutable tenía un límite de 5 s cercano al coste de arranque de Windows; dejaba poco tiempo para extraer el candidato. La consulta HTTP existente encontró candidatos en 0,6–0,8 s | Reutilizar `searchVideos` del cliente anónimo, con deadline de 2 s y cancelación HTTP por solicitud; comparar título y artistas como antes. La búsqueda alternativa comparte 5 s dentro del total de 18 s. No mutar el transporte compartido ni mezclar señales de distintos usuarios | Interpretar el rechazo de un ID como indisponibilidad de toda la canción; reiniciar procesos de búsqueda sin presupuesto compartido; aceptar un remix por coincidencia parcial |
| S2 | Streaming deja de avanzar alrededor de 56 s aunque la barra está visible | Prueba pública de Ventura Highway: caché Cloudflare HIT anunciaba `Content-Range: 0-fin` mientras el origen entregaba bloques de 512 KiB. El modo sin Range del proxy esperaba el final sobredimensionado del CDN y no avanzaba al siguiente bloque | Audio firmado privado/no-store/no-transform en origen y Worker; nueva clave de transporte para no reutilizar entradas viejas. Descarga completa valida cada rango, acota su body, cancela solo ese body y avanza desde el último byte realmente servido; cuerpos cortos fallan explícitamente. Tests: `streamProxy.test.js`, `cloudflare-router.test.js` | Dar por válida una respuesta 206 sin completar el body; usar el final anunciado por el CDN como cursor; cachear audio firmado como asset público; validar continuidad con solo 3 s |
| S1 | **Ninguna canción no descargada reproduce** (solo suenan los blob: descargados); a veces toast “Pista no disponible” | googlevideo sirve los URLs de `android_vr` (único cliente de yt-dlp que evita PO tokens) SOLO con rangos ACOTADOS ≤ ~1 MiB: `bytes=0-` (lo que envía el `<audio>`), rangos abiertos de seek y peticiones sin Range → **403**. El proxy reenviaba el Range “sin modificar” → 502 en TODA reproducción de streaming y descargas | `streamProxy.js` normaliza el Range hacia upstream: abiertos/grandes → chunk acotado de `RANGE_CHUNK_BYTES` (512 KiB, 206 honesto con Content-Range); sin Range → encadena chunks y responde 200 completo con Content-Length; reintentos con backoff solo para 403 a mitad de stream; el primer chunk falla rápido para que `forceRefresh` re-resuelva. Tests: `streamProxy.test.js` (planUpstreamRange/parseContentRange/chunk loop) | Reenviar el Range del cliente a googlevideo sin acotar; reintentar 403 en el primer chunk (retrasa el forceRefresh); dejar que el navegador reciba 502 |

## Runtime Windows y descargas completas (2026-10-17)

- A25: los cinco play diferidos y sus promesas podían reclamar foco después de
  yield; STREAM_READY y PLAYING tardíos también lo permitían. Un contexto nuevo
  por render perdía epoch/seek. Conservar el contexto, verificar política al
  ejecutar y completar, iniciar play síncrono y reintentar solo AbortError
  acotado. Una promesa vieja nunca pausa una fuente nueva.
- A26: el watchdog oculto clasificaba el elemento pausado de TRACK_SET como
  pipeline muerto mientras resolvía la próxima canción. Un currentTime nuevo
  menor que el de la pista anterior también heredaba el reloj de stall. Exigir
  src listo y reiniciar la observación por pista/fuente/retroceso antes de medir.
  No tocar audio sano en DOC_HIDDEN ni recuperar tras yield oculto.
- A27: Media Session descartaba portadas /img relativas producidas por el propio
  catálogo. Usar URL absoluta del proxy, metadata estable ante pause/play y
  renovación HMAC, MIME/dimensiones no inventados, fallback ante imagen fallida
  y liberar blobs de artwork al reemplazar/desmontar. Cada acción del SO se
  registra de forma independiente; seekforward/backward buscan segundos, no
  saltan de canción. Prueba del OS físico aún pendiente.
- A28: TRACK_SET/ensureStream y el caller duplicaban lectura de blob offline y
  montaje de fuente cacheada. Unificar en ensureStream; comprobar cancelación
  después de IndexedDB/red. Tres regresiones reproducen doble lectura, doble
  play de fuente cacheada y creación de blob después del desmontaje.
- A29: el efecto de sincronización de App volvía a hacer play sobre un elemento
  ya activo; focus podía inferir bloqueo desde una única muestra casi igual.
  selectPlaySync recibe el estado paused del elemento y evita esa repetición;
  solo una observación sostenida de la fuente actual acredita timeStuck. El
  watchdog conserva la recuperación explícita de un pipeline realmente parado.
- A30: WebM/Opus no es reproducible en todos los navegadores iPhone antiguos.
  Si canPlayType niega WebM y afirma AAC, negociar high/medium/low-aac en firma,
  caché y proxy. Seleccionar solo m4a HTTPS original dentro del tier; nunca
  convertir bytes ni caer de nuevo a WebM. Capacidad desconocida conserva el
  comportamiento anterior. La firma HMAC sigue ligada al perfil exacto.
- A31: applyMediaSrc asignaba src y React lo volvía a asignar declarativamente.
  La escritura repetida recargaba el elemento y obligaba a otro play. React deja
  de ser dueño del atributo; el adaptador escribe inmediatamente y la hidratación
  usa el mismo adaptador solo cuando el valor cambia. Regresión con dos escrituras
  antes y una después, más prueba real de navegador por generación.
- Consumo: Screen Wake Lock mantiene pantalla encendida y no asegura audio
  oculto; se elimina la solicitud automática. Los relojes visuales dejan de
  renderizarse ocultos, el reloj de letra se detiene cerrado/oculto y se evita
  polling de versión oculto. Menos operaciones no prueba menor temperatura:
  medir batería/temperatura en hardware antes de afirmar ese resultado.

- A23: el runtime oficial descomprimido reduce el arranque sin recortar el
  deadline. Verificar checksum y sonda antes de activarlo; actualizar el paquete
  completo y conservar la generación anterior. Tests: `ytdlp-windows-runtime.test.js`.
- A24: repetir pipeline sobre la misma respuesta acumula listeners por bloque.
  El destino por bloque debe preservar backpressure mediante write/drain,
  retirar solo sus propios listeners y no terminar la respuesta entre bloques.
  Probar también con HTTP real y compression(filter=false): un mock no detecta
  que ese middleware descarta callbacks de write. Tests: `streamProxy.test.js`.
- Evidencia de pistas nuevas y cadenas completas:
  [auditoría en frío](audits/2026-10-17-cold-playback.md).

## Política actual (código) — máquina de estados (2026-07-17)

- A32 (2026-10-18): al cambiar de una descarga válida, removeAttribute('src')
  seguido de src='' inicia una selección vacía. Brave emitió MediaError 4 con
  currentSrc todavía apuntando al blob anterior en 23/30 controles, aunque las
  30 cargas siguientes decodificaron. Eliminar esa asignación dio 0/30 errores
  con 30/30 decodificaciones. El manejador debe ignorar el atributo vacío,
  una fuente actual distinta y eventos sin MediaError vigente. Retirar la
  fuente antes de revocar su object URL; un fallo local real puede reabrir el
  mismo archivo una vez, sin red, borrados, invalidaciones ni saltos de cola.
- A33: IndexedDB decide la disponibilidad; el índice visual puede ir por
  detrás del worker o del arranque. Leer el blob antes de exigir título/artista
  para preparar una fuente remota. Una restauración inicial tardía no debe
  sobrescribir la selección del usuario: comprobar trackId, intención, epoch
  y fuente ya montada. Mantener el presupuesto de fallos entre avances de
  cola; reiniciarlo solo en selección explícita o reproducción sostenida.
- A34 (2026-10-18): next de Media Session pausaba la pista anterior, pero el
  evento nativo pause llegaba después de limpiar selfPauseRef. Oculto, el
  handler lo interpretaba como EXTERNAL_PAUSE de la pista nueva y guardaba
  currentTime de la anterior. STREAM_READY no reproducía por focus=yielded;
  DOC_VISIBLE podía restaurar ese ancla ajena. Aceptar eventos solo si la
  máquina tiene fuente ready, atributo src presente, metadata disponible y
  currentSrc coincide con el atributo; pause además exige elemento pausado.
  La máquina ignora EXTERNAL_PAUSE y DOC_HIDDEN con fuente none. No bloquear
  interrupciones reales sobre una fuente cargada ni hacer play tras yield.
  Control nativo antes/después y límites: audits/2026-10-18-notification-next.md.

- A35 (2026-10-18, 3.26): A34 protegía los eventos nativos, pero no el efecto
  de sincronización de React ni el watchdog. Un render atrasado podía volver a
  montar el src anterior, promover ready o revivir intent play. El watchdog
  aceptaba el reloj viejo aun con metadata pendiente/currentSrc distinto,
  emitía PIPELINE_DEAD y anclaba esa posición en la siguiente pista. Leer el
  store al ejecutar sync; STREAM_READY es el único montaje (incluida la
  hidratación offline); nunca inferir srcStatus/intent de props. Compartir
  validación de recurso cargado entre eventos, watchdog y visibilidad. Next/prev
  leen selección/cola actuales del store, sin esperar refs de efectos React.
  Seis regresiones fallan antes y pasan después; conservar cesión real a otras
  apps, pausa manual, reanudación de sesión y cero plays ocultos tras yield.
  Evidencia y límites: audits/2026-10-18-notification-next-recurrence.md.

- A36 (2026-10-20, validación física pendiente): incluso con firma remota
  precargada, ensureStream esperaba IndexedDB antes de emitir STREAM_READY.
  Una lectura suspendida dejaba la siguiente pista sin fuente. Usar la firma
  fresca en la misma tarea si hay conexión y la pista no figura descargada;
  conservar lectura local para descargas conocidas y ausencia de conexión.
  Regresión: IndexedDB pendiente indefinidamente impide el play antes del
  cambio; después monta la fuente preparada y reproduce sin esperar. Control:
  una descarga conocida conserva blob aunque exista firma remota. Esto prueba
  el camino de código, no demuestra continuidad física con pantalla bloqueada.

- A37 (2026-10-20): en la transición oculta, una lectura de IndexedDB sin
  resolver podía preceder la firma remota aún no preparada. Iniciar en primer
  plano la lectura del próximo blob; si sigue pendiente al terminar la pista,
  resolver la fuente remota en paralelo. Un blob ya leído conserva prioridad y
  una descarga conocida sigue usando bytes locales. La prueba valida el camino
  de transición, no sustituye la verificación física con pantalla bloqueada.

| Capa | Archivo | Rol |
|------|---------|-----|
| Predicados | `frontend/src/audioContinuity.js` | Reglas puras A7–A14 (incluye `isAudioPipelineDead`) |
| **Reduce** | `frontend/src/audio/audioMachine.js` | `reduce(state, event) → { state, effects }` |
| Effects | `frontend/src/audio/runAudioEffects.js` | Solo DOM/React/red (sin política) |
| Adapter | `App.jsx` | `dispatchAudio` + espejos; **no** ifs de yield/seek sueltos |

```text
evento → dispatchAudio → reduce → runAudioEffects
```

1. **Hide + sigue `!paused`** → no tocar (pantalla off / Media Session).
2. **Hide + pause externo** → `EXTERNAL_PAUSE` → focus `yielded` (sin soft-recover).
3. **`selectPlaySync`**: `noop` oculto solo si yielded; next lock sin yield → soft-play.
4. **Ancla (A10)**: solo en yield; limpia en `USER_SEEK` / `TRACK_SET`.
5. **Sesión (A12)**: `HYDRATE` + `USER_PLAY` / `STREAM_READY` seek a `sessionPosition`.
6. **URL (A13)**: no montar `playSrc` caducado; `PLAY_FAILED` sin intent → clearSrc, no play.
7. **Visible + intent play** → `DOC_VISIBLE` (seek ancla si yield, play).
8. **SW**: invalidar shell al cambiar audio (`velocity-vN`).
9. **Zombie (A14)**: `isAudioPipelineDead` (stall + buffer + readyState) en background → `PIPELINE_DEAD` → yield honesto; recovery solo en visible.

### Por qué Brave “iba bien” y Chrome no

Chrome reclama el audio focus al siguiente `HTMLMediaElement.play()` aunque la pestaña
esté en background. Un recover “suave” a 0–200 ms tras el pause del SO es suficiente
para matar el vídeo de Instagram y dejar solo Velocity. Brave cede mejor el foco;
el fix es no pelear en Chrome, no detectar el browser.

## Tests obligatorios

```bash
node --test test/audioContinuity.test.js test/audioPolicyMatrix.test.js test/audioMachine.test.js test/runAudioEffects.test.js
node --test
cd frontend && npm run build
```

| Archivo | Qué prueba |
|---------|------------|
| `audioContinuity.test.js` | Helpers A7–A13 |
| `audioPolicyMatrix.test.js` | Escenarios cruzados (no romper A al fix B) |
| `audioMachine.test.js` | Transiciones `reduce` |
| `runAudioEffects.test.js` | Runner sin política |
| `audioFormat.test.js` | Los formatos seleccionados para streaming son HTTPS directos, no manifiestos HLS/DASH |

## Checklist manual (Chrome Android primero)

- [ ] Play → apagar pantalla 30s → sigue (si el SO no corta) + lock con prev/next
- [ ] Play → ir a inicio 20s → audio o reanuda al volver
- [ ] Play → **Instagram/Facebook** vídeo con sonido → **solo** el vídeo (sin música encima, sin cortar el vídeo a los 2s)
- [ ] Salir del vídeo / volver a Velocity → reanuda en el mismo segundo
- [ ] Pausa manual → ir a IG → volver → **sigue pausado**
- [ ] Dejar canción a mitad → cerrar app del todo → reabrir → play → **sigue en el mismo segundo** (no 0:00)

## Al cambiar código de audio

1. Preferir cambiar **`audioMachine.js` / `audioContinuity.js`**, no ifs en App.
2. Actualiza esta tabla si aparece un bug nuevo (A14…).
3. Test unitario + fila en `audioPolicyMatrix.test.js` + transición en `audioMachine.test.js`.
4. **No** soft-recover en hide ni `play()` oculto con focus yielded.
5. SW bump (`velocity-vN`).
6. `node --test` + build + checklist Chrome.

## Matriz mental (no romper al “arreglar”)

| Quieres… | No toques… | Helper |
|----------|------------|--------|
| Parar superposición IG | next en lock, autoplay hide | `playSyncStrategy` + `yieldedFocus` |
| Next en notificación | yield a IG (no quitar `yieldedFocus` check) | A11 vs A7 |
| Seek libre / pista desde 0 | ancla de yield aplicada siempre | `canRestoreInterruptPosition` |
| Resume al reabrir app | ancla de yield / URL caducada | `shouldApplySessionResume` + `isStreamUrlFresh` |
| UI pausada al reabrir | auto-`play()` en `handleAudioError` | `playingRef` gate (A13) |

## A38 · Recuperación del foco en una PWA

Con foco transitorio (AUDIOFOCUS_LOSS_TRANSIENT), algunos sistemas reanudan el
elemento al recuperar el foco. Al ceder, se cancelan los intentos JS pendientes
sin repetir pause() sobre un elemento ya pausado. Solo un evento playing de la
fuente cargada actual, con intención de reproducir y elemento activo, confirma
esa reanudación. Una promesa JS anterior sigue invalidada por secuencia y época.

Con pérdida permanente (AUDIOFOCUS_LOSS), el navegador puede exigir volver a
Velocity o pulsar Play desde los auriculares. Se conserva la posición y se
renueva la fuente caducada. Si el navegador exige interacción se muestra
«Toca para continuar». A7 sigue prohibiendo play() oculto tras ceder el foco.
Los tests verifican el contrato del adaptador. El comportamiento de cada SO
y aplicación externa requiere la matriz física indicada arriba.

La actualización de la PWA es manual. La versión v109 se introdujo con el modo
offline para que las solicitudes del worker respeten la misma preferencia.

## A39 · Inicio rápido y continuación después de los primeros 512 KiB

Un HTTP 206 inicial en WEB_REMIX puede ir seguido de un 403 al pedir otra
posición. El primer bloque de 512 KiB duraba unos 27 s en una pista Opus
medida. La extracción lenta de la continuación llegó a exceder el plazo
del proxy antes de entregar el segundo bloque. Un acierto de caché posterior
podía ocultar el fallo. Un 200 de estado o una prueba del primer bloque
no certifican reproducción continua.

En 3.39 el modo automático usa el proxy firmado para YouTube. La ruta
directa sigue disponible en el modo experimental cuando coincide la IP.
Al preparar, se comprueba la continuidad y se resuelve en paralelo la fuente
del mismo vídeo y formato mediante el proceso persistente. Solo se conserva
un reemplazo si coinciden formato, longitud, versión y tipo de audio y si
responde el rango final. Una precarga antigua no pisa la fuente más reciente.

La preparación interactiva tiene un límite de 9 s en el origen y 10 s en el
cliente. Las descargas mantienen su propio plazo. Un error de transporte o
un bloqueo del reloj pide una fuente completa con `purpose=recovery` sin
volver a usar la respuesta parcial en caché. STREAM_READY restaura la posición
sin reclamar el foco si la pista cambió, el usuario pausó o cedió el audio.

Comprobar un ID sin preparar, rangos sucesivos hasta el final, una segunda
reproducción y una pista distinta. Medir el avance del reloj y bytes
decodificados durante más de un minuto. Probar tanto AAC como Opus.
La red y la disponibilidad del proveedor pueden impedir el inicio en 10 s.

Cuando la primera alternativa coincide con el formato pero falla la prueba
de rango, se renuevan los metadatos una sola vez dentro del mismo plazo.
El segundo bloque a partir del byte 524288 dispone de hasta 22 s mientras
suena el primero. La primera petición conserva su límite de 10 s.
Un rechazo repetido nunca se registra como continuación válida.

En 3.39.1 el extractor de la continuación dispone del tiempo restante del
segundo bloque descontando la cola y la comprobación final. El sublímite
previo de 12,5 s podía cancelar trabajo que aún cabía en ese plazo. Si la
respuesta está vacía se admite una única renovación dentro del mismo plazo.
Un formato distinto, una versión incompatible o una URL vencida se rechazan.
El inicio interactivo conserva sus límites de 9 y 10 s.

## A40 · Continuidad y arranque de la PWA sin red

Con reproducción automática activa, al recibir un fin válido se elige la
siguiente pista disponible en una sola vuelta a la cola. Si la radio tarda,
se vuelve al principio. Sin conexión solo cuentan las pistas descargadas.
Una única pista reproducible vuelve a cero. Con foco cedido, pausa explícita
o un evento de otra fuente, el reproductor no debe iniciar otra canción.

Comprobar en un perfil limpio de Brave tanto la primera apertura sin red
como las siguientes. Descargar dos canciones, esperar a que existan los dos
blobs completos y decodificar sus imágenes en IndexedDB y en la ruta de
carátulas del sistema. Activar el modo offline, cortar la red, recargar,
reproducir la primera y ocultar la pestaña. Observar el evento ended real,
la nueva identidad de la pista, el avance del reloj y los bytes decodificados
durante varias vueltas. Repetir online con otras canciones. Adelantar cerca
del final permite probar transiciones, pero no demuestra escucha completa.
Validar por separado con la pantalla físicamente bloqueada en el teléfono.
Control negativo adicional con una URL de módulo que devuelve HTML durante
la instalación. No debe sustituir la versión anterior en caché.

## A41 · Pérdida de red con descargas fuera de la cola

En Velocity 3.40.2 con Brave, al terminar una canción de una cola enteramente remota
con la pestaña oculta y sin red, el elemento quedó pausado aunque había
ocho descargas completas en el dispositivo.

Con reproducción automática activa, si ninguna pista de la cola se puede
reproducir sin red, preparar una descarga conocida e insertarla después
de la pista actual. Rotar las descargas usando un único puesto temporal.
Al volver la red, dejar terminar la pista local y continuar con la siguiente
de la cola original. Respetar las ediciones de la cola. No sustituir una
pista local ya en la cola ni cambiar el comportamiento de repetición.

Reproducir con ocho descargas de otro álbum, ocultar la pestaña y cortar
la conexión después de almacenar el final del audio. Verificar dos avances
locales y el regreso a la transmisión al reconectar. Repetir con reproducción
automática desactivada y comprobar que se detiene. Con pausa manual o foco
cedido no debe dispararse el avance.

Si el navegador informa error de red durante la pista (se observó en el
segundo 33,79), no se puede depender de recibir un evento de fin. Con
red perdida, intención de reproducir y foco propio, avanzar a una copia
local ante error del recurso remoto. Si el navegador queda esperando sin
datos, exigir un reloj inmóvil durante 4,5 s, sin pausa ni búsqueda activa.
Nunca interrumpir audio que todavía avanza desde el búfer. La desconexión
manual mantiene su política propia.

## A42 · Clave local con audio ilegible

Tras reiniciar Android 13, Brave mostraba ocho pistas descargadas. La lectura
de una clave devolvía UnknownError al deserializar el registro de IndexedDB.
En modo avión, al acabar la canción anterior, el título cambió pero el audio
quedó detenido en el recurso anterior sin atributo src.

Con tres copias locales A, B y C, hacer fallar dos lecturas consecutivas de B.
Con A en reproducción, comprobar que se excluye B de las copias disponibles
y se prepara C. Al terminar A en segundo plano, debe arrancar C sin editar
la cola original. Si la segunda lectura tiene éxito, debe sonar B y no se
debe solicitar ninguna reparación. Una pausa manual y el foco cedido
siguen impidiendo que una lectura tardía inicie la reproducción.

Reabrir sin red, verificar que B sigue pendiente, reconectar y comprobar
que se descarga solo B. El marcador se quita después de confirmar la
transacción de sustitución, o si la persona elimina la descarga. Conservar
el orden de los IDs guardados del álbum al reconstruirlo desde el catálogo
o desde el almacenamiento local. El orden de lectura no determina la pista
inicial.

### Cola en línea cuando la siguiente fuente falla antes de empezar

Con A, B y C remotas, finalizar A en segundo plano y devolver un error de
disponibilidad o un plazo agotado del extractor al preparar B. Debe iniciarse C una
sola vez, conservarse la cola y registrarse el motivo del salto. La búsqueda
se limita a tres saltos por transición. No regresa al tema que terminó ni
reintenta las pistas fallidas dentro de esa transición. Si no hay candidata,
la sesión se pausa. Si B fue elegida manualmente, se muestra el error.
Comprobar una pausa durante la espera, un 401 y la matriz de foco cedido.
Un cambio automático correcto no demuestra continuidad ante un corte de
red a mitad de archivo.

## A43 · Plazos, control manual y avance de la cola

El presupuesto incluye la espera de la cola, el catálogo y la resolución.
El temporizador externo tiene 1,5 s de margen para liberar trabajo residual.
La expiración del extractor se comunica como `YT_EXTRACTOR_TIMEOUT`. Una
respuesta vacía dentro del plazo mantiene `YT_NO_PLAYABLE_SOURCE`. Un aborto
del solicitante no autoriza un salto. Los tres saltos se cuentan desde la
primera candidata automática fallida. Con A terminada y B, C, D y E fallidas
se conserva E en pausa. F sigue en la cola. `PLAYING`, reproducción confirmada
y las acciones manuales de pausa o reproducción reinician el historial.
Un 401, un error de red, el modo offline o el foco cedido impiden este avance.
Se conserva la política independiente de continuidad local de A41.

Reproducir con `test/playbackDeadline.test.js`, `test/audioTiers.test.js`,
`test/catalogIds.test.js` y `frontend/src/__tests__/appShell.test.jsx`.
El control HTTP usa un extractor que espera la cancelación real del temporizador.

## A44 · Descargas bloqueadas y reintento explícito

Un fallo definitivo del proxy o de la preparación guarda el código y
`retryable: false` en el trabajo, lo marca `blocked` y lo retira del índice
pendiente. Un estado `paused`, `blocked` o una marca negativa de reintento
tienen precedencia sobre un índice obsoleto. El administrador de descargas
muestra la causa y permite reintentar manualmente. Conservar siempre el
audio ya guardado. El control positivo es un fallo transitorio recuperable.

Para repetir la prueba, preparar una cola de trabajos fallidos, volver a abrir
la app y activar por separado `visibilitychange` visible, `online` y
`velocity:reconnect`. Medir solicitudes por ID antes y después, incluido un
reinicio. Ver `useDownloads.test.jsx`, `ProfileTab.test.jsx` y
`test/downloads-worker.test.js`. El caché del service worker pasa a v121.

## A45 · Subidas públicas e integridad de la representación

Una restricción explícita detiene los intentos sobre el ID restringido.
La búsqueda anónima usa el título y los créditos en ambos órdenes y, si hace
falta, consultas con «lyrics», «audio» y «letra» y vídeos públicos de YouTube.
Comparar títulos limpios exactos y descartar versiones distintas. Si la
duración de referencia es D segundos y se conoce la candidata, exigir
`max(0.60 D, D - 30) ≤ duración ≤ min(1.35 D, D + 45)`. Aceptar la omisión
de un coartista únicamente con artista principal explícito, etiqueta de
audio o letra y diferencia de hasta 8 s en cualquiera de los dos órdenes de título y artista. La duración viaja en la firma v2.
Los enlaces anteriores sin duración conservan v1.

Para una alternativa, comprobar el tipo de audio, tamaño y un 206 de un byte
en la posición final exacta. Una continuación con `formatId` conserva vídeo y
formato. Las comprobaciones de representación de A22 siguen vigentes.
Conservar en la biblioteca los créditos, el ID y la portada originales.
El parecido de metadatos y la duración son indicadores verificables, no una
huella acústica. Una búsqueda acotada sin coincidencias tampoco prueba que
la canción esté ausente de todo YouTube.

Usar `test/alternateCandidates.test.js`, `test/streamSign.test.js` y
`test/streamProxy.test.js`. Con `npm run start:staging` en el puerto 3001,
ejecutar `node scripts/probe-public-audio.js` en otra terminal. La sonda crea
un invitado de staging, lee las dos pistas por ID y ejecuta el router local
contra Express. Para cada éxito contrasta la descarga con Content-Length,
el ID firmado y el último byte. Para cada bloqueo exige un 503 tipado
definitivo. Verificar la decodificación del archivo aparte.

## A46 · Presupuesto de arranque en 3.41.0

La preparación interactiva y el primer rango comparten 45 s por intento.
El servidor reserva 1 s para entregar el resultado de preparación. El cliente
descuenta el tiempo transcurrido y envía el resto en startupMs sin guardarlo
en la caché de firmas. El proxy limita ese valor a 45 s. El presupuesto
acota la espera de red, sin garantizar el instante de reproducción audible.
Los errores definitivos se entregan en cuanto termina la búsqueda pública.
El segundo bloque conserva 22 s, las búsquedas de posición y los cortes con
el reloj ya avanzado conservan 10 s. Pausa, sustitución y cesión de foco
mantienen sus reglas.

Controles en api.test.jsx, useAudioResumeGuard.test.jsx, server.test.js y
streamProxy.test.js con respuesta a los 28 s, cancelación a los 45 s,
primer bloque con 17 s restantes y cortes posteriores al inicio.

Si el segundo bloque de una URL WEB_REMIX en caché falla tras verificar la
continuación, se invalida únicamente esa URL para el vídeo y la calidad
solicitados. El 503 termina ese intento. La siguiente resolución puede
obtener una URL nueva. El proxy conserva el plazo de 22 s sin añadir otro
intento. La precarga, la cancelación y la falta de cupo no invalidan la
entrada. Una URL más reciente queda protegida por comparación exacta.
El proceso Python admite un reintento de red y de extracción con 8 s de
espera de socket, siempre sujeto al tiempo restante del proceso supervisor.
Las pruebas de streamProxy y mediaContinuation cubren la invalidación,
el trabajo compartido y la conservación de otras calidades.

## A47 · Cambio automático, errores de la fuente y retorno a la PWA

En una cola A → B → C con firma de B en caché, un HTTP 502 en el primer
rango de B puede provocar tanto el evento nativo `error` como el rechazo
de `play()`. En la versión 3.43.0, la ruta del rechazo volvía a obtener
la misma URL de la caché y podía repetir la operación en microtareas sin
dejar ejecutar los temporizadores ni la interfaz.

Conservar un único responsable de la recuperación. Para una fuente lista
con intención de reproducir y foco propio, `PLAY_FAILED` produce
`recoverSource`. El adaptador combina ambos avisos sobre la misma URL,
incluida la espera de red. Se mantienen los dos intentos acotados del
proxy, la prioridad de la pausa y las reglas de foco A7–A14. Si la
renovación de una pista automática devuelve un fallo definitivo de esa
pista antes de empezar, se aplica el mismo historial limitado de A43.
Un 401, una cancelación o un fallo de red no permiten saltar canciones.
Si el navegador encadena `error` y `pause` al fallar una petición de rango,
un MediaError de red, decodificación o formato (2–4) permite distinguir
esa pausa de una interrupción externa, incluso en el chequeo diferido.

El reloj de transporte también se observa con la página oculta cuando
faltan datos y el elemento no está pausado ni buscando posición. El primer
byte conserva el presupuesto de A46. Con audio ya iniciado se comprueban
10 s sin avance. El evento `waiting` arma un temporizador independiente
del sondeo periódico. Ambos comparten una sola observación por pista y
URL. En Brave con Android el sondeo llegó a detenerse antes de los 45 s.
El primer reintento al vencer el plazo se inicia sin otra espera.
Si el sistema suspende la página completa, también puede retrasarse el
temporizador independiente. Con datos suficientes, A14
sigue detectando una pérdida de salida y cediendo el foco. En una transición
automática o con pantalla oculta, una descarga marcada como disponible
conserva 2 s de prioridad para leer IndexedDB. Si la lectura sigue pendiente
y hay red, puede competir la fuente remota sin borrar la copia local.

### Reproducción de las pruebas

1. Preparar B mientras suena A y ocultar la página. Devolver 502 solo al
   primer rango de B y audio válido al renovar. Verificar un único intento
   de renovación, avance de B y respuesta de la interfaz al volver.
2. Repetir reteniendo la primera respuesta sin datos ni error. Verificar
   el plazo, la nueva URL y el avance con la página todavía oculta.
3. Repetir con pausa manual, foco cedido, cambio de canción, lectura local
   suspendida y ausencia de red. Comprobar que no se sobrescribe la selección
   ni se inicia audio sin autorización.
4. Ejecutar la matriz obligatoria y las suites de interfaz
   `appShell`, `audioMachine`, `useAudioResumeGuard`, `playbackSources`,
   `offlineErrorRecovery`, `mobileAudio` y `usePlaybackController`. Verificar por separado
   el cambio de pestaña y el bloqueo físico del dispositivo.

## Operación del Worker velocity-router

El Worker permite hasta dos reintentos adicionales únicamente en lecturas
baratas de la lista explícita y ante fallos de transporte o túnel sin JSON.
Una respuesta JSON de error, una preparación de reproducción, una resolución
o una transferencia de audio se entregan con una sola llamada al origen.
La prueba local `node --test test/cloudflare-router.test.js` incluye controles
de red y de HTML. El ensayo local no mide el trayecto a través de Cloudflare.

Desde `cloudflare-worker`, comprobar `wrangler whoami` y
`wrangler deploy --dry-run`. Antes de una publicación autorizada registrar la
versión activa con `wrangler deployments list` y comprobar la ruta
`velocitymusic.uk/*` en `wrangler.toml`. Solo con autorización ejecutar
`wrangler deploy`, verificar la nueva versión y correlacionar cada solicitud
con los registros del origen. Ante una regresión, restaurar la versión
registrada con `wrangler rollback <version-id>` y repetir las comprobaciones.
El despliegue de Pages y la actualización del backend se realizan por separado.
