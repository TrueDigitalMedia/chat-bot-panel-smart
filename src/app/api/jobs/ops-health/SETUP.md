# Alertas de operación (`/api/jobs/ops-health`)

Revisa cada 10 minutos la salud del bot y avisa por **WhatsApp** a los administradores, con
**email de respaldo** vía healthchecks.io (gratis) por si el que se cae es WhatsApp.

## Qué detecta

| Alerta | Condición (ventana de 20 min) |
|---|---|
| `ai_model_retired` | OpenAI responde 404 para un modelo de `src/lib/ai/models.ts`, o aparece un error "deprecated / model_not_found / does not exist". Salta aunque no haya tráfico. |
| `ai_error_rate` | ≥ 20 llamadas a la IA y ≥ 20 % con error. |
| `whatsapp_send_failures` | ≥ 10 envíos fallidos y ≥ 20 % de los salientes (los opt-out 21610 no cuentan). |
| `whatsapp_inbound_silence` | Ningún mensaje entrante de WhatsApp en 120 min, entre 13:00 y 03:00 UTC (08:00–22:00 Bogotá). |

Umbrales en `OPS_HEALTH_CONFIG` (`src/lib/alerts/ops-health.ts`). La misma alerta no se repite
por WhatsApp antes de 60 min. Referencia: el 11–14/12/2026 hubo horas con 97 % de fallos de
IA (`gpt-5-nano/mini has been deprecated`) que nadie vio durante 3 días.

## Configuración (una sola vez)

### 1. Variables de entorno en Vercel (producción)

```
ALERT_WHATSAPP_TO=+34XXXXXXXXX,+1XXXXXXXXXX,+31XXXXXXXXX
HEALTHCHECKS_PING_URL=https://hc-ping.com/<uuid>
CRON_SECRET=<ya existe — el mismo del sync de abandonados>
```

### 2. healthchecks.io (email de respaldo y dead-man's switch)

1. Crear cuenta gratis en https://healthchecks.io con el email que recibe las alertas.
2. **Add Check** → nombre `panelsmart-ops-health`, **Period 10 min**, **Grace 20 min**.
3. Copiar el *ping URL* a `HEALTHCHECKS_PING_URL`.
4. En *Integrations* dejar activo **Email** (viene por defecto).

Envía email cuando: el job reporta una alerta (`/fail`, con el detalle en el cuerpo), cuando
vuelve a estar sano, y cuando **deja de recibir pings** (Vercel, la base o el job caídos).

### 3. Schedule de QStash (cada 10 min)

```bash
upstash qstash schedule create \
  --destination "https://<tu-dominio>/api/jobs/ops-health" \
  --cron "*/10 * * * *" \
  --method GET \
  --header "Authorization: Bearer $CRON_SECRET"
```

### 4. Plantilla de WhatsApp `ops_alert` (Twilio)

Un mensaje iniciado por el bot solo llega fuera de la ventana de 24 h si usa una plantilla
aprobada. La plantilla está en `scripts/twilio-templates.config.ts` (`ops_alert`, UTILITY).
Crearla y mandarla a aprobación con el script de plantillas, y luego
`scripts/sync-twilio-template-approvals.ts`. Mientras no esté aprobada, el job envía texto
libre, que solo llega a los admins que le hayan escrito al bot en las últimas 24 h.

## Probar

```bash
curl -s -H "Authorization: Bearer $CRON_SECRET" https://<tu-dominio>/api/jobs/ops-health
```

Devuelve las alertas activas, a quién se notificó y las señales leídas.
