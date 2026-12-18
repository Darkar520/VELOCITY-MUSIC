# Velocity Music para Android

La aplicación `uk.velocitymusic.app` abre la versión web de Velocity por HTTPS. El APK contiene una copia del documento de entrada y de sus archivos JS y CSS para el arranque sin conexión. El sitio sigue recibiendo actualizaciones web. El almacenamiento de WebView pertenece al APK. Se necesita iniciar sesión y descargar de nuevo la música que se quiera guardar en el teléfono.

## Reproducción

Desde 3.45.1, el servicio Android de tipo `mediaPlayback` abre la URL firmada de Velocity con `android.media.MediaPlayer`, decodifica la pista y gestiona el foco de audio. Las descargas se transfieren por bloques a un archivo privado temporal que se elimina al abrir su descriptor. El servicio libera el bloqueo de CPU en pausa y conserva los controles durante 30 segundos.

Desde 3.46.1, con avance automático o repetición, la interfaz entrega al servicio hasta 32 pistas de streaming mediante un único lote de firmas de `POST /api/stream-sign/queue`. La autorización de cada URL dura 23 horas. El servicio recibe los enlaces firmados sin el token de cuenta y abre el audio de cada canción al llegar su turno. La preparación de la cola termina ante una descarga local. El modo sin conexión sigue usando los archivos del dispositivo.

Al terminar una pista en segundo plano el servicio puede avanzar sin esperar a WebView. Al volver a primer plano sincroniza el identificador de pista, la posición y el estado con la interfaz sin volver a abrir el flujo. La sesión multimedia recibe la carátula disponible y el color calculado por el reproductor. La apariencia final depende de la interfaz del dispositivo.

## Inicio de sesión

Google se abre en el navegador del sistema. Al terminar, pulsa «Abrir Velocity Music». El enlace de retorno contiene un código aleatorio válido durante dos minutos y un estado de la solicitud. La app conserva el verificador y lo canjea por la sesión a través de HTTPS. El servidor verifica la identidad con Google y comprueba la huella SHA-256 del verificador antes del canje. La sesión se mantiene en el almacenamiento privado de WebView hasta cerrar sesión o hasta su invalidación. Los códigos son de un solo uso y residen en memoria en el proceso que los emite. Si se activan varias instancias del backend se necesitará almacenamiento compartido con consumo atómico.

El servicio depende del proceso WebView. El cierre forzado de la app, la pérdida de red o la terminación del proceso pueden interrumpir la reproducción. Para comprobar un cambio automático, registra tanto el título de la sesión como el avance de tiempo del audio con la app oculta. Repite con fallos de red controlados. Una prueba con la pantalla encendida no valida el modo de suspensión del teléfono.

## Compilación en Windows

Se necesitan JDK 21, SDK de Android 36, Build Tools 36.0.0, `JAVA_HOME` y `ANDROID_HOME`. Desde la raíz, con las dependencias de la interfaz instaladas, ejecuta en PowerShell:

```powershell
npm.cmd --prefix frontend run build:pages
.\android\Build.ps1 -WebRoot .\frontend\dist -OutputDirectory .\android\out
```

La primera compilación de una identidad nueva requiere añadir `-CreateKey`. Conserva la clave de publicación original para todas las actualizaciones. El almacén PKCS12 y la contraseña cifrada mediante DPAPI se guardan bajo `%LOCALAPPDATA%\VelocityMusic\AndroidSigning`. Para trasladar la firma se necesita una copia segura de la clave y de su contraseña recuperada desde el usuario original de Windows. Guardar únicamente el archivo DPAPI no garantiza que se pueda recuperar en otro equipo. Mantén ambos secretos fuera de Git y del directorio público.

Con `-Qa` se usa otra identidad, el paquete `uk.velocitymusic.app.qa` y la URL de prueba `http://127.0.0.1:43817/qa`. La configuración de red de prueba permite HTTP únicamente en ese host. Usa un servidor local con cuentas y pistas ficticias, `adb reverse tcp:43817 tcp:43817` y el dispositivo autorizado. Elimina el reenvío al terminar. La versión de publicación restringe la conexión a HTTPS y deshabilita la depuración web.

## Publicación

Los cambios web se publican con el flujo habitual. La versión de la interfaz en `shared/version.js` y la del APK en `shared/androidRelease.js` pueden avanzar por separado. El APK anterior permanece disponible.

1. Para cambios nativos, incrementa la versión en `shared/androidRelease.js` y escribe esa versión y las novedades en `android/release.json`. El código es `major * 1000000 + minor * 1000 + patch`. Cada campo admite hasta tres dígitos.
2. Ejecuta `npm.cmd run release:android` en el equipo Windows con la identidad original. El comando compila la web y el APK, firma, comprueba el certificado fijado, el paquete y los números de versión. Genera el archivo versionado en `frontend/public/downloads/` y actualiza `frontend/public/android-releases.json` con el tamaño, SHA-256 e historial. Una segunda ejecución sin cambios conserva el mismo binario. Cada versión publicada es inmutable.
3. Incluye ambos archivos generados en el mismo cambio. Ejecuta las pruebas y el build de Pages. La verificación rechaza cambios de fuentes nativas sin actualizar el APK. CI comprueba la firma pública con Android Build Tools 36.0.0. La clave privada permanece fuera de CI.
4. Tras el merge a main, comprueba el JSON sin caché, el tipo MIME y el SHA-256 del APK en Pages y en velocitymusic.uk. Comprueba que Perfil muestra la versión instalada incluso cuando la versión web sea posterior.

## Actualizar en el teléfono

Al abrir la app o recuperarla en primer plano se consulta el historial. «Recordarme más tarde» pospone el aviso de esa versión 24 horas. Perfil → Actualizaciones permite buscar en cualquier momento. En versiones anteriores a 3.46.0 el primer salto abre la descarga de Pages en el navegador. Elige «Actualizar» sin desinstalar. En adelante Android gestiona la descarga desde la app. La opción de solo Wi-Fi excluye las redes de uso medido.

Se comprueban tamaño, SHA-256, paquete, versión ascendente y firma de la instalación actual. Si la música está activa, pausa antes de instalar. Android puede solicitar permiso para instalar desde Velocity. Vuelve a pulsar «Instalar actualización» al regresar y confirma el diálogo del sistema. El proceso conserva el directorio de datos de la misma aplicación.

Para probar sin tocar producción, compila dos APK con `-Qa`, usando `-QaVersion 3.46.2` en el segundo para simular una versión posterior a 3.46.1. Sirve el manifiesto y el APK de prueba en el host local de QA. Comprueba un archivo alterado, uno de otra identidad y la instalación válida. Retira el reenvío USB tras la prueba.
