# Historial de acceso a Velocity

El backend PostgreSQL guarda la hora del servidor, IP, familia de navegador, sistema y categoría de equipo al iniciar sesión. Incluye el acceso como invitado y con Google. Las solicitudes autenticadas permiten detectar cambios de red y sesiones ya abiertas. Para la misma cuenta, navegador, sistema, categoría e IP, el servidor omite las repeticiones de actividad durante 15 minutos. Los reinicios vacían esa memoria temporal.

La limpieza diaria elimina los registros de más de 30 días. El borrado de la cuenta también elimina sus accesos. La tabla es de uso interno. No se expone en la API. Informa de este tratamiento en el aviso de privacidad del servicio.

Consulta parametrizada para administración, con el UUID de la cuenta como primer parámetro.

```sql
SELECT observed_at AT TIME ZONE 'America/Costa_Rica' AS hora_local,
       host(ip) AS ip, browser, os, device, event
FROM account_access
WHERE user_id = $1 AND observed_at >= now() - interval '30 days'
ORDER BY observed_at DESC
LIMIT 100;
```

El túnel de Cloudflare debe conectarse mediante loopback. En las conexiones directas se registra la dirección del socket. Una IP puede corresponder a una red compartida, VPN o proxy. Las categorías se estiman a partir del navegador y pueden ser ambiguas. Varias versiones de Chrome pueden proceder del mismo dispositivo. La categoría de escritorio incluye portátiles.
