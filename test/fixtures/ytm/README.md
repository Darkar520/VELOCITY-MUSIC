# Muestras de WEB_REMIX

Captura anónima del 12 de diciembre de 2026. Se consultó el catálogo de Estados Unidos con `hl=es` y `hl=en`. Cada archivo conserva fragmentos en el orden recibido. Se retiraron menús, imágenes, identificadores de seguimiento y campos ajenos a la prueba. Las continuaciones se sustituyeron por `TEST_NEXT_PAGE`.

- `mixed` procede de `search` con la consulta «kanye west». Se recortaron los resultados intermedios y las filas de la tarjeta.
- `chip` y `more` proceden de la primera página de canciones y de su continuación real.
- `suggestions` corresponde a «kanye we» y `typo` a «kayne weest».
- `shelves` conserva el estante de canciones de `browse` para el artista de la tarjeta, incluido su enlace de ampliación. Las búsquedas generales devolvieron el diseño mezclado durante la captura. La variante histórica con `bottomEndpoint.searchEndpoint` se prueba por separado mediante una sustitución explícita del enlace.
