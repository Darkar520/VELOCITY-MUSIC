# Velocity Music para Android

La aplicación `uk.velocitymusic.app` abre la versión web de Velocity por HTTPS. El APK contiene una copia del documento de entrada y de sus archivos JS y CSS para el arranque sin conexión. El sitio sigue recibiendo actualizaciones web. El almacenamiento de WebView pertenece al APK. Se necesita iniciar sesión y descargar de nuevo la música que se quiera guardar en el teléfono.

## Reproducción

La cola, el audio, las descargas y las interrupciones siguen bajo el control del reproductor web. Un canal de mensajes dirigido al origen de Velocity comunica título, artista, duración, posición y estado a un servicio Android de tipo `mediaPlayback`. Sus botones pasan por las mismas acciones que el reproductor. El servicio se inicia durante una reproducción visible, libera el bloqueo de CPU en pausa y conserva los controles durante 30 segundos. Si deja de recibir actualizaciones, expira a los dos minutos.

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

1. Actualiza la versión nativa en `shared/androidRelease.js` cuando cambie el APK. El código de versión es `major * 1000000 + minor * 1000 + patch`. Conserva el enlace a la última versión firmada en actualizaciones exclusivamente web.
2. Compila y verifica la firma y el nombre del paquete. Copia únicamente el archivo `Velocity-Music-X.Y.Z.apk` firmado a `frontend/public/downloads/`, actualiza su SHA-256 en `test/android-release.test.js` y vuelve a generar Pages. La compilación de Android excluye el propio APK de sus recursos.
3. Verifica las pruebas web y los controles en un Android autorizado. Tras el despliegue comprueba el tipo MIME y el SHA-256 de la descarga pública frente al original. En iPhone usa Safari y la opción de añadir a la pantalla de inicio.
