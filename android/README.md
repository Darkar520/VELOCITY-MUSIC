# Velocity Music para Android

La aplicación `uk.velocitymusic.app` abre la versión web de Velocity por HTTPS. El APK contiene una copia del documento de entrada y de sus archivos JS y CSS para el arranque sin conexión. El sitio sigue recibiendo actualizaciones web. El almacenamiento de WebView pertenece al APK. Se necesita iniciar sesión y descargar de nuevo la música que se quiera guardar en el teléfono.

## Televisión y pantallas de automóvil

Desde la versión 3.50.0, el APK incluye la categoría de inicio de Android TV y el banner de 320 × 180. Instala la actualización sobre la misma aplicación para conservar su biblioteca. El menú de aplicaciones y la fila de favoritos del televisor son independientes. El usuario puede fijar Velocity en favoritos si su lanzador lo permite.

La televisión usa la interfaz completa de móvil, adaptada al ancho de pantalla y al mando. El acceso [Televisor](https://velocitymusic.uk/tv) sigue disponible. Para desplazarte con un puntero en Inicio o Buscar, arrastra también desde los márgenes del contenido.

En **Perfil → Modo de pantalla** elige **Automática**, **Móvil** o **Automóvil**. La elección se guarda en el dispositivo. En pantallas de automóvil compatibles también puedes abrir [Automóvil](https://velocitymusic.uk/auto).

En Inicio, pulsa **Radio** para empezar a escuchar una selección personalizada. Las mezclas automáticas reúnen 50 canciones y alternan artistas cuando la selección lo permite. Las listas de Esenciales se centran en el artista buscado.

Las flechas desplazan el foco y Aceptar activa el elemento resaltado. Atrás vuelve de una colección a su lista y después a Inicio. El mando giratorio permite recorrer las opciones cuando Android entrega eventos de rotación. En el modo automóvil, selecciona música desde Inicio, Biblioteca o Cola. Configura e instala la aplicación con el vehículo estacionado.

El APK requiere Android 8 o posterior con WebView y permiso para instalar aplicaciones. La versión web requiere un navegador compatible con reproducción multimedia. Las unidades que solo proyectan Android Auto o CarPlay requieren una integración específica. El modo automóvil es una vista de la web y del APK.

## Reproducción

En 3.49.0 la radio continua conserva hasta tres pistas de referencia por estación. Con reproducción
automática y sin repetición individual, el servicio pide hasta doce canciones cuando quedan cuatro
pendientes o menos. Los cambios manuales tienen prioridad. El servicio sigue trabajando si se suspende
la vista web. Mientras falta red prioriza descargas de la cola y de los artistas de referencia. Conserva
las canciones en línea pendientes y vuelve a incluirlas al recuperar conexión.

El permiso temporal se obtiene en `POST /api/radio/session` y solo se usa en
`POST /api/radio/continue`. Cada petición comprueba la cuenta y la revocación. La restauración guarda
metadatos, estación y posición en pausa sin persistir ese permiso ni las firmas del proxy. Para volver
al comportamiento anterior se puede configurar `VELOCITY_CONTINUOUS_RADIO=0` y reiniciar el backend.

Desde 3.48.0, `PlaybackService` es un `MediaSessionService` de AndroidX Media3. Un único `ExoPlayer` decodifica streaming y descargas, gestiona foco de audio, auriculares desconectados, repetición, orden aleatorio y la cola nativa de hasta 500 pistas. La sesión multimedia y la notificación proceden del mismo reproductor; destruir o recargar la actividad no detiene el servicio.

El canal `velocity-media-v2` conecta la PWA con `MainActivity` y un `MediaController`. Los comandos llevan secuencia y acuse de recibo. Al volver a primer plano, la interfaz adopta el identificador, índice, posición y estado que publica el servicio en vez de abrir otra fuente. El avance automático ocurre en la cola de Media3 aunque WebView esté suspendida.

El proxy sigue entregando rangos de 512 KiB. Las URLs HMAC se renuevan bajo demanda y el propósito `recovery` permite sustituir una fuente agotada sin reutilizar parámetros antiguos. Las descargas nativas se escriben por partes en `filesDir/offline-audio`, se validan por tamaño y SHA-256 y se publican mediante renombrado atómico. Un archivo local tiene prioridad sobre su URL remota.

El servicio deja de estar sujeto a los callbacks de WebView, pero sigue viviendo en el proceso de la aplicación. Un cierre forzado, la terminación del proceso o la pérdida de red pueden interrumpir la reproducción. Para validar continuidad hay que registrar el estado nativo y el avance de posición con la actividad oculta; una notificación visible o una petición HTTP no demuestran por sí solas audio audible. Las pruebas de suspensión, bloqueo y One UI requieren además un teléfono físico.

## Inicio de sesión

Google se abre en el navegador del sistema. Al terminar, pulsa «Abrir Velocity Music». El enlace de retorno contiene un código aleatorio válido durante dos minutos y un estado de la solicitud. La app conserva el verificador y lo canjea por la sesión a través de HTTPS. El servidor verifica la identidad con Google y comprueba la huella SHA-256 del verificador antes del canje. La sesión se mantiene en el almacenamiento privado de WebView hasta cerrar sesión o hasta su invalidación. Los códigos son de un solo uso y residen en memoria en el proceso que los emite. Si se activan varias instancias del backend se necesitará almacenamiento compartido con consumo atómico.

La sesión de cuenta y la reproducción usan canales independientes. El servicio recibe las URL firmadas,
las descargas autorizadas y el permiso temporal de radio. Al cerrar sesión se descartan la estación,
la cola nativa y sus copias de recuperación.

## Compilación en Windows

Se necesitan JDK 21, SDK de Android 36, Build Tools 36.0.0, `JAVA_HOME` y `ANDROID_HOME`. Desde la raíz, con las dependencias de la interfaz instaladas, ejecuta en PowerShell:

```powershell
npm.cmd --prefix frontend run build:pages
.\android\Build.ps1 -WebRoot .\frontend\dist -OutputDirectory .\android\out
```

`Build.ps1` usa Gradle, R8, `zipalign` y `apksigner`. El APK incorpora únicamente `index.html` y los assets JS/CSS con hash, no el historial de APK de Pages. `-GradleWork` permite mantener los outputs y la caché del proyecto fuera del repositorio; también se puede definir `VELOCITY_GRADLE_WORK`.

La primera compilación de una identidad nueva requiere añadir `-CreateKey`. Conserva la clave de publicación original para todas las actualizaciones. El almacén PKCS12 y la contraseña cifrada mediante DPAPI se guardan bajo `%LOCALAPPDATA%\VelocityMusic\AndroidSigning`. Para trasladar la firma se necesita una copia segura de la clave y de su contraseña recuperada desde el usuario original de Windows. Guardar únicamente el archivo DPAPI no garantiza que se pueda recuperar en otro equipo. Mantén ambos secretos fuera de Git y del directorio público.

Con `-Qa` se usa otra identidad, el paquete `uk.velocitymusic.app.qa` y la URL de prueba `http://127.0.0.1:43817/qa`. La configuración de red de prueba permite HTTP únicamente en ese host. Usa un servidor local con cuentas y pistas ficticias, `adb reverse tcp:43817 tcp:43817` y el dispositivo autorizado. Elimina el reenvío al terminar. La versión de publicación restringe la conexión a HTTPS y deshabilita la depuración web.

## Publicación

Los cambios web se publican con el flujo habitual. La versión de la interfaz en `shared/version.js` y la del APK en `shared/androidRelease.js` pueden avanzar por separado. El APK anterior permanece disponible.

1. Para cambios nativos, incrementa la versión en `shared/androidRelease.js` y escribe esa versión y las novedades en `android/release.json`. El código es `major * 1000000 + minor * 1000 + patch`. Cada campo admite hasta tres dígitos.
2. Ejecuta `npm.cmd run release:android` en el equipo Windows con la identidad original. Para conservar los artefactos de compilación fuera del repositorio, define antes `VELOCITY_ANDROID_OUTPUT` con un directorio absoluto y, opcionalmente, `VELOCITY_GRADLE_WORK`. El comando compila la web y el APK, firma, comprueba el certificado fijado, el paquete y los números de versión. Genera el archivo versionado en `frontend/public/downloads/` y actualiza `frontend/public/android-releases.json` con el tamaño, SHA-256 e historial. Una segunda ejecución sin cambios conserva el mismo binario. Cada versión publicada es inmutable.
3. Incluye ambos archivos generados en el mismo cambio. Ejecuta las pruebas y el build de Pages. La verificación rechaza cambios de fuentes nativas sin actualizar el APK. CI comprueba la firma pública con Android Build Tools 36.0.0. La clave privada permanece fuera de CI.
4. Tras el merge a main, comprueba el JSON sin caché, el tipo MIME y el SHA-256 del APK en Pages y en velocitymusic.uk. Comprueba que Perfil muestra la versión instalada incluso cuando la versión web sea posterior.

## Actualizar en el teléfono

Al abrir la app o recuperarla en primer plano se consulta el historial. «Recordarme más tarde» pospone el aviso de esa versión 24 horas. Perfil → Actualizaciones permite buscar en cualquier momento. En versiones anteriores a 3.46.0 el primer salto abre la descarga de Pages en el navegador. Elige «Actualizar» sin desinstalar. En adelante Android gestiona la descarga desde la app. La opción de solo Wi-Fi excluye las redes de uso medido.

Se comprueban tamaño, SHA-256, paquete, versión ascendente y firma de la instalación actual. Si la música está activa, pausa antes de instalar. Android puede solicitar permiso para instalar desde Velocity. Vuelve a pulsar «Instalar actualización» al regresar y confirma el diálogo del sistema. El proceso conserva el directorio de datos de la misma aplicación.

Para probar sin tocar producción, compila dos APK con `-Qa`, usando `-QaVersion 3.46.2` en el segundo para simular una versión posterior a 3.46.1. Sirve el manifiesto y el APK de prueba en el host local de QA. Comprueba un archivo alterado, uno de otra identidad y la instalación válida. Retira el reenvío USB tras la prueba.
